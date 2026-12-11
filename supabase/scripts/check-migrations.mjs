// Offline syntax/semantics check for the Flutterwave migrations.
// Run inside the alpine proot with @electric-sql/pglite installed:
//   cd /root && node supabase/scripts/check-migrations.mjs
import { PGlite } from "/root/node_modules/@electric-sql/pglite/dist/index.js";
import { readFileSync } from "node:fs";

const dir =
  "/data/data/com.termux/files/home/git/Tonstores/supabase/migrations/";

const db = new PGlite();

const bootstrap = `
create schema if not exists auth;

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if;
end $$;

create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select null::text $$;

create table public.profiles (
  id uuid primary key,
  role text default 'user',
  user_type text default 'seller',
  business_name text,
  business_description text,
  avatar_url text,
  phone_number text,
  email text,
  email_support text,
  whatsapp_support text,
  twitter_handle text,
  instagram_handle text,
  facebook_handle text,
  tiktok_handle text,
  referral_code text,
  is_affiliate boolean default false,
  affiliate_status text,
  last_payout_at timestamptz,
  next_payout_available_at timestamptz,
  paystack_subaccount_code text,
  kyc_verified boolean default false,
  kyc_verified_at timestamptz,
  subscription_id uuid,
  updated_at timestamptz default now()
);

create table public.catalogs (id uuid primary key, user_id uuid);

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  catalog_id uuid,
  status text default 'pending',
  payment_status text default 'pending',
  escrow_status text,
  release_date timestamptz,
  total_amount integer not null,
  payment_gateway text default 'paystack',
  payment_reference text,
  transaction_reference text,
  customer_name text,
  customer_email text,
  updated_at timestamptz default now(),
  created_at timestamptz default now()
);

create table public.ledger_entries (
  id uuid primary key default gen_random_uuid(),
  subaccount_code text not null,
  type text not null,
  amount integer not null,
  reference text not null,
  description text,
  seller_id uuid not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table public.payouts (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null,
  amount integer not null,
  fee integer not null default 0,
  net_amount integer not null default 0,
  status varchar(20) not null default 'processing',
  reference varchar(100) not null,
  account_number varchar(20) not null,
  bank_name varchar(100) not null,
  account_name varchar(100) not null,
  bank_code varchar(20),
  transfer_id varchar(100),
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table public.payment_accounts (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null,
  bank_name text not null,
  account_number text not null,
  account_name text not null,
  bank_code varchar(20) not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create or replace function public.is_admin() returns boolean
language sql stable as $$ select false $$;
`;

const files = [
  "20261201002000_profiles_lockdown.sql",
  "20261201003000_ledger_lockdown.sql",
  "20261201004000_payouts_lockdown.sql",
  "20261201005000_release_escrow.sql",
  "20261201006000_provider_flutterwave.sql",
  "20261201007000_request_payout_atomic.sql",
];

await db.exec(bootstrap);
console.log("bootstrap ok");

for (const file of files) {
  const sql = readFileSync(dir + file, "utf8");
  try {
    await db.exec(sql);
    console.log("ok  ", file);
  } catch (error) {
    console.log("FAIL", file);
    console.log(String(error.message).slice(0, 1200));
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  // Behavioral checks for request_payout_atomic.
  await db.exec(`
    insert into public.profiles (id, business_name) values ('11111111-1111-1111-1111-111111111111', 'Seller');
    insert into public.payment_accounts (profile_id, bank_name, account_number, account_name, bank_code)
      values ('11111111-1111-1111-1111-111111111111', 'Access Bank', '0690000030', 'Seller', '044');
    insert into public.ledger_entries (type, amount, reference, seller_id, provider)
      values ('credit', 500000, 'ESCROW-1', '11111111-1111-1111-1111-111111111111', 'flutterwave');
  `);

  const referrer = await db.query(
    "select public.resolve_referrer('Seller') as id",
  );
  console.log("resolve_referrer:", referrer.rows[0].id);

  const balance = await db.query(
    "select public.seller_available_balance('11111111-1111-1111-1111-111111111111') as b",
  );
  console.log("balance:", balance.rows[0].b, balance.rows[0].b === 500000 ? "ok" : "WRONG");

  const payout = await db.query(
    "select * from public.request_payout_atomic('11111111-1111-1111-1111-111111111111', 10000, 50000000)",
  );
  console.log(
    "payout:",
    payout.rows[0].amount,
    payout.rows[0].status,
    payout.rows[0].reference,
    payout.rows[0].kind,
  );

  const after = await db.query(
    "select public.seller_available_balance('11111111-1111-1111-1111-111111111111') as b",
  );
  console.log("balance after reserve:", after.rows[0].b, after.rows[0].b === 0 ? "ok" : "WRONG");

  try {
    await db.query(
      "select * from public.request_payout_atomic('11111111-1111-1111-1111-111111111111', 10000, 50000000)",
    );
    console.log("second request: WRONG (should have failed)");
    process.exitCode = 1;
  } catch (error) {
    console.log("second request rejected:", String(error.message).slice(0, 80));
  }
}
