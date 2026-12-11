-- public.payment_accounts has a BEFORE UPDATE trigger
-- (update_payment_accounts_updated_at) that assigns NEW.updated_at, but the
-- column was never created. Inserts succeed; every UPDATE — including the
-- DO UPDATE branch of flutterwave-kyc's upsert — failed with
-- "record new has no field updated_at", which surfaced to the seller as
-- {"error": "failed_to_store_payment_account"}.
--
-- Additive only: no data is touched, existing rows get the default.

begin;

alter table public.payment_accounts
  add column if not exists updated_at timestamptz not null default now();

commit;
