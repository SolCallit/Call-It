-- Callit Premium: two tiers, paid in SOL/USDC to the treasury (verified on-chain) or granted by an admin.
-- Staking unlocks come with $CALL. Server-only (service role), like every other table.

alter table public.profiles add column if not exists premium_tier  text check (premium_tier in ('premium', 'ultramax'));
alter table public.profiles add column if not exists premium_until timestamptz;

create table if not exists public.premium_payments (
  id         bigint generated always as identity primary key,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  tier       text not null check (tier in ('premium', 'ultramax')),
  plan       text not null check (plan in ('monthly', 'yearly', 'grant')),
  source     text not null default 'pay' check (source in ('pay', 'grant', 'stake')),
  asset      text check (asset in ('SOL', 'USDC')),
  amount     numeric,
  usd        numeric,
  days       int not null,
  signature  text unique,
  note       text,
  created_at timestamptz not null default now()
);
create index if not exists premium_payments_profile_idx on public.premium_payments (profile_id, created_at desc);

alter table public.premium_payments enable row level security;
revoke all on public.premium_payments from anon, authenticated;
