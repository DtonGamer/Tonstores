-- Phase 1 lock-down (plan §7.1, §11.4, §12.2).
--
-- The live project still lets any buyer or seller UPDATE an order with
-- status='paid', payment_status='paid', or release escrow from the browser.
-- RLS can only filter whole rows; it cannot stop a legitimate row's owner from
-- writing money columns. These BEFORE UPDATE triggers do that.
--
-- Allowed writers:
--   * service_role / postgres (edge functions, dashboard, migrations) - anything
--   * admins (profiles.role = 'admin')                               - anything
--   * buyer  (auth.uid() = orders.user_id): pending -> cancelled/failed only
--   * seller (owns orders.catalog_id):     paid -> processing/shipped only
-- Everyone else is read-only. Money, reference, identity and provenance columns
-- are frozen for every non-service writer.

-- ---------------------------------------------------------------------------
-- Guard: orders
-- ---------------------------------------------------------------------------
create or replace function public.orders_write_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  v_uid        uuid := auth.uid();
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin', 'service_role');
  v_is_buyer   boolean := v_uid is not null and v_uid = old.user_id;
  v_is_seller  boolean := v_uid is not null and exists (
                            select 1 from public.catalogs c
                             where c.id = old.catalog_id and c.user_id = v_uid
                          );
  v_is_admin   boolean := false;
  v_is_cancel  boolean;
begin
  if v_is_service then
    return new;
  end if;

  if v_uid is not null then
    select exists (
      select 1 from public.profiles p
       where p.id = v_uid and p.role = 'admin'
    ) into v_is_admin;
  end if;

  if v_is_admin then
    return new;
  end if;

  v_is_cancel := old.status = 'pending'
                 and old.payment_status = 'pending'
                 and new.status in ('cancelled', 'failed')
                 and new.payment_status = new.status;

  -- Money, references, identity and provenance: never client-writable.
  if new.total_amount is distinct from old.total_amount
     or new.escrow_status is distinct from old.escrow_status
     or new.payment_reference is distinct from old.payment_reference
     or new.transaction_reference is distinct from old.transaction_reference
     or new.paystack_transaction_reference is distinct from old.paystack_transaction_reference
     or new.paystack_access_code is distinct from old.paystack_access_code
     or new.payment_date is distinct from old.payment_date
     or new.release_date is distinct from old.release_date
     or new.user_id is distinct from old.user_id
     or new.catalog_id is distinct from old.catalog_id
     or new.checkout_key is distinct from old.checkout_key
     or new.payment_gateway is distinct from old.payment_gateway
     or new.is_anonymous_order is distinct from old.is_anonymous_order
     or new.created_at is distinct from old.created_at then
    raise exception 'order_field_protected' using errcode = '42501';
  end if;

  -- payment_status only changes as part of a legitimate cancel/fail.
  if new.payment_status is distinct from old.payment_status
     and not ((v_is_buyer or v_is_seller) and v_is_cancel) then
    raise exception 'order_payment_status_protected' using errcode = '42501';
  end if;

  if new.status is distinct from old.status then
    if (v_is_buyer or v_is_seller) and v_is_cancel then
      null; -- pending -> cancelled/failed
    elsif v_is_seller and old.status in ('paid', 'processing')
          and new.status in ('processing', 'shipped') then
      null; -- fulfilment only
    else
      raise exception 'order_status_forbidden' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$function$;

drop trigger if exists orders_write_guard on public.orders;
create trigger orders_write_guard
  before update on public.orders
  for each row
  execute function public.orders_write_guard();

-- ---------------------------------------------------------------------------
-- Guard: order_items (line prices are fixed when the order is created)
-- ---------------------------------------------------------------------------
create or replace function public.order_items_write_guard()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  v_uid        uuid := auth.uid();
  v_is_service boolean := coalesce(auth.role(), '') = 'service_role'
                          or current_user in ('postgres', 'supabase_admin', 'service_role');
  v_is_admin   boolean := false;
begin
  if v_is_service then
    return new;
  end if;

  if v_uid is not null then
    select exists (
      select 1 from public.profiles p
       where p.id = v_uid and p.role = 'admin'
    ) into v_is_admin;
  end if;

  if v_is_admin then
    return new;
  end if;

  if new.order_id is distinct from old.order_id
     or new.product_id is distinct from old.product_id
     or new.price_at_purchase is distinct from old.price_at_purchase then
    raise exception 'order_item_field_protected' using errcode = '42501';
  end if;

  return new;
end;
$function$;

drop trigger if exists order_items_write_guard on public.order_items;
create trigger order_items_write_guard
  before update on public.order_items
  for each row
  execute function public.order_items_write_guard();

revoke all on function public.orders_write_guard() from public;
revoke all on function public.orders_write_guard() from anon, authenticated;
revoke all on function public.order_items_write_guard() from public;
revoke all on function public.order_items_write_guard() from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Canonical orders policies
--
-- Old migrations created USING (true) policies that are not in the live database.
-- Drop every orders policy and recreate the four canonical ones so the end state
-- no longer depends on which stale file ran last. Field-level limits live in the
-- guard triggers above.
-- ---------------------------------------------------------------------------
do $do$
declare
  p record;
begin
  for p in
    select policyname from pg_policies
     where schemaname = 'public' and tablename = 'orders'
  loop
    execute format('drop policy if exists %I on public.orders', p.policyname);
  end loop;
end;
$do$;

create policy "orders_insert_policy"
  on public.orders for insert
  to authenticated
  with check (auth.uid() = user_id);

create policy "orders_select_policy"
  on public.orders for select
  to authenticated
  using (
    auth.uid() = user_id
    or exists (
      select 1 from public.catalogs
       where catalogs.id = orders.catalog_id
         and catalogs.user_id = auth.uid()
    )
    or exists (
      select 1 from public.profiles
       where profiles.id = auth.uid()
         and profiles.role = 'admin'
    )
  );

-- Row visibility (buyer/seller/admin). Column limits are enforced by
-- orders_write_guard(), which RLS cannot express.
create policy "orders_update_policy"
  on public.orders for update
  to authenticated
  using (
    auth.uid() = user_id
    or exists (
      select 1 from public.catalogs
       where catalogs.id = orders.catalog_id
         and catalogs.user_id = auth.uid()
    )
    or exists (
      select 1 from public.profiles
       where profiles.id = auth.uid()
         and profiles.role = 'admin'
    )
  )
  with check (
    status in ('pending', 'paid', 'cancelled', 'failed', 'processing', 'shipped', 'delivered', 'dispute')
    and payment_status in ('pending', 'paid', 'cancelled', 'failed', 'refunded')
    and (escrow_status is null or escrow_status in ('held', 'released', 'refunded'))
  );

create policy "orders_delete_policy"
  on public.orders for delete
  to authenticated
  using (
    exists (
      select 1 from public.profiles
       where profiles.id = auth.uid()
         and profiles.role = 'admin'
    )
  );

-- ---------------------------------------------------------------------------
-- Expiry: one conditional trigger instead of four overlapping ones
--
-- The live database has an unconditional BEFORE UPDATE trigger plus three
-- AFTER triggers, two of which call a function that issues its own UPDATE.
-- Replace all of them with one AFTER UPDATE trigger that only fires for stale
-- pending rows.
-- ---------------------------------------------------------------------------
drop trigger if exists check_pending_orders_trigger on public.orders;
drop trigger if exists expire_pending_orders_trigger on public.orders;
drop trigger if exists expire_pending_orders_trg on public.orders;
drop trigger if exists trg_expire_pending_orders on public.orders;

create or replace function public.expire_pending_orders()
returns trigger
language plpgsql
set search_path = 'public'
as $function$
begin
  update public.orders
     set status = 'failed',
         payment_status = 'failed',
         updated_at = now(),
         notes = coalesce(notes, '') ||
                 case when notes is null or notes = '' then '' else E'\n' end ||
                 'Order automatically expired after 30 minutes in pending status.'
   where id = new.id
     and status = 'pending'
     and payment_status = 'pending'
     and extract(epoch from (now() - created_at)) > 1800;

  return new;
end;
$function$;

create trigger orders_expire_pending
  after update on public.orders
  for each row
  when (
    new.status = 'pending'
    and new.payment_status = 'pending'
    and extract(epoch from (now() - new.created_at)) > 1800
  )
  execute function public.expire_pending_orders();
