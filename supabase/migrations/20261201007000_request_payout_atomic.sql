-- 15.11 payout request: the only way a payouts row is created.
--
-- A seller calls request-payout (edge function, JWT) which calls this RPC with the
-- seller id derived from the token. Browsers never execute this function.
--
-- Available balance = ledger credits - ledger debits - payouts still open
-- (pending/processing). The open-payout subtraction is what makes it safe to call
-- twice: the first call reserves the money by inserting a pending row, the second
-- sees it and returns payout_no_balance.
--
-- The reference is server-generated and becomes the Flutterwave transfer
-- reference, which is also the idempotency key (payouts_reference_uidx).

begin;

create or replace function public.seller_available_balance(p_seller_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_ledger bigint;
  v_open   bigint;
begin
  if p_seller_id is null then
    raise exception 'balance_requires_seller' using errcode = '22023';
  end if;

  if auth.uid() is distinct from p_seller_id
     and not coalesce(public.is_admin(), false)
     and current_user not in ('postgres', 'supabase_admin', 'service_role')
     and auth.role() is not null
     and auth.role() <> 'service_role' then
    raise exception 'balance_forbidden' using errcode = '42501';
  end if;

  select coalesce(sum(case when type = 'credit' then amount else -amount end), 0)
    into v_ledger
    from public.ledger_entries
   where seller_id = p_seller_id;

  select coalesce(sum(amount), 0)
    into v_open
    from public.payouts
   where seller_id = p_seller_id
     and status in ('pending', 'processing');

  return v_ledger - v_open;
end;
$function$;

comment on function public.seller_available_balance(uuid) is
  'Ledger credits minus debits minus open payouts, in kobo. The payout screen and
   request_payout_atomic() must agree, so both use this formula.';

revoke all on function public.seller_available_balance(uuid) from public, anon;
grant execute on function public.seller_available_balance(uuid) to authenticated, service_role;

create or replace function public.request_payout_atomic(
  p_seller_id  uuid,
  p_min_amount integer default 10000,   -- kobo: NGN 100
  p_max_amount integer default null     -- kobo: per-transfer cap, optional
)
returns public.payouts
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_profile   public.profiles%rowtype;
  v_account   public.payment_accounts%rowtype;
  v_available bigint;
  v_payout    public.payouts%rowtype;
  v_reference text := 'TS-' || replace(gen_random_uuid()::text, '-', '');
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
    account_number, bank_name, account_name, bank_code, provider, kind
  ) values (
    p_seller_id,
    v_available,
    0,
    v_available,
    'pending',
    v_reference,
    v_account.account_number,
    v_account.bank_name,
    coalesce(v_account.resolved_account_name, v_account.account_name),
    v_account.bank_code,
    'flutterwave',
    'bank_transfer'
  )
  returning * into v_payout;

  return v_payout;
end;
$function$;

comment on function public.request_payout_atomic(uuid, integer, integer) is
  'Reserves a seller payout: computes the available ledger balance, checks the T+1
   throttle and the transfer cap, and inserts a pending payouts row with its
   transfer reference. Service role only; flutterwave-payout executes the transfer.';

revoke all on function public.request_payout_atomic(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.request_payout_atomic(uuid, integer, integer) to service_role;

commit;
