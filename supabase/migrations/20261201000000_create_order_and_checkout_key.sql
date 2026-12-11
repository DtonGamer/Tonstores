-- Phase 1 (plan 12.3, 7.5, 7.6): server-side order creation.
--
-- `orders.checkout_key`, its unique index and the `create_order` RPC were created
-- directly in the live project and existed in no migration. This file captures them
-- so a rebuilt database matches production.
--
-- `create_order` is SECURITY DEFINER and executable only by service_role: the
-- `create-order` edge function calls it after verifying the caller's JWT. Browsers
-- never call it directly.

alter table public.orders
  add column if not exists checkout_key uuid;

-- Idempotency: one order per (buyer, checkout attempt). Also the ON CONFLICT target
-- used inside create_order.
create unique index if not exists orders_user_checkout_key_uidx
  on public.orders (user_id, checkout_key);

-- A Paystack reference may belong to exactly one order (plan 7.5). Verified against
-- the live data (no duplicate non-null references at capture time).
create unique index if not exists orders_payment_reference_uidx
  on public.orders (payment_reference)
  where payment_reference is not null;

create or replace function public.create_order(
  p_user_id uuid,
  p_catalog_id uuid,
  p_checkout_key uuid,
  p_customer jsonb,
  p_items jsonb
)
returns orders
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  c_max_lines constant int := 50;
  c_max_qty   constant int := 100;

  v_catalog   public.catalogs%rowtype;
  v_order     public.orders%rowtype;
  v_lines     int;
  v_distinct  int;
  v_bad_qty   int;
  v_found     int;
  v_total     bigint;

  v_name      text := btrim(coalesce(p_customer->>'customer_name', ''));
  v_email     text := lower(btrim(coalesce(p_customer->>'customer_email', '')));
  v_phone     text := btrim(coalesce(p_customer->>'customer_phone', ''));
  v_address   text := nullif(btrim(coalesce(p_customer->>'customer_address', '')), '');
  v_notes     text := nullif(btrim(coalesce(p_customer->>'delivery_notes', '')), '');
  v_source    text := nullif(btrim(coalesce(p_customer->>'social_media_source', '')), '');
begin
  if p_user_id is null then
    raise exception 'unauthenticated';
  end if;
  if p_checkout_key is null then
    raise exception 'invalid_checkout_key';
  end if;

  -- Customer fields (trimmed, bounded). Anything else in p_customer is ignored.
  if char_length(v_name) not between 2 and 120 then raise exception 'invalid_customer_name'; end if;
  if char_length(v_email) > 254 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'invalid_customer_email'; end if;
  if char_length(v_phone) not between 7 and 20 or v_phone !~ '^[0-9+()\-\s]+$' then raise exception 'invalid_customer_phone'; end if;
  if char_length(coalesce(v_address, '')) > 500  then raise exception 'invalid_customer_address'; end if;
  if char_length(coalesce(v_notes, ''))   > 1000 then raise exception 'invalid_delivery_notes'; end if;
  if char_length(coalesce(v_source, ''))  > 100  then raise exception 'invalid_social_source'; end if;

  -- Catalog must exist and be live (catalogs.is_active is the "published" flag).
  select * into v_catalog from public.catalogs where id = p_catalog_id;
  if not found or not v_catalog.is_active then
    raise exception 'catalog_unavailable';
  end if;

  -- Items.
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'invalid_items';
  end if;

  select count(*), count(distinct x.product_id),
         count(*) filter (where x.quantity is null or x.quantity < 1 or x.quantity > c_max_qty)
    into v_lines, v_distinct, v_bad_qty
    from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer);

  if v_lines < 1 or v_lines > c_max_lines then raise exception 'invalid_items'; end if;
  if v_distinct <> v_lines                then raise exception 'duplicate_items'; end if;
  if v_bad_qty > 0                        then raise exception 'invalid_quantity'; end if;

  -- Every product must belong to THIS catalog.
  select count(*) into v_found
    from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer)
    join public.products p on p.id = x.product_id and p.catalog_id = p_catalog_id;
  if v_found <> v_lines then raise exception 'product_not_in_catalog'; end if;

  -- Availability. Stock is enforced only where tracked (track_inventory with a non-null count),
  -- matching how update-stock treats untracked products. No reservation is made here:
  -- stock is deducted once, at payment confirmation.
  if exists (
    select 1
      from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer)
      join public.products p on p.id = x.product_id
     where p.in_stock is not true
  ) then raise exception 'product_unavailable'; end if;

  if exists (
    select 1
      from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer)
      join public.products p on p.id = x.product_id
     where coalesce(p.track_inventory, false)
       and p.stock_quantity is not null
       and p.stock_quantity < x.quantity
  ) then raise exception 'insufficient_stock'; end if;

  -- Total from the database price (kobo). orders.total_amount is a 32-bit integer.
  select sum(p.price::bigint * x.quantity) into v_total
    from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer)
    join public.products p on p.id = x.product_id;

  if v_total is null or v_total <= 0 then raise exception 'invalid_total'; end if;
  if v_total > 2147483647             then raise exception 'order_too_large'; end if;

  -- Idempotency: same buyer + same checkout attempt returns the same order.
  select * into v_order from public.orders
   where user_id = p_user_id and checkout_key = p_checkout_key;

  if found then
    if v_order.catalog_id <> p_catalog_id
       or v_order.total_amount <> v_total
       or v_order.status in ('failed', 'cancelled') then
      raise exception 'checkout_key_conflict';   -- cart changed or order died: client must start a new attempt
    end if;
    return v_order;
  end if;

  insert into public.orders (
    user_id, catalog_id, checkout_key,
    customer_name, customer_email, customer_phone,
    customer_address, delivery_notes, social_media_source,
    total_amount, status, payment_status, escrow_status
  ) values (
    p_user_id, p_catalog_id, p_checkout_key,
    v_name, v_email, v_phone,
    v_address, v_notes, v_source,
    v_total::int, 'pending', 'pending', null
  )
  on conflict (user_id, checkout_key) do nothing
  returning * into v_order;

  if v_order.id is null then
    -- Lost a race with a concurrent identical request: return the winner.
    select * into v_order from public.orders
     where user_id = p_user_id and checkout_key = p_checkout_key;
    return v_order;
  end if;

  insert into public.order_items (order_id, product_id, quantity, price_at_purchase)
  select v_order.id, x.product_id, x.quantity, p.price
    from jsonb_to_recordset(p_items) as x(product_id uuid, quantity integer)
    join public.products p on p.id = x.product_id;

  return v_order;
end;
$function$;

-- Only the edge function (service_role) may execute the RPC.
revoke all on function public.create_order(uuid, uuid, uuid, jsonb, jsonb) from public;
revoke all on function public.create_order(uuid, uuid, uuid, jsonb, jsonb) from anon, authenticated;
grant execute on function public.create_order(uuid, uuid, uuid, jsonb, jsonb) to service_role;
