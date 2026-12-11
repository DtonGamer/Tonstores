-- 7.3 ledger_entries: order/payout linkage, unique credit per order, own-row RLS,
-- append-only guard for clients.
--
-- Live state this replaces (verified 2026-12-01 on hhxpuadernawdgdrdnok):
--   * columns were only id, subaccount_code, type ('credit'|'debit'), amount,
--     reference, description, seller_id, created_at, updated_at — no order_id and no
--     payout_id, so a credit could not be tied to the order that produced it.
--   * policies: "Guest users can view their own ledger entries" (public, duplicated
--     admin check inside), "Users can view their own payouts" (wrong name), the
--     seller SELECT policy, and "admin_ledger_entries_policy" (ALL, so an admin
--     client could rewrite amounts).
--   * no INSERT/UPDATE/DELETE policies existed, but nothing stopped an admin or a
--     future policy from editing money rows.

begin;

-- Flutterwave (plan §15.9): there is no subaccount, so the code cannot be
-- required. It stays as a nullable audit field for rows that predate the
-- migration. `provider` records which rail produced/last touched the row.
alter table public.ledger_entries
  alter column subaccount_code drop not null;

alter table public.ledger_entries
  add column if not exists provider text not null default 'flutterwave';

alter table public.ledger_entries
  drop constraint if exists ledger_entries_provider_check,
  add constraint ledger_entries_provider_check
    check (provider in ('flutterwave', 'paystack'));

alter table public.ledger_entries
  add column if not exists order_id uuid,
  add column if not exists payout_id uuid;

alter table public.ledger_entries
  drop constraint if exists ledger_entries_order_id_fkey,
  add constraint ledger_entries_order_id_fkey
    foreign key (order_id) references public.orders(id) on delete set null,
  drop constraint if exists ledger_entries_payout_id_fkey,
  add constraint ledger_entries_payout_id_fkey
    foreign key (payout_id) references public.payouts(id) on delete set null;

alter table public.ledger_entries
  drop constraint if exists ledger_entries_amount_positive,
  add constraint ledger_entries_amount_positive check (amount > 0) not valid;

-- One credit per order: release_escrow() relies on this to stay idempotent.
create unique index if not exists ledger_entries_order_credit_uidx
  on public.ledger_entries (order_id)
  where order_id is not null and type = 'credit';

create index if not exists ledger_entries_payout_id_idx
  on public.ledger_entries (payout_id)
  where payout_id is not null;

create index if not exists ledger_entries_seller_type_idx
  on public.ledger_entries (seller_id, type);

-- RLS: seller reads own rows, admin reads all. No client writes at all.
drop policy if exists "Guest users can view their own ledger entries" on public.ledger_entries;
drop policy if exists "Users can view their own payouts" on public.ledger_entries;
drop policy if exists "seller_ledger_entries_policy" on public.ledger_entries;
drop policy if exists "admin_ledger_entries_policy" on public.ledger_entries;

create policy ledger_entries_select_own on public.ledger_entries
  for select to authenticated
  using (seller_id = (select auth.uid()));

create policy ledger_entries_select_admin on public.ledger_entries
  for select to authenticated
  using (public.is_admin());

create or replace function public.ledger_entries_guard_writes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Owner paths: migrations/dashboard SQL (no JWT), edge functions (service_role),
  -- and SECURITY DEFINER functions such as release_escrow(), which run as postgres.
  if auth.role() is null
     or auth.role() = 'service_role'
     or current_user in ('postgres', 'supabase_admin', 'service_role') then
    if tg_op = 'DELETE' then
      return old;
    end if;
    return new;
  end if;

  raise exception
    'public.ledger_entries is append-only; release_escrow credits it and request_payout_atomic debits it'
    using errcode = '42501';
end;
$$;

drop trigger if exists ledger_entries_guard_writes on public.ledger_entries;
create trigger ledger_entries_guard_writes
  before insert or update or delete on public.ledger_entries
  for each row execute function public.ledger_entries_guard_writes();

commit;
