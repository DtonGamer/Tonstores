-- Order status auditing only.
--
-- This file used to also create two wide-open UPDATE policies ("Allow order status
-- updates", "Allow webhook order status updates") with USING (true). They are not in
-- the live database and let anyone rewrite payment fields; the canonical policies are
-- in 20261201001000_orders_lockdown.sql. Do not reintroduce policies here.

create table if not exists public.order_status_logs (
  id uuid default uuid_generate_v4() primary key,
  order_id uuid references public.orders(id) not null,
  previous_status varchar not null,
  new_status varchar not null,
  previous_payment_status varchar not null,
  new_payment_status varchar not null,
  created_at timestamp with time zone default now() not null
);

create or replace function public.log_order_status_change()
returns trigger
language plpgsql
security definer
set search_path = 'public'
as $$
begin
  insert into public.order_status_logs (
    order_id,
    previous_status,
    new_status,
    previous_payment_status,
    new_payment_status,
    created_at
  ) values (
    new.id,
    old.status,
    new.status,
    old.payment_status,
    new.payment_status,
    now()
  );
  return new;
end;
$$;

drop trigger if exists order_status_change_trigger on public.orders;
create trigger order_status_change_trigger
  after update of status, payment_status on public.orders
  for each row
  when (old.status is distinct from new.status
        or old.payment_status is distinct from new.payment_status)
  execute function public.log_order_status_change();
