-- 15.9 provider migration: Flutterwave (plan §15.9, §15.17).
--
-- Everything here is additive and safe on the live database:
--   * a dedupe table for webhook deliveries (the v3 webhook has no body
--     signature, so a repeat delivery must be droppable by key);
--   * nullable wallet columns for the A3 switch (payout subaccounts) — nothing
--     writes them until a seller's PSA exists;
--   * bank-account resolution fields so flutterwave-kyc can record what the
--     provider returned instead of trusting a browser-entered account name;
--   * the orders.payment_gateway default moves from 'paystack' to 'flutterwave'
--     after existing rows are stamped, so old rows stay readable.

begin;

-- ---------------------------------------------------------------- webhooks
create table if not exists public.webhook_events (
  id           uuid primary key default gen_random_uuid(),
  provider     text not null default 'flutterwave',
  event        text not null,
  external_id  text not null,
  status       text not null,
  payload      jsonb,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  error        text
);

-- Idempotency key: one row per (event, data.id, data.status). Insert-first; a
-- duplicate delivery hits the conflict and is acknowledged without processing.
create unique index if not exists webhook_events_dedupe_uidx
  on public.webhook_events (provider, event, external_id, status);

create index if not exists webhook_events_received_idx
  on public.webhook_events (received_at desc);

alter table public.webhook_events enable row level security;

-- No policies on purpose: only the service role (edge functions and the SQL
-- editor) may read or write this table.
revoke all on public.webhook_events from anon, authenticated;
grant all on public.webhook_events to service_role;

-- ------------------------------------------------------- A3 wallet columns
alter table public.profiles
  add column if not exists flw_wallet_reference text,
  add column if not exists flw_wallet_barter_id text,
  add column if not exists flw_wallet_nuban text;

create unique index if not exists profiles_flw_wallet_reference_uidx
  on public.profiles (flw_wallet_reference)
  where flw_wallet_reference is not null;

-- --------------------------------------------- resolved bank account fields
alter table public.payment_accounts
  add column if not exists resolved_account_name text,
  add column if not exists resolved_at timestamptz;

-- flutterwave-kyc upserts one payment account per seller.
create unique index if not exists payment_accounts_profile_id_uidx
  on public.payment_accounts (profile_id);

-- --------------------------------------------------------------- orders
-- Existing orders were paid (or attempted) through Paystack; keep that history.
update public.orders
   set payment_gateway = 'paystack'
 where payment_gateway is null;

alter table public.orders
  alter column payment_gateway set default 'flutterwave';

-- --------------------------------------------------------------- payouts
-- Values the transfer webhook and wallet sweep write (plan §15.10, §15.17).
alter table public.payouts
  drop constraint if exists payouts_status_check,
  add constraint payouts_status_check
    check (status in ('pending', 'processing', 'completed', 'failed')) not valid;

commit;
