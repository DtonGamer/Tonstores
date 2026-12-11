-- 20261201008000_drop_paystack_objects.sql
--
-- Paystack is gone: orders, subscriptions and payouts all run on Flutterwave.
-- This removes the last database objects that still carry its name.
--
-- Two guard functions reference Paystack columns by name, so they are replaced
-- here *before* the columns are dropped — otherwise the next UPDATE on `orders`
-- would fail with "column ... does not exist".
--
-- Verified before applying: paystack_transactions has 0 rows, 0 subscriptions
-- use payment_provider = 'paystack', and no order references a Paystack
-- transaction. The dropped profile/platform columns held legacy Paystack
-- subaccount data that nothing reads.

begin;

-- 1. orders_write_guard: same rules, without the Paystack comparisons.
create or replace function public.orders_write_guard()
returns trigger
language plpgsql
set search_path to ''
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

-- 2. profiles_guard_updates: same frozen list, minus the Paystack columns.
create or replace function public.profiles_guard_updates()
returns trigger
language plpgsql
set search_path to ''
as $function$
declare
  frozen text[] := array[
    'id',
    'role',
    'user_type',
    'kyc_verified',
    'kyc_verified_at',
    'subscription_id',
    'last_payout_at',
    'next_payout_available_at'
  ];
  col text;
begin
  -- Owner paths: migrations and dashboard SQL carry no JWT; edge functions with the
  -- service role key are service_role; SECURITY DEFINER functions run as postgres.
  -- Only the project owner gets here without a JWT, so the SQL editor still works.
  if auth.role() is null
     or auth.role() = 'service_role'
     or current_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  if public.is_admin() then
    return new;
  end if;

  foreach col in array frozen loop
    if (to_jsonb(new) -> col) is distinct from (to_jsonb(old) -> col) then
      raise exception 'profiles.% can only be changed by an admin or the server', col
        using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$function$;

-- 3. The Paystack transaction log: superseded by webhook_events.
drop table if exists public.paystack_transactions cascade;

-- 4. Legacy Paystack columns.
alter table public.orders
  drop column if exists paystack_access_code,
  drop column if exists paystack_transaction_reference;

alter table public.platform_accounts
  drop column if exists paystack_subaccount_code;

alter table public.profiles
  drop column if exists paystack_subaccount_code,
  drop column if exists paystack_account_number,
  drop column if exists paystack_bvn,
  drop column if exists paystack_kyc_status,
  drop column if exists paystack_kyc_submitted_at,
  drop column if exists paystack_percentage_charge;

-- 5. Only Flutterwave may be recorded as a subscription provider. No row used
--    'paystack' at the time of this migration (all three were NULL).
alter table public.subscriptions
  drop constraint if exists subscriptions_payment_provider_check;

alter table public.subscriptions
  add constraint subscriptions_payment_provider_check
  check (payment_provider is null or payment_provider = 'flutterwave');

commit;
