-- Anti-farming: users report farmers, admins review the evidence, guilty accounts are blocked.
-- A blocked user can make a new account, but not with the same wallet, email, X account or Privy login.
-- Server-only (service role), like every other table.

-- 1. Block state on the profile. The record stays public and frozen.
alter table public.profiles add column if not exists banned_at     timestamptz;
alter table public.profiles add column if not exists banned_reason text;
alter table public.profiles add column if not exists appealed_at   timestamptz;
alter table public.profiles add column if not exists appeal_body   text;

-- 2. User reports. One open report per reporter per target.
create table if not exists public.farm_reports (
  id          bigint generated always as identity primary key,
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  target_id   uuid not null references public.profiles(id) on delete cascade,
  reason      text not null check (reason in ('dumped_on_followers', 'coordinated_pump', 'fake_engagement', 'alt_accounts', 'other')),
  post_id     uuid references public.posts(id) on delete set null,
  detail      text check (char_length(detail) <= 1000),
  status      text not null default 'open' check (status in ('open', 'guilty', 'cleared')),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists farm_reports_one_open on public.farm_reports (reporter_id, target_id) where status = 'open';
create index if not exists farm_reports_target_idx on public.farm_reports (target_id, status);
create index if not exists farm_reports_reporter_idx on public.farm_reports (reporter_id, created_at desc);

-- 3. Admin verdicts (audit trail).
create table if not exists public.farm_verdicts (
  id         bigint generated always as identity primary key,
  target_id  uuid not null references public.profiles(id) on delete cascade,
  admin_id   uuid references public.profiles(id) on delete set null,
  decision   text not null check (decision in ('guilty', 'cleared', 'unblocked')),
  note       text,
  created_at timestamptz not null default now()
);
create index if not exists farm_verdicts_target_idx on public.farm_verdicts (target_id, created_at desc);

-- 4. Identities a blocked user can't sign up with again. Values are stored hashed, never in clear.
create table if not exists public.banned_identities (
  id         bigint generated always as identity primary key,
  kind       text not null check (kind in ('privy', 'wallet', 'email', 'x')),
  value_hash text not null,
  profile_id uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (kind, value_hash)
);
create index if not exists banned_identities_profile_idx on public.banned_identities (profile_id);

alter table public.farm_reports      enable row level security;
alter table public.farm_verdicts     enable row level security;
alter table public.banned_identities enable row level security;
revoke all on public.farm_reports      from anon, authenticated;
revoke all on public.farm_verdicts     from anon, authenticated;
revoke all on public.banned_identities from anon, authenticated;
