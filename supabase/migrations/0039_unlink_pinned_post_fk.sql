-- profiles.pinned_post -> posts made posts<->profiles ambiguous for PostgREST embeds
-- (profiles!inner(...) from posts failed: home feed, payouts settle, alerts). Keep the column, drop the FK.
-- Posts are soft-deleted, so a dangling pin is just ignored by the app. Applied Dec 5, 2026.
alter table public.profiles drop constraint if exists profiles_pinned_post_fkey;
notify pgrst, 'reload schema';
