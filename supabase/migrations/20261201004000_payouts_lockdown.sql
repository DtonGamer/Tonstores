-- 7.4 payouts: read-own RLS, server-only creation, admin-only updates, unique
-- reference, guard trigger.
--
-- Live state this replaces (verified 2026-12-01 on hhxpuadernawdgdrdnok):
--   * columns already match the spec: id, seller_id, amount, fee, net_amount,
--     status (varchar, default 'processing'), reference, account_number, bank_name,
--     account_name, bank_code, transfer_id, created_at, updated_at. The plan named
--     "transfer_code"; the live column is transfer_id, so that name is kept.
--   * policies let a signed-in user INSERT, UPDATE and DELETE their own payouts,
--     so a seller could create a payout row for themselves and, before the debit is
--     checked, have it paid out.
--   * "Admins can delete any payout" allowed a client to delete the audit trail.
--   * no unique index on reference.
--   * table was empty (0 rows), and ledger_entries held 1 credit row, so both the
--     unique index and the foreign keys apply cleanly.
--
-- Deferred: a status CHECK constraint. The browser uses 'processing' | 'completed'
-- | 'failed'; Phase 4 decides the transfer webhook values ('success' vs
-- 'completed'). Adding the check now risks rejecting the webhook; add it with
-- Phase 4.

begin;

-- Flutterwave (plan §15.9, §15.17): the rail and the movement type are explicit,
-- because A3-FLW pays out in two steps — a wallet sweep from the platform balance
-- into the seller's payout subaccount, then the seller's own bank withdrawal
-- (which debits that wallet through `debit_subaccount`).
alter table public.payouts
  add column if not exists provider text not null default 'flutterwave',
  add column if not exists kind text not null default 'bank_transfer',
  add column if not exists debit_subaccount text;

alter table public.payouts
  drop constraint if exists payouts_provider_check,
  add constraint payouts_provider_check
    check (provider in ('flutterwave', 'paystack')),
  drop constraint if exists payouts_kind_check,
  add constraint payouts_kind_check
    check (kind in ('bank_transfer', 'wallet_sweep', 'wallet_withdrawal'));

create unique index if not exists payouts_reference_uidx
  on public.payouts (reference)
  where reference is not null;

create index if not exists payouts_seller_created_idx
  on public.payouts (seller_id, created_at desc);

create index if not exists payouts_status_idx
  on public.payouts (status);

-- RLS: read own, admin reads and may only move status/timestamps (guard below).
-- No client INSERT and no client DELETE at all: rows are created by
-- request_payout_atomic() and deleted only by the server.
drop policy if exists "Users can insert their own payouts" on public.payouts;
drop policy if exists "Users can update their own payouts" on public.payouts;
drop policy if exists "Users can delete their own payouts" on public.payouts;
drop policy if exists "Admins can insert payouts" on public.payouts;
drop policy if exists "Admins can delete any payout" on public.payouts;
drop policy if exists "Admins can update any payout" on public.payouts;
drop policy if exists "Admins can view all payouts" on public.payouts;
drop policy if exists "Users can view their own payouts" on public.payouts;

create policy payouts_select_own on public.payouts
  for select to authenticated
  using (seller_id = (select auth.uid()));

create policy payouts_select_admin on public.payouts
  for select to authenticated
  using (public.is_admin());

create policy payouts_update_admin on public.payouts
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create or replace function public.payouts_guard_writes()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  frozen text[] := array[
    'seller_id',
    'amount',
    'fee',
    'net_amount',
    'reference',
    'transfer_id',
    'provider',
    'kind',
    'debit_subaccount',
    'account_number',
    'bank_name',
    'account_name',
    'bank_code',
    'created_at'
  ];
  col text;
begin
  -- Owner paths: migrations/dashboard SQL (no JWT), edge functions (service_role),
  -- and SECURITY DEFINER functions such as request_payout_atomic().
  if auth.role() is null
     or auth.role() = 'service_role'
     or current_user in ('postgres', 'supabase_admin', 'service_role') then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    raise exception 'payouts can only be deleted by the server' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    raise exception 'payouts are created by request_payout_atomic(), not by users'
      using errcode = '42501';
  end if;

  if not public.is_admin() then
    raise exception 'payouts can only be updated by an admin or the server'
      using errcode = '42501';
  end if;

  foreach col in array frozen loop
    if (to_jsonb(new) -> col) is distinct from (to_jsonb(old) -> col) then
      raise exception 'payouts.% can only be changed by the server', col
        using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$$;

drop trigger if exists payouts_guard_writes on public.payouts;
create trigger payouts_guard_writes
  before insert or update or delete on public.payouts
  for each row execute function public.payouts_guard_writes();

commit;
