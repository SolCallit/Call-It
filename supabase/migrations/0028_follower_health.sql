-- Callit: follower health. A caller only earns on a follower's buy once that follower is in profit.
-- Each buy through a call snapshots the call's rolling-average X at that moment (call_x). An hour or more
-- after the buy, the caller is credited the first time the call's rolling-average X is back at or above it.
-- Buys made before this migration (call_x is null) keep the old rule.
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.transactions add column if not exists call_x numeric;
create index if not exists transactions_call_buy_idx on public.transactions (call_ref, created_at) where kind = 'buy' and call_ref is not null;
