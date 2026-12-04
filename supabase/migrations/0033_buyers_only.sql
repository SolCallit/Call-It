-- Callit: per-call "Buyers only" comments. The caller can lock their call's thread to people
-- who bought through it ($2+). The switch stays hidden until NEXT_PUBLIC_BUYERS_ONLY=1.
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.posts add column if not exists buyers_only boolean not null default false;

-- Fast "who bought through this call" lookups for the reply badges.
create index if not exists transactions_call_ref_buy_idx on public.transactions (call_ref) where kind = 'buy' and verified;
