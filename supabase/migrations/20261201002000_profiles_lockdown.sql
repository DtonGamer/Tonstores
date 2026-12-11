-- 7.2 profiles: catalog-safe view, guard trigger, canonical policies.
--
-- Live state this replaces (verified 2026-12-01 on hhxpuadernawdgdrdnok):
--   * policy "Anyone can view profiles" (anon + authenticated, USING true) exposed
--     role, email, kyc_*, paystack_*, affiliate_*, payout and subscription columns
--     of every user to anyone with the anon key.
--   * three overlapping INSERT policies and five overlapping UPDATE policies.
--   * no trigger at all: a signed-in user could set role = 'admin',
--     kyc_verified = true or any paystack_* column on their own row.
--   * "Only admins can modify pricing plans" / "… contact submissions" were
--     attached to profiles by mistake (they have no effect on those tables).
--
-- Deliberately not frozen here: affiliate columns (is_affiliate, affiliate_status,
-- referral_code, affiliate_total_*, affiliate_commission_rate). AffiliateService
-- .applyForAffiliate and AffiliateDashboard write them from the browser today;
-- moving them server-side is Phase 5 work.
--
-- Frontend consequence: the storefront must read public_seller_profiles instead of
-- profiles. Nothing in src/ reads another user's profile today (catalog seller data
-- is denormalised), so this migration does not break the current public pages.

begin;

drop view if exists public.public_seller_profiles;

create view public.public_seller_profiles
with (security_invoker = false)
as
select
  p.id,
  p.business_name,
  p.business_description,
  p.avatar_url,
  p.phone_number,
  p.email_support,
  p.whatsapp_support,
  p.twitter_handle,
  p.instagram_handle,
  p.facebook_handle,
  p.tiktok_handle
from public.profiles p
where p.user_type = 'seller';

comment on view public.public_seller_profiles is
  'Catalog-safe seller columns for the storefront. It runs as its owner because the
   public SELECT policy on public.profiles is removed; never add paystack_*, kyc_*,
   role, email, affiliate_*, subscription or payout columns to it.';

revoke all on public.public_seller_profiles from public, anon, authenticated;
grant select on public.public_seller_profiles to anon, authenticated, service_role;

-- Referral attribution looks a referrer up by id, referral code or business name
-- from the browser, i.e. another user's row. That lookup becomes a definer
-- function returning only the id, so the profiles table can stay closed.
create or replace function public.resolve_referrer(p_code text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select p.id
    from public.profiles p
   where p.id::text = btrim(p_code)
      or p.referral_code = btrim(p_code)
      or lower(p.business_name) = lower(btrim(p_code))
   order by (p.referral_code = btrim(p_code)) desc,
            (p.id::text = btrim(p_code)) desc
   limit 1;
$$;

comment on function public.resolve_referrer(text) is
  'Maps a referral id/code/business name to a profile id without exposing the
   profiles row. Used by AffiliateService before signup.';

revoke all on function public.resolve_referrer(text) from public;
grant execute on function public.resolve_referrer(text) to anon, authenticated, service_role;

-- SELECT: own row or admin. The storefront uses public_seller_profiles.
drop policy if exists "Anyone can view profiles" on public.profiles;
drop policy if exists "Allow users to read own profile data" on public.profiles;
drop policy if exists "Users can view their own profile" on public.profiles;
drop policy if exists "profiles_select_policy" on public.profiles;
drop policy if exists "Admins can view all profiles" on public.profiles;

create policy profiles_select_own on public.profiles
  for select to authenticated
  using ((select auth.uid()) = id);

create policy profiles_select_admin on public.profiles
  for select to authenticated
  using (public.is_admin());

-- INSERT: only your own row (signup). handle_new_user is SECURITY DEFINER and bypasses RLS.
drop policy if exists "Allow authenticated users to insert their own profile" on public.profiles;
drop policy if exists "Allow user profile creation" on public.profiles;
drop policy if exists "profiles_insert_policy" on public.profiles;

create policy profiles_insert_own on public.profiles
  for insert to authenticated
  with check ((select auth.uid()) = id);

-- UPDATE: own row (field limits enforced by the guard below) or admin.
drop policy if exists "Admins can update any profile" on public.profiles;
drop policy if exists "Allow users to update own profile data including affiliate stat" on public.profiles;
drop policy if exists "Users can update own profile" on public.profiles;
drop policy if exists "Users can update their own profile" on public.profiles;
drop policy if exists "Users can update their own profiles" on public.profiles;
drop policy if exists "profiles_update_policy" on public.profiles;
drop policy if exists "Only admins can modify pricing plans" on public.profiles;
drop policy if exists "Only admins can update contact submissions" on public.profiles;
drop policy if exists "Only admins can view contact submissions" on public.profiles;

create policy profiles_update_own on public.profiles
  for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

create policy profiles_update_admin on public.profiles
  for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- DELETE: no policy on purpose. Profiles go away through auth.users cascade.

create or replace function public.profiles_guard_updates()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  frozen text[] := array[
    'id',
    'role',
    'user_type',
    'kyc_verified',
    'kyc_verified_at',
    'paystack_subaccount_code',
    'paystack_account_number',
    'paystack_bvn',
    'paystack_kyc_status',
    'paystack_kyc_submitted_at',
    'paystack_percentage_charge',
    'subscription_id',
    'last_payout_at',
    'next_payout_available_at'
  ];
  col text;
begin
  -- Owner paths: migrations and dashboard SQL carry no JWT; edge functions with the
  -- service role key are service_role; SECURITY DEFINER functions run as postgres.
  -- Only the project owner gets here without a JWT, so the SQL editor still works.
  if auth.role() is null
     or auth.role() = 'service_role'
     or current_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  if public.is_admin() then
    return new;
  end if;

  foreach col in array frozen loop
    if (to_jsonb(new) -> col) is distinct from (to_jsonb(old) -> col) then
      raise exception 'profiles.% can only be changed by an admin or the server', col
        using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$$;

drop trigger if exists profiles_guard_updates on public.profiles;
create trigger profiles_guard_updates
  before update on public.profiles
  for each row execute function public.profiles_guard_updates();

commit;
