-- 5.2 / 12.2 A2 (Flutterwave port, plan §15.9): release escrow -> credit the
-- seller ledger. No provider call happens here on either rail.
--
-- The buyer (orders.user_id) or an admin calls
--   supabase.rpc('release_escrow', { p_order_id: <uuid> })
-- after receiving the order. The function is idempotent: a second call returns the
-- same order and writes no second credit. Money is credited to the catalog owner
-- (the seller), because orders.user_id is the buyer.
--
-- Nothing here calls the Flutterwave API. Under A3-FLW the wallet sweep is a
-- separate function (flutterwave-wallet-sweep) that moves the money into the
-- seller's payout subaccount after the dispute window; this row stays the audit
-- record and the source of truth for what the seller is owed.

begin;

create or replace function public.release_escrow(p_order_id uuid)
returns public.orders
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_order       public.orders;
  v_uid         uuid := auth.uid();
  v_seller_id   uuid;
  v_credited    boolean;
begin
  if v_uid is null then
    raise exception 'release_escrow_requires_auth' using errcode = '42501';
  end if;

  select * into v_order
    from public.orders
   where id = p_order_id
     for update;

  if not found then
    raise exception 'release_escrow_order_not_found' using errcode = 'P0002';
  end if;

  if v_uid <> v_order.user_id and not coalesce(public.is_admin(), false) then
    raise exception 'release_escrow_forbidden' using errcode = '42501';
  end if;

  -- Idempotent: already released, return as-is (no second credit).
  if v_order.escrow_status = 'released' then
    return v_order;
  end if;

  if v_order.payment_status <> 'paid' or v_order.escrow_status is distinct from 'held' then
    raise exception 'release_escrow_not_held' using errcode = '22000';
  end if;

  select c.user_id into v_seller_id
    from public.catalogs c
   where c.id = v_order.catalog_id;

  if v_seller_id is null then
    raise exception 'release_escrow_no_seller' using errcode = '22000';
  end if;

  update public.orders
     set status = 'delivered',
         escrow_status = 'released',
         release_date = now(),
         updated_at = now()
   where id = p_order_id
     and escrow_status = 'held'
  returning * into v_order;

  if not found then
    -- Another transaction released it between the lock and here.
    select * into v_order from public.orders where id = p_order_id;
    return v_order;
  end if;

  -- One credit per order (ledger_entries_order_credit_uidx backs this up).
  select exists (
    select 1 from public.ledger_entries le
     where le.order_id = p_order_id and le.type = 'credit'
  ) into v_credited;

  if not v_credited then
    insert into public.ledger_entries
      (type, amount, reference, description, seller_id, order_id, provider)
    values (
      'credit',
      v_order.total_amount,
      'ESCROW-' || p_order_id::text,
      'Escrow released for order ' || p_order_id::text,
      v_seller_id,
      p_order_id,
      'flutterwave'
    );
  end if;

  return v_order;
end;
$function$;

comment on function public.release_escrow(uuid) is
  'Buyer or admin marks an order delivered and credits the seller ledger once.
   Idempotent per order; never calls the payment provider. Sellers are paid by
   request_payout_atomic() / flutterwave-payout, or by the A3 wallet sweep.';

revoke all on function public.release_escrow(uuid) from public, anon;
grant execute on function public.release_escrow(uuid) to authenticated, service_role;

commit;
