-- Callit Premium: pin one of your calls to the top of your profile.
-- The app works before this runs (pinning just says it's switching on). Safe to re-run.
alter table public.profiles add column if not exists pinned_post uuid references public.posts(id) on delete set null;
