-- Callit: daily check-in and daily quest points get their own kinds in the points ledger.
-- The app works before this runs (it stores them as 'bonus'; the ci:/qd: refs keep them apart).
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.points drop constraint if exists points_kind_check;
alter table public.points add constraint points_kind_check
  check (kind in ('trade', 'call', 'bonus', 'admin', 'referral', 'creator', 'daily', 'quest'));
