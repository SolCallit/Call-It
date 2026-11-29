-- Callit: referrals, call points, tiered cashback and creator points.
-- - profiles.referred_by: who invited this account (set once, only when the account is created)
-- - points kinds: 'referral' (active invites + daily bonus) and 'creator' (viral posts, its own tally)
-- - creator points never count toward cashback, the points board or the airdrop points: points_of and
--   points_board leave them out, and creator_board ranks them separately
-- - earnings kind 'referral': the inviter's share of Callit's fee on their invitees' buys
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.profiles add column if not exists referred_by uuid references public.profiles(id) on delete set null;
alter table public.profiles add column if not exists referred_at timestamptz;
create index if not exists profiles_referred_by_idx on public.profiles (referred_by) where referred_by is not null;

alter table public.points drop constraint if exists points_kind_check;
alter table public.points add constraint points_kind_check check (kind in ('trade', 'call', 'bonus', 'admin', 'referral', 'creator'));

alter table public.earnings drop constraint if exists earnings_kind_chk;
alter table public.earnings add constraint earnings_kind_chk check (kind in ('caller', 'cashback', 'hold', 'referral'));

create or replace function public.points_of(p uuid) returns numeric language sql stable set search_path = public, pg_temp as $$
  select coalesce(sum(amount), 0) from public.points where profile_id = p and kind <> 'creator'
$$;

create or replace function public.points_board(p_since timestamptz, p_limit int)
returns table (profile_id uuid, handle text, display_name text, avatar_url text, pts numeric) language sql stable set search_path = public, pg_temp as $$
  select x.profile_id, pr.handle, pr.display_name, pr.avatar_url, x.pts from (
    select profile_id, sum(amount) as pts from public.points where created_at >= p_since and kind <> 'creator' group by profile_id
  ) x join public.profiles pr on pr.id = x.profile_id
  order by x.pts desc limit p_limit
$$;

create or replace function public.creator_board(p_since timestamptz, p_limit int)
returns table (profile_id uuid, handle text, display_name text, avatar_url text, pts numeric) language sql stable set search_path = public, pg_temp as $$
  select x.profile_id, pr.handle, pr.display_name, pr.avatar_url, x.pts from (
    select profile_id, sum(amount) as pts from public.points where created_at >= p_since and kind = 'creator' group by profile_id
  ) x join public.profiles pr on pr.id = x.profile_id
  order by x.pts desc limit p_limit
$$;

revoke all on function public.points_of(uuid) from public, anon, authenticated;
revoke all on function public.points_board(timestamptz, int) from public, anon, authenticated;
revoke all on function public.creator_board(timestamptz, int) from public, anon, authenticated;
grant execute on function public.points_of(uuid) to service_role;
grant execute on function public.points_board(timestamptz, int) to service_role;
grant execute on function public.creator_board(timestamptz, int) to service_role;
