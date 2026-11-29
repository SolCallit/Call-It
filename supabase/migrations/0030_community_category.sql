-- Callit: public groups are Communities, in two categories: 'crypto' (tokens, trading, narratives)
-- and 'general' (everything else: sports, music, tech, local, fun). Shown as Crypto / Non-crypto.
-- Old public groups without a category count as crypto.
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.chats add column if not exists category text;
alter table public.chats drop constraint if exists chats_category_chk;
alter table public.chats add constraint chats_category_chk check (category is null or category in ('crypto', 'general'));
