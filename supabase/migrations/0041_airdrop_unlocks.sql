-- Grow to Unlock: each airdrop step is saved the first time the 7-day average market cap reaches it,
-- so a step that has unlocked stays unlocked even if the price dips later.
create table if not exists public.airdrop_unlocks (
  step        int primary key,
  mc_target   numeric not null,
  avg_mc      numeric,
  reached_at  timestamptz not null default now()
);
alter table public.airdrop_unlocks enable row level security;
revoke all on public.airdrop_unlocks from anon, authenticated;
