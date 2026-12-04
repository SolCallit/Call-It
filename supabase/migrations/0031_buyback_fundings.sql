-- Buyback wallet fundings: each SOL transfer from the treasury into the buyback wallet,
-- confirmed on-chain by Callit. Used to work out how much buyback share is still owed.
create table if not exists public.buyback_fundings (
  id uuid primary key default gen_random_uuid(),
  tx_sig text not null unique,
  reference text,
  sol numeric not null,
  usd numeric,
  created_by uuid,
  created_at timestamptz not null default now()
);
alter table public.buyback_fundings enable row level security;
revoke all on public.buyback_fundings from anon, authenticated;
