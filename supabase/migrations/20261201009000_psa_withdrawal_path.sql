-- 15.17(a) PSA withdrawal path.
--
-- A wallet sweep moves a seller's released money from the platform wallet into
-- that seller's Flutterwave payout subaccount (PSA). That is a custody move, not
-- a payout, so the sweep no longer writes a ledger debit (see
-- flutterwave-webhook): the ledger keeps owing the seller the money wherever it
-- sits. What was missing is the way back out: request_payout_atomic() never set
-- payouts.debit_subaccount, and a transfer without it is funded by the platform
-- wallet, which holds nothing after a sweep.
--
-- This migration adds seller_psa_balance() (what our own payout rows say is in
-- the PSA) and uses it in request_payout_atomic(): when the PSA covers the whole
-- withdrawal, the payout is marked with debit_subaccount = the seller's PSA
-- reference so Flutterwave debits the PSA instead of the platform wallet.
--
-- The transfer fee is taken by Flutterwave from the PSA itself, so a PSA-funded
-- transfer sends amount - fee; the seller bears that fee. The payout row records
-- the gross amount (debited from the ledger) and the estimate as `fee`, and
-- flutterwave-payout sends net_amount.

begin;

-- Money currently in a seller's PSA, derived from our own payout rows:
--   completed wallet_sweep transfers move money in
--   completed payouts with debit_subaccount move it out (amount + fee)
-- A PSA can also be funded by a direct bank transfer to its nuban, which we do
-- not see here; that money is not counted, so it is never double-spent.
create or replace function public.seller_psa_balance(p_seller_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_balance bigint;
begin
  if p_seller_id is null then
    raise exception 'psa_balance_requires_seller' using errcode = '22023';
  end if;

  select coalesce(sum(
           case
             when kind = 'wallet_sweep' then amount
             when debit_subaccount is not null then -(amount + coalesce(fee, 0))
             else 0
           end), 0)
    into v_balance
    from public.payouts
   where seller_id = p_seller_id
     and status = 'completed';

  return v_balance;
end;
$function$;

comment on function public.seller_psa_balance(uuid) is
  'Kobo held in the seller''s Flutterwave payout subaccount according to our own
   payout rows: completed sweeps in, completed debit_subaccount payouts out.';

revoke all on function public.seller_psa_balance(uuid) from public, anon, authenticated;
grant execute on function public.seller_psa_balance(uuid) to service_role;

-- The signature gains the fee estimate, so the old function must be replaced.
drop function if exists public.request_payout_atomic(uuid, integer, integer);

create or replace function public.request_payout_atomic(
  p_seller_id  uuid,
  p_min_amount integer default 10000,   -- kobo: NGN 100
  p_max_amount integer default null,    -- kobo: per-transfer cap, optional
  p_fee_kobo   integer default 0        -- kobo: expected transfer fee, PSA only
)
returns public.payouts
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_profile    public.profiles%rowtype;
  v_account    public.payment_accounts%rowtype;
  v_available  bigint;
  v_psa        bigint;
  v_fee        integer;
  v_from_psa   boolean;
  v_payout     public.payouts%rowtype;
  v_reference  text := 'TS-' || replace(gen_random_uuid()::text, '-', '');
begin
  if p_seller_id is null then
    raise exception 'payout_requires_seller' using errcode = '22023';
  end if;

  -- Serialize concurrent requests for the same seller.
  select * into v_profile
    from public.profiles
   where id = p_seller_id
     for update;

  if not found then
    raise exception 'payout_seller_not_found' using errcode = 'P0002';
  end if;

  -- Existing T+1 throttle: one request per calendar day.
  if v_profile.last_payout_at is not null
     and v_profile.last_payout_at::date = current_date then
    raise exception 'payout_already_requested_today' using errcode = 'P0001';
  end if;

  v_available := public.seller_available_balance(p_seller_id);

  if v_available <= 0 then
    raise exception 'payout_no_balance' using errcode = '22000';
  end if;

  if v_available < greatest(coalesce(p_min_amount, 0), 1) then
    raise exception 'payout_below_minimum' using errcode = '22000';
  end if;

  if p_max_amount is not null and v_available > p_max_amount then
    raise exception 'payout_above_transfer_limit' using errcode = '22000';
  end if;

  -- Prefer the PSA when it holds the whole balance: after a sweep the platform
  -- wallet is empty and only a debit_subaccount transfer can be funded.
  v_psa := public.seller_psa_balance(p_seller_id);
  v_fee := greatest(coalesce(p_fee_kobo, 0), 0);
  v_from_psa := coalesce(v_profile.flw_wallet_reference, '') <> ''
                and v_psa >= v_available
                and v_available > v_fee;

  -- The PSA pays the transfer fee, so the seller receives amount - fee. That is
  -- recorded up front; the webhook replaces it with the provider's actual fee.
  if v_from_psa then
    v_fee := least(v_fee, v_available - 1);
  else
    v_fee := 0;
  end if;

  -- Most recently resolved account wins.
  select * into v_account
    from public.payment_accounts
   where profile_id = p_seller_id
   order by (resolved_at is not null) desc, (resolved_at is null) desc, created_at desc
   limit 1;

  if not found then
    raise exception 'payout_no_bank_account' using errcode = '22000';
  end if;

  insert into public.payouts (
    seller_id, amount, fee, net_amount, status, reference,
    account_number, bank_name, account_name, bank_code, provider, kind,
    debit_subaccount
  ) values (
    p_seller_id,
    v_available,
    v_fee,
    v_available - v_fee,
    'pending',
    v_reference,
    v_account.account_number,
    v_account.bank_name,
    coalesce(v_account.resolved_account_name, v_account.account_name),
    v_account.bank_code,
    'flutterwave',
    'bank_transfer',
    case when v_from_psa then v_profile.flw_wallet_reference end
  )
  returning * into v_payout;

  return v_payout;
end;
$function$;

comment on function public.request_payout_atomic(uuid, integer, integer, integer) is
  'Reserves a seller payout: computes the available ledger balance, checks the T+1
   throttle and the transfer cap, and inserts a pending payouts row with its
   transfer reference. When the seller''s PSA covers the withdrawal, the row is
   marked debit_subaccount so flutterwave-payout debits the PSA instead of the
   platform wallet. Service role only.';

revoke all on function public.request_payout_atomic(uuid, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.request_payout_atomic(uuid, integer, integer, integer) to service_role;

commit;
