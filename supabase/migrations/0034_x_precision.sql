-- Callit: cap the precision of call multiples. x_avg is a running 80/20 average, and in an unbounded
-- numeric every update multiplies the digit count (some rows held 5,000-byte numbers). 6 decimals is plenty.
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.posts
  alter column x_avg  type numeric(20,6) using round(x_avg, 6),
  alter column peak_x type numeric(20,6) using round(peak_x, 6),
  alter column hi_x   type numeric(20,6) using round(hi_x, 6);

alter table public.transactions
  alter column call_x type numeric(20,6) using round(call_x, 6);
