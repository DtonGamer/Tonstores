-- Expiry sweep for stale pending orders.
--
-- The live database ended up with four overlapping triggers on orders, one of them
-- unconditional BEFORE UPDATE. The single trigger (orders_expire_pending) and the
-- expire_pending_orders() function now live in
-- 20261201001000_orders_lockdown.sql. This file keeps only the periodic sweep that
-- catches rows nobody touched.

alter table public.orders
  add column if not exists notes text;

comment on column public.orders.notes is 'Additional notes about the order, including automatic system messages.';

create or replace function public.check_expired_pending_orders()
returns void
language plpgsql
set search_path = 'public'
as $$
begin
  update public.orders
     set status = 'failed',
         payment_status = 'failed',
         updated_at = now(),
         notes = coalesce(notes, '') ||
                 case when notes is null or notes = '' then '' else E'\n' end ||
                 'Order automatically expired after 30 minutes in pending status.'
   where status = 'pending'
     and payment_status = 'pending'
     and extract(epoch from (now() - created_at)) > 1800;
end;
$$;

-- Requires pg_cron; harmless no-op otherwise.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'check-expired-orders',
      '*/5 * * * *',
      'select public.check_expired_pending_orders()'
    );
  else
    raise notice 'pg_cron is not available; expiry runs only when a pending order is updated.';
  end if;
end $$;
