-- Escrow columns on orders.
--
-- This file previously also:
--   * set escrow_status default 'held' (live has no default: escrow starts null and is
--     set by the payment webhook), and
--   * created public release_funds_to_seller() / refund_funds_to_buyer() which any
--     authenticated user could call and which flip escrow state without a payment
--     check. Neither function exists in the live database and they must not come back;
--     releases are implemented by the release-escrow migration/function (Phase 3).
--
-- It also created the wide-open "Allow order status updates from client" and
-- "Allow buyer to update escrow status" policies. Those are gone; the canonical
-- policies and guard triggers live in 20261201001000_orders_lockdown.sql.

alter table public.orders
  add column if not exists escrow_status text;

alter table public.orders
  alter column escrow_status drop default;

alter table public.orders
  add column if not exists release_date timestamp with time zone;

comment on column public.orders.escrow_status is 'Escrow status: held, released, refunded. Set by the payment webhook, never by the browser.';
comment on column public.orders.release_date is 'When escrow was released to the seller.';
