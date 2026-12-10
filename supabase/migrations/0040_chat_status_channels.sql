-- Chat: Status (24-hour stories) and Channels.
--
-- Channels are public rooms where only the owner and admins post and everyone else reads.
-- They reuse public chats: category 'channel' + admins_only = true.
alter table public.chats drop constraint if exists chats_category_chk;
alter table public.chats add constraint chats_category_chk check (category is null or category in ('crypto', 'general', 'channel'));
create index if not exists chats_channel_idx on public.chats (member_count desc, last_at desc) where category = 'channel';

-- Status: a photo or a line of text on a colour, gone after 24 hours. Can carry a token.
create table if not exists public.statuses (
  id          uuid primary key default gen_random_uuid(),
  profile_id  uuid not null references public.profiles(id) on delete cascade,
  kind        text not null check (kind in ('text', 'image')),
  body        text check (body is null or char_length(body) <= 280),
  media_url   text,
  bg          smallint not null default 0 check (bg between 0 and 11),
  mint        text,
  -- 'everyone' = anyone on Callit; 'followers' = only people who follow the poster.
  audience    text not null default 'everyone' check (audience in ('everyone', 'followers')),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '24 hours'
);
-- Tables made from the first draft of this file have no audience column.
alter table public.statuses add column if not exists audience text not null default 'everyone' check (audience in ('everyone', 'followers'));
create index if not exists statuses_live_idx on public.statuses (expires_at desc);
create index if not exists statuses_owner_idx on public.statuses (profile_id, created_at desc);

create table if not exists public.status_views (
  status_id   uuid not null references public.statuses(id) on delete cascade,
  profile_id  uuid not null references public.profiles(id) on delete cascade,
  viewed_at   timestamptz not null default now(),
  primary key (status_id, profile_id)
);
create index if not exists status_views_viewer_idx on public.status_views (profile_id);

-- Same lockdown as every other table: the server reads and writes with the service role.
alter table public.statuses enable row level security;
alter table public.status_views enable row level security;
revoke all on public.statuses from anon, authenticated;
revoke all on public.status_views from anon, authenticated;
