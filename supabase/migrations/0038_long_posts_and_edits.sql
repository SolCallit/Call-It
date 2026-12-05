-- Callit: X-style long posts and edits.
-- Posts can be up to 4,000 characters (25,000 with Premium, checked by the server); the database allows 25,000.
-- Posts can be edited for 1 hour after posting, up to 5 times, and show "Edited".
-- Run once in Supabase → SQL Editor → New query → paste → Run. Safe to re-run.

alter table public.posts drop constraint if exists posts_body_check;
alter table public.posts add constraint posts_body_check check (char_length(body) <= 25000);

alter table public.posts add column if not exists edited_at  timestamptz;
alter table public.posts add column if not exists edit_count int not null default 0;
