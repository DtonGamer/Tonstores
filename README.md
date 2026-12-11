# Tonstores

Tonstores (Tonstores Catalog Hub) is a marketplace where sellers publish catalogs, buyers pay through escrow, and sellers get paid out to their own bank accounts. Payments run on **Flutterwave** only — order checkout, seller payouts and subscriptions.

- Frontend: React + TypeScript + Vite, Tailwind CSS, shadcn/ui, deployed on Vercel.
- Backend: Supabase (Postgres, Auth, Row Level Security, Edge Functions).
- Payments: Flutterwave v3 (hosted checkout + payout subaccounts + transfers).
- WhatsApp notifications: AiSensy.
- All money is stored in **kobo** (integer) in the database and converted to **naira** only at the Flutterwave boundary.

This is the only project document. Setup, schema, payment flows, operational runbooks and troubleshooting all live here.

---

## Contents

1. [Features](#features)
2. [Repository layout](#repository-layout)
3. [Prerequisites](#prerequisites)
4. [Local setup](#local-setup)
5. [Environment variables](#environment-variables)
6. [Database and migrations](#database-and-migrations)
7. [Edge functions](#edge-functions)
8. [Buyer flow (order → checkout → escrow → release)](#buyer-flow)
9. [Seller payouts and the fixed-IP relay](#seller-payouts-and-the-fixed-ip-relay)
10. [Subscriptions](#subscriptions)
11. [Money rules](#money-rules)
12. [Seller ledger](#seller-ledger)
13. [Stock updates](#stock-updates)
14. [Event tracking](#event-tracking)
15. [Guest checkout sessions](#guest-checkout-sessions)
16. [Password recovery](#password-recovery)
17. [Affiliate program](#affiliate-program)
18. [Admin runbook](#admin-runbook)
19. [Deployment](#deployment)
20. [Logs and monitoring](#logs-and-monitoring)
21. [Troubleshooting](#troubleshooting)
22. [Current limitations](#current-limitations)

---

## Features

- **Seller catalogs** with products, stock, images and shareable public pages.
- **Guest checkout** — buyers can pay without an account; the order is keyed to a guest id.
- **Escrow** — buyer funds are held against the order, released to the seller's ledger only after fulfilment (or dispute resolution).
- **Per-seller payouts** — each seller gets a Flutterwave payout subaccount once, then payouts are queued, reserved and transferred.
- **Seller ledger** — double-entry credits/debits so balances are auditable, not inferred from order totals.
- **Subscriptions** for seller plans (monthly/yearly), priced server-side and activated by the webhook.
- **Admin tooling** — role management, user export, manual subscription assignment.
- **WhatsApp notifications** to sellers/buyers on order and payout events.
- **Event tracking** into a local `events` table (no third-party analytics).
- **Affiliate program** with referral links, commission tracking and a builder-oriented dashboard.

---

## Repository layout

```
Tonstores/
├── src/                     # React app
│   ├── pages/               # routes (public catalog, checkout, dashboards, auth)
│   ├── components/          # UI (catalog/, subscription/, ui/, …)
│   ├── hooks/               # data + payment hooks
│   ├── services/            # FlutterwaveService, EscrowService, StockService, email, affiliate
│   ├── utils/               # eventTracker, sessionHelpers, supabaseFunctions, … (unused: run formatters)
│   └── integrations/supabase # generated client types
├── supabase/
│   ├── migrations/          # SQL migrations, applied in filename order
│   └── functions/           # Deno edge functions (+ _shared/ helpers)
├── public/                  # static assets
├── vercel.json              # SPA rewrites
└── package.json
```

---

## Prerequisites

- Node.js 18+ and npm.
- A Supabase project (Postgres + Auth + Edge Functions).
- Supabase CLI (`npx supabase`) logged in, for migrations and function deploys.
- Flutterwave account with **live** API keys (payout subaccounts are live-key only).
- Optional: AiSensy account for WhatsApp notifications; Vercel account for hosting.

---

## Local setup

```bash
npm install
# create .env (see below) with your Supabase URL + anon key
npm run dev
```

Production build:

```bash
npm run build        # tsc --skipLibCheck && vite build
npm run preview
npm run lint
```

`npm run deploy-functions` deploys every edge function (requires CLI login).

---

## Environment variables

### Frontend (`.env`, Vite)

| Variable | Required | Purpose |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | yes | Supabase project URL |
| `VITE_SUPABASE_ANON_KEY` | yes | Supabase anon (publishable) key |
| `VITE_ENABLE_EVENT_TRACKING` | no | `true` enables `events` writes outside dev |

No payment keys live in the browser. Checkout is created by an edge function and the buyer is redirected to Flutterwave's hosted page.

### Edge function secrets

Set with `npx supabase secrets set NAME=value` (or the dashboard). At minimum:

| Variable | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | yes | project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | server-side DB access |
| `SUPABASE_ANON_KEY` | yes | auth checks in a few functions |
| `FLW_SECRET_KEY` | yes | Flutterwave **live** secret key (`FLWSECK-…`) |
| `FLW_SECRET_HASH` | yes | webhook `verif-hash` value; compared in constant time |
| `SITE_URL` | yes | base URL used for redirects and links |
| `FLW_RELAY_URL` | payouts | fixed-IP relay origin (see below) |
| `FLW_RELAY_SECRET` | payouts | shared secret sent as `X-Relay-Secret` |
| `FLW_TRANSFER_LIMIT_NGN` | no | per-transfer ceiling, default 500,000 |
| `FLW_MIN_PAYOUT_KOBO` | no | minimum payout, default 100,000 kobo (₦1,000) |
| `FLW_ALLOW_DIRECT_TRANSFERS` | no | `true` bypasses the relay (only for IP-whitelisted hosts) |
| `FLW_WALLET_SWEEP_ENABLED` | no | `true` enables sweeping the platform wallet to sellers |
| `FLW_SWEEP_MIN_KOBO` / `FLW_SWEEP_HOLD_DAYS` | no | sweep thresholds |
| `FLW_TEST_REFERENCE_SUFFIX` | no | marks test references so live logic can reject them |
| `AISENSY_API_KEY` / `AISENSY_SENDER_ID` / `AISENSY_API_URL` | no | WhatsApp notifications |
| `DEV_MODE` / `ENV` | no | verbose logs, relaxed guards |

Never commit `.env` or keys. Rotate `FLW_SECRET_KEY` and `FLW_SECRET_HASH` if either leaks — the webhook authenticates solely on the hash.

---

## Database and migrations

Migrations live in `supabase/migrations/` and are applied in filename order:

```bash
npx supabase db push        # remote
npx supabase migration list # confirm what is applied
```

The current (2026) set is additive and non-destructive — applying it on an existing project does not drop data:

| Migration | What it adds |
| --- | --- |
| `20261201000000_create_order_and_checkout_key` | order `checkout_key` for idempotent checkout |
| `20261201001000_orders_lockdown` | `orders_write_guard` trigger: money/reference/identity fields are server-only |
| `20261201002000_profiles_lockdown` | `profiles_guard_updates` trigger: role, KYC and payout flags are server-only |
| `20261201003000_ledger_lockdown` | ledger immutability + seller/admin read policies |
| `20261201004000_payouts_lockdown` | payouts writable only by the server |
| `20261201005000_release_escrow` | `release_escrow()` — atomic credit + order release |
| `20261201006000_provider_flutterwave` | provider values move to `flutterwave` |
| `20261201007000_request_payout_atomic` | `request_payout_atomic()` — balance check + reservation in one transaction |
| `20261201008000_drop_paystack_objects` | drops `paystack_transactions` and every `paystack_*` column; subscriptions may only record `flutterwave` |

Files with 3-digit prefixes (`001_…`) and 2024 dates are the historical migrations that built the schema; they are kept for reference and are already applied. Do not re-run them on a live database.

### Tables you will touch

- `orders` — status, `payment_status`, `escrow_status`, `total_amount` (kobo), `payment_reference`, `transaction_reference`, `checkout_key`, guest fields.
- `order_items` — products and quantities per order.
- `ledger_entries` — `seller_id`, `type` (`credit`/`debit`), `amount` (kobo), `reference`, `description`.
- `payouts` — `seller_id`, amount in kobo, `status`, provider reference, failure reason.
- `subscriptions` — one row per `user_id` (UNIQUE), `plan_id`, `status`, period dates, provider.
- `pricing_plans` — `monthly_price`/`yearly_price` in kobo; the server prices every checkout from here.
- `profiles` — role, user type, KYC flags, payout subaccount reference.
- `platform_accounts` — platform-level Flutterwave identifiers.
- `events` — behavioural events (see Event tracking).

### Security model

- RLS on every user-facing table; sellers see only their own catalogs/orders/payouts, buyers only their own orders.
- Triggers (`orders_write_guard`, `profiles_guard_updates`, ledger/payout guards) reject client writes to money, references, roles and KYC state. Owner/migration paths (`postgres`, `service_role`, no JWT) pass through so the SQL editor and functions still work.
- All payment state changes happen in edge functions with the service role — never by the browser.

---

## Edge functions

All are deployed under `https://<project-ref>.supabase.co/functions/v1/<slug>`.

| Function | Purpose |
| --- | --- |
| `create-order` | Validates cart, prices items server-side, creates the order + items and a `checkout_key`. |
| `flutterwave-create-checkout` | Creates a Flutterwave payment for an order (amount from the order, never the client) and returns the hosted link. |
| `flutterwave-webhook` | Single webhook endpoint: `verif-hash` auth, verifies charges with Flutterwave, marks orders paid, activates subscriptions, records ledger/payout outcomes. Idempotent per reference. |
| `flutterwave-verify-payment` | Buyer-facing verification of a checkout after redirect (reads provider state, does not trust the browser). |
| `flutterwave-reconcile-order` | Re-checks a stuck order against Flutterwave and repairs status. |
| `request-payout` | Seller payout request: min amount, `transferRoute()` availability check, then `request_payout_atomic`. |
| `flutterwave-payout` | Executes an approved payout through the relay (or direct), records the outcome. |
| `flutterwave-payout-subaccount` | Creates/returns the seller's Flutterwave payout subaccount (live key only). |
| `flutterwave-subscription-checkout` | Server-priced plan checkout (`meta.kind = "subscription"`). |
| `flutterwave-balance` | Platform wallet balance for dashboards. |
| `flutterwave-wallet-sweep` | Optional sweep of platform wallet funds to seller subaccounts. |
| `flutterwave-transaction-receipt` | Receipt data for a transaction. |
| `ledger-history` | Paginated ledger entries + summary for the signed-in seller. |
| `payout-history` | Paginated payout history for the signed-in seller. |
| `flutterwave-kyc` | KYC submission/status for sellers. |
| `send-whatsapp-notification` | AiSensy WhatsApp send. |
| `track-event` | Inserts an `events` row with server-side validation. |
| `update-stock` | Decrements product stock for an order (idempotent per order). |
| `update-user-role` | Admin-only role changes. |

Shared helpers live in `supabase/functions/_shared/` (`auth.ts`, `orders.ts`, `subscriptions.ts`, `flutterwave.ts`, `utils.ts`). Amounts cross that boundary in kobo; only `flutterwave.ts` converts to naira.

---

## Buyer flow

```
Catalog → Cart → create-order → flutterwave-create-checkout → Flutterwave hosted page
      → redirect back → flutterwave-verify-payment (display only)
      → flutterwave-webhook (authoritative): verify charge → order paid → ledger credit → notify
      → fulfilment → release escrow (release_escrow) → seller balance available
```

1. **Create order** — `create-order` recomputes every line price from `products`/`catalogs` and ignores client totals. It writes a `checkout_key` so a double click cannot create two orders.
2. **Checkout** — `flutterwave-create-checkout` asks Flutterwave for a payment link for the stored order amount, with `meta` carrying `order_id`/`checkout_key`. The browser never sends an amount.
3. **Payment callback** — the buyer returns to `/orders/success`. `flutterwave-verify-payment` only *displays* state; it does not mark anything paid.
4. **Webhook** — `flutterwave-webhook` is the only writer of payment truth. It:
   - compares `verif-hash` with `FLW_SECRET_HASH` (rejecting otherwise),
   - re-verifies the transaction with `GET /v3/transactions/:id/verify` (amount, currency, status),
   - rejects amount/currency mismatches,
   - marks the order `paid` and records `transaction_reference` / `payment_reference`,
   - credits the seller ledger exactly once (idempotent on reference),
   - activates subscriptions for `meta.kind = "subscription"` before any order lookup,
   - notifies buyer and seller.
5. **Escrow release** — seller/admin fulfilment moves the order toward release; `release_escrow()` flips `escrow_status` and makes the credit available atomically. Statuses: `pending → paid → processing → shipped → delivered → completed`.
6. **Stuck order** — `flutterwave-reconcile-order` re-queries Flutterwave, and can settle an order whose webhook was lost. Run it before touching an order by hand.

---

## Seller payouts and the fixed-IP relay

Flutterwave requires transfer calls to come from a whitelisted IP. Supabase edge functions egress from shared, non-whitelistable addresses, so payouts go through a tiny relay with a static IP:

1. Seller calls `request-payout`.
2. `request-payout` checks the minimum, calls `transferRoute()`, and **fails closed** (`503 payouts_unavailable`) when no route is configured — before any balance is reserved.
3. `request_payout_atomic()` validates the ledger balance and inserts the `payouts` row (reservation) in one transaction.
4. `flutterwave-payout` sends `POST /v3/transfers` — through `FLW_RELAY_URL` with `X-Relay-Secret: $FLW_RELAY_SECRET`, or directly when `FLW_ALLOW_DIRECT_TRANSFERS=true` from an already-whitelisted host.
5. The webhook records `transfer.completed`/`transfer.failed`; the ledger is debited once and the reservation cleared or released.

Rules enforced in code:

- Per-transfer ceiling `FLW_TRANSFER_LIMIT_NGN` (default 500,000 NGN).
- Minimum payout `FLW_MIN_PAYOUT_KOBO` (default ₦1,000).
- One payout subaccount per seller, created lazily with only `account_name`, `email`, `mobilenumber`, `country` — **live key only**. Sending `bank_code`/`account_number` on this endpoint fails; the sandbox key returns 404 for subaccount creation.
- Payouts cannot exceed the available ledger balance; a reservation is made before the transfer is attempted.
- If the relay is unreachable, payouts fail closed instead of moving no money silently.

Relay contract (`supabase/relay/server.ts`, any host with a static IP):

- `GET /health` → `200 ok`, no auth.
- `POST /v3/transfers` and `GET /v3/transfers/:id` only, both requiring `X-Relay-Secret`; every other path is `404`.
- Forwards the caller's `Authorization` header and body to `api.flutterwave.com` verbatim; stores and logs nothing.
- Whitelist the relay's static IP on the Flutterwave dashboard.

A ready deployment bundle lives in `supabase/relay/deploy/`: `flw-relay.service`, `flw-relay.env.example`, an idempotent `install.sh`, and a copy-paste runbook (`deploy/README.md`).

---

## Subscriptions

1. The pricing dialog calls `flutterwave-subscription-checkout` with a plan id and billing cycle.
2. The function reads `pricing_plans.monthly_price` / `yearly_price` (kobo) — the client cannot choose a price — and creates a Flutterwave payment with `meta.kind = "subscription"` and the plan/cycle.
3. After payment, the webhook verifies the charge and calls `activateSubscriptionFromCharge`, which upserts the single `subscriptions` row per `user_id` (`status = active`, period start/end from the cycle).
4. Activation is **server-side only**. The old flow let the browser write `status: active`, which allowed anyone to grant themselves a plan; that path is gone.
5. `payment_provider` may be `flutterwave` or `NULL` (manually granted). Nothing else is accepted.

---

## Money rules

- **Store kobo, send naira.** `nairaAmount = Math.ceil(kobo / 100)`; never the reverse on input.
- Amounts are always re-derived server-side from database rows (products, plans, order totals).
- Flutterwave webhooks are authoritative; verify the transaction by id before writing state.
- Webhook auth is a constant-time comparison of `verif-hash` against `FLW_SECRET_HASH`; routing is by payload type, not event name.
- Every mutation is idempotent on the provider reference — a replayed webhook must not double-credit or double-debit.
- Ledger writes only happen inside functions/`SECURITY DEFINER` SQL (`release_escrow`, `request_payout_atomic`); client inserts are rejected by RLS and triggers.

---

## Seller ledger

The ledger is a double-entry record of a seller's balance:

```sql
create table public.ledger_entries (
  id uuid primary key default uuid_generate_v4(),
  subaccount_code text not null,
  type text not null check (type in ('credit','debit')),
  amount integer not null,
  reference text not null,
  description text,
  seller_id uuid not null references public.profiles(id),
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
```

- **credit** — money earned (escrow released for an order).
- **debit** — money paid out (completed transfer).

Balance:

```sql
select coalesce(sum(case when type = 'credit' then amount else -amount end), 0) as available
from public.ledger_entries
where seller_id = :seller_id;
```

Where entries come from:

- escrow release → one credit per order (`release_escrow()`);
- completed payout → one debit per payout reference;
- `ledger-history` serves entries and a summary to the seller (`PaymentDashboard`, `ConnectedAccountInfo`).

The old fallback (compute balance from orders minus payouts) exists only for sellers with no ledger rows; if a seller's balance looks wrong, compare the ledger sum with `sum(completed orders) − sum(completed payouts)` and reconcile through the SQL editor.

---

## Stock updates

Stock is decremented once per paid order by the `update-stock` function. Two things call it:

- **Automatically, after payment is confirmed** — `supabase/functions/_shared/orders.ts` → `markOrderPaid()` invokes `update-stock` with `{ orderId }` as soon as an order flips to paid. That runs from `flutterwave-webhook`, so stock only moves on the authoritative payment path (webhook, verify, receipt, reconcile all share it).
- **Manually, from the UI** — `src/services/StockService.ts` → `updateStockForOrder(orderId)` (via `callSupabaseFunction('update-stock', …)`), used by `OrderSuccess`'s dev-only "Update Stock" debug button and available for operational retries.

The function loads `order_items`, decrements each product (`decreaseProductStock`), and is idempotent per order so a retried call cannot decrement twice. Read-only inventory display (`getLowStockProducts` in `useProducts`, used by `LowStockAlert`) never calls it.
- Manual seller/admin edits use `updateStockQuantity` in `src/hooks/useProducts.ts`; that is separate from order-driven updates.

If stock did not move:

1. Confirm the order is actually `paid` — stock only follows a confirmed payment.
2. Check the `update-stock` function logs for the order id (`[StockService]` lines).
3. Re-run `update-stock` for that order (safe: it is idempotent).
4. Verify the products row is writable by the service role (RLS/trigger errors surface as `42501`).

---

## Event tracking

Events are stored locally in `events` — no third-party analytics:

```sql
create table public.events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade, -- null for system events
  session_id text,
  event_type text not null,
  event_data jsonb default '{}',
  source text default 'frontend',  -- frontend | backend | system
  created_at timestamptz default now()
);
```

- `src/utils/eventTracker.ts` exposes `trackEvent`, `trackPageView`, `trackButtonClick`, `trackFormSubmit`, `trackPaymentEvent`, `trackProductEvent`, `trackAuthEvent`, `trackSubscriptionEvent`, `trackKYCEvent`, `trackError`.
- `useEventTracker` / `useComponentEventTracker` (in `src/hooks`) wrap them for components; `usePageViewTracker` is mounted in the app shell.
- Writes go through the `track-event` function; RLS keeps each user to their own rows. Form tracking records field **keys**, not values.
- `VITE_ENABLE_EVENT_TRACKING=true` is required in production builds; in dev it defaults on.

Typical event types: `catalog_viewed`, `product_viewed`, `product_added_to_cart`, `checkout_initiated`, `payment_initiated`, `payment_completed`, `payment_failed`, `order_created`, `order_completed`, `subscription_initiated`, `subscription_completed`, `kyc_submitted`, `kyc_verified`, `profile_updated`, `login`, `logout`, `signup`, `page_view`, `button_click`, `form_submit`, `error_occurred`.

Queries:

```sql
select * from events where user_id = '…' order by created_at desc;
select event_type, count(*) from events group by 1 order by 2 desc;
```

---

## Guest checkout sessions

Buyers can order without an account. The guest id lives in `localStorage` and is attached to requests by `src/utils/sessionHelpers.ts` (`getGuestUserId`, `ensureSessionParams`, `withSessionParams`).

- Orders created by guests carry `is_anonymous_order = true`, `guest_id`, and an anonymous email/phone where provided.
- `get_current_guest_id()` reads the id from the request; `get_guest_orders()` returns only that guest's orders.
- RLS: a guest sees an order when `is_guest_order AND guest_id = get_current_guest_id()`, signed-in users see `auth.uid() = user_id`, admins see all.
- Always wrap guest-facing data calls in `withSessionParams()`; skipping it is the usual cause of empty results or `42501`.

Data-integrity notes: guest orders are still server-priced and server-verified — a guest checkout goes through exactly the same `create-order`/webhook path as a signed-in buyer.

---

## Password recovery

- `/auth/recovery` — `supabase.auth.resetPasswordForEmail(email, { redirectTo: '<SITE>/auth/update-password' })`.
- `/auth/update-password` — requires the recovery session, validates the confirmation and length, then `supabase.auth.updateUser({ password })`.
- Reset links are single-use and time-limited by Supabase; templates are edited under Authentication → Templates in the dashboard.
- Events: `password_recovery_requested`, `password_updated`, `error_occurred`.

---

## Affiliate program

A builder-oriented referral program: **20% recurring commission** on revenue from referred customers.

- `/affiliate` — stats (referrals, earnings, commission rate), link generation, referral list.
- `/affiliate/tools` — templates, platform comparisons, case studies, badges.
- `/affiliate/terms` — commission and payment terms.

Implementation: `affiliates` rows link referrer ↔ referred user with status (`active`/`pending`/`inactive`) and commission data; registration detects a referral code in the URL and records the relationship. `src/services/AffiliateService.ts` and `AffiliateToolsPage` front it. Commission is tracked in the database; payouts are manual.

---

## Admin runbook

### Grant the Pro plan manually

```sql
-- 1. find the plan
select id, name, monthly_price, yearly_price from pricing_plans;

-- 2. find the user
select id, email, full_name from profiles where email = 'user@example.com';

-- 3. insert (if the user has no subscription row)
insert into subscriptions (
  user_id, plan_id, status,
  current_period_start, current_period_end,
  cancel_at_period_end, payment_provider, created_at, updated_at
) values (
  'USER_ID', 'PLAN_ID', 'active',
  now(), now() + interval '1 year',
  false, null, now(), now()
);

-- …or update the existing row (subscriptions is unique on user_id)
update subscriptions
   set plan_id = 'PLAN_ID',
       status = 'active',
       current_period_start = now(),
       current_period_end = now() + interval '1 year',
       payment_provider = null,
       updated_at = now()
 where user_id = 'USER_ID';
```

`payment_provider = null` marks a manually granted subscription; `'flutterwave'` is the only other allowed value. Back up before manual edits.

### Promote/demote a user

Use `update-user-role` (admin only) or update `profiles.role` from the SQL editor — the profiles guard blocks clients from doing it.

### Investigate a payment

1. Find the order (`payment_reference`, `checkout_key`).
2. `select status, payment_status, escrow_status, transaction_reference from orders where id = '…';`
3. Check `webhook_events` for a `verif-hash`-authenticated delivery for that reference.
4. Re-check provider state with `flutterwave-verify-payment` or `flutterwave-reconcile-order`.
5. Only then fix state by hand, and make the matching ledger entry explicit.

---

## Deployment

### Frontend (Vercel)

```bash
npm run build     # vercel-build runs the same command
```

Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and (optionally) `VITE_ENABLE_EVENT_TRACKING` in the Vercel project. `vercel.json` rewrites all paths to `index.html` for client routing.

### Migrations

```bash
npx supabase link --project-ref <ref>
npx supabase migration list
npx supabase db push
```

Apply migrations **before** deploying functions that depend on new tables/functions.

### Edge functions

```bash
npx supabase functions deploy                       # all
npx supabase functions deploy flutterwave-webhook   # one
npx supabase functions delete paystack-initialize-transaction
```

Deploy `--no-verify-jwt` only where a browser has no `Authorization` header (webhook only). Keep JWT verification on everywhere else.

---

## Logs and monitoring

- Function logs: Dashboard → Edge Functions → function → Logs, or `npx supabase functions logs <slug>`.
- Look for `[webhook]`, `[payout]`, `[StockService]`, `[ledger]` prefixes — each shell function logs a short, greppable trail with references.
- `webhook_events` rows give an auditable record of authenticated deliveries, including ones replayed or rejected.
- Reconciliation checklist: platform wallet balance (`flutterwave-balance`) vs. sum of pending payouts; seller ledger sum vs. orders minus payouts; stuck orders vs. `flutterwave-reconcile-order`.
- A payout that failed mid-flight leaves the reservation in `payouts` with a failure reason — clear it through the ledger path, never by deleting rows.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Order stays `pending` after payment | webhook not delivered or hash mismatch | check `webhook_events`, confirm `FLW_SECRET_HASH`, run `flutterwave-reconcile-order` |
| Webhook returns 401 | `verif-hash` header missing/mismatched | dashboard webhook hash must equal `FLW_SECRET_HASH` exactly |
| Webhook returns 400 on amount | client-side amount tampering or currency mismatch | amounts come from the order; never pass client totals |
| `payouts_unavailable` (503) | relay not configured/unreachable | deploy the relay, set `FLW_RELAY_URL` + `FLW_RELAY_SECRET`, whitelist its IP |
| Transfer rejected: "IP not whitelisted" | egress IP not registered at Flutterwave | only the relay's static IP can be whitelisted |
| Subaccount creation fails with "Bank Code … unavailable" | bank fields sent on PSA create | send only `account_name`, `email`, `mobilenumber`, `country`, with a **live** key |
| PSA creation 404 "deprecated" | sandbox key used | subaccounts are live-key only |
| Subscription active but not entitled | client wrote status directly (old flow) | status is set by the webhook now; fix the row and inspect webhook logs |
| `order_field_protected` / `profiles.* can only be changed…` | client tried to write a guarded field | make the change in an edge function or the SQL editor |
| Guest sees no orders | missing `withSessionParams()` | wrap the query; confirm the guest id in headers |
| Stock not decremented | order not paid, or `update-stock` failed | check logs, then re-run `update-stock` for the order |
| `column "paystack_…" does not exist` | stale client/function code after the Paystack removal | redeploy functions and rebuild the frontend |
| `tsc` shim fails | broken global shim | `node node_modules/typescript/bin/tsc --noEmit` |

---

## Current limitations

- **Payouts require an external relay.** Without a deployed relay and a whitelisted IP, `request-payout` returns `503 payouts_unavailable`; this is intentional (fail closed).
- **Live payout testing is blocked by a zero wallet balance** — transfers cannot be proven end-to-end until the wallet is funded.
- **Payout subaccounts need live keys**; sandbox cannot create them.
- Sweeps (`flutterwave-wallet-sweep`) are disabled unless explicitly enabled and configured.
- Commission payouts for affiliates are manual.
