import { NextResponse } from 'next/server';
import { burst } from '@/lib/ratelimit';
import { requireMe, maybeMe, dbOrNull, json, isMint, ownMediaUrl } from '@/lib/db/me';
import { cleanBody } from '@/lib/chat/guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const nocache = { headers: { 'cache-control': 'no-store' } };
const missing = (m?: string) => !!m && /statuses|status_views|does not exist|schema cache/i.test(m);

type Row = { id: string; profile_id: string; kind: 'text' | 'image'; body: string | null; media_url: string | null; bg: number; mint: string | null; audience: string; created_at: string;
  profiles: { handle: string; display_name: string | null; avatar_url: string | null } | null };

/**
 * GET /api/status   every live status (last 24h), grouped by person.
 *   Yours first, then people you follow, then everyone else; unseen before seen.
 *   Only mutuals (you follow them and they follow you) get the content. Everyone else gets a
 *   locked entry: who has a live status and how many, never what's in it.
 */
export async function GET(req: Request) {
  const db = dbOrNull();
  if (!db) return json({ people: [] });
  const me = await maybeMe(req);
  const sel = (cols: string) => db.from('statuses').select(cols)
    .gt('expires_at', new Date().toISOString()).order('created_at', { ascending: true }).limit(400);
  let { data, error } = await sel('id, profile_id, kind, body, media_url, bg, mint, audience, created_at');
  // Table made before the Public/Private option: read without it (everything counts as public).
  if (error && /audience/.test(error.message)) ({ data, error } = await sel('id, profile_id, kind, body, media_url, bg, mint, created_at'));
  if (error) return missing(error.message) ? NextResponse.json({ people: [], pending: true, detail: error.message }, nocache) : json({ error: 'db_read', detail: error.message }, 500);
  // Posters looked up on their own (no embedded join, so a stale schema cache can't break the read).
  const raw = (data || []) as unknown as Row[];
  const pids = [...new Set(raw.map((r) => r.profile_id))];
  const prof = new Map<string, Row['profiles']>();
  if (pids.length) {
    const { data: ps } = await db.from('profiles').select('id, handle, display_name, avatar_url').in('id', pids);
    for (const p of (ps || []) as { id: string; handle: string; display_name: string | null; avatar_url: string | null }[]) prof.set(p.id, { handle: p.handle, display_name: p.display_name, avatar_url: p.avatar_url });
  }
  for (const r of raw) r.profiles = prof.get(r.profile_id) || null;
  const seen = new Set<string>(), follows = new Set<string>(), fans = new Set<string>(), views: Record<string, number> = {};
  if (me) {
    const [{ data: f }, { data: back }] = await Promise.all([
      db.from('follows').select('target_handle').eq('profile_id', me.id),
      pids.length ? db.from('follows').select('profile_id, target_handle').in('profile_id', pids) : Promise.resolve({ data: [] as { profile_id: string; target_handle: string }[] }),
    ]);
    for (const x of f || []) follows.add(String(x.target_handle).toLowerCase());
    const mh = me.handle.toLowerCase();
    for (const x of (back || []) as { profile_id: string; target_handle: string }[]) if (String(x.target_handle).toLowerCase() === mh) fans.add(x.profile_id);
  }
  const mutual = (r: Row) => !!me && (r.profile_id === me.id || (follows.has(r.profiles!.handle.toLowerCase()) && fans.has(r.profile_id)));
  const all = raw.filter((r) => r.profiles);
  const rows = all.filter(mutual);
  const ids = rows.map((r) => r.id);
  if (me && ids.length) {
    const { data: v } = await db.from('status_views').select('status_id').eq('profile_id', me.id).in('status_id', ids);
    for (const x of v || []) seen.add(x.status_id as string);
    const mine = rows.filter((r) => r.profile_id === me.id).map((r) => r.id);
    if (mine.length) {
      const { data: vc } = await db.from('status_views').select('status_id').in('status_id', mine).neq('profile_id', me.id);
      for (const x of vc || []) views[x.status_id as string] = (views[x.status_id as string] || 0) + 1;
    }
  }

  const by = new Map<string, { handle: string; name: string | null; avatar: string | null; mine: boolean; follow: boolean; items: unknown[]; unseen: number; last: string }>();
  for (const r of rows) {
    const p = r.profiles!;
    let g = by.get(r.profile_id);
    if (!g) by.set(r.profile_id, (g = { handle: p.handle, name: p.display_name, avatar: p.avatar_url, mine: !!me && r.profile_id === me.id, follow: follows.has(p.handle.toLowerCase()), items: [], unseen: 0, last: r.created_at }));
    const s = seen.has(r.id) || g.mine;
    if (!s) g.unseen++;
    g.last = r.created_at;
    g.items.push({ id: r.id, kind: r.kind, body: r.body, media: r.media_url, bg: r.bg, mint: r.mint, priv: r.audience === 'followers', at: r.created_at, seen: s, ...(g.mine ? { views: views[r.id] || 0 } : {}) });
  }
  const people = [...by.values()].sort((a, b) =>
    Number(b.mine) - Number(a.mine) || Number(b.unseen > 0) - Number(a.unseen > 0) || Number(b.follow) - Number(a.follow) || b.last.localeCompare(a.last));
  // Locked: live statuses you can't open yet. Count and time only.
  const lk = new Map<string, { handle: string; name: string | null; avatar: string | null; locked: true; follow: boolean; followsYou: boolean; n: number; last: string; items: []; unseen: 0 }>();
  for (const r of all) {
    if (mutual(r)) continue;
    const p = r.profiles!;
    let g = lk.get(r.profile_id);
    if (!g) lk.set(r.profile_id, (g = { handle: p.handle, name: p.display_name, avatar: p.avatar_url, locked: true, follow: follows.has(p.handle.toLowerCase()), followsYou: fans.has(r.profile_id), n: 0, last: r.created_at, items: [], unseen: 0 }));
    g.n++; g.last = r.created_at;
  }
  const locked = [...lk.values()].sort((a, b) => Number(b.follow || b.followsYou) - Number(a.follow || a.followsYou) || b.last.localeCompare(a.last));
  return NextResponse.json({ people: [...people.slice(0, 80), ...locked.slice(0, 80)] }, nocache);
}

/**
 * POST /api/status
 *  { action:'create', kind:'text'|'image', body?, media?, bg?, mint?, audience?:'everyone'|'followers' }  → { id }
 *  { action:'view', ids:[...] }                                        mark seen
 *  { action:'delete', id }                                             remove your own
 */
export async function POST(req: Request) {
  const ctx = await requireMe(req);
  if (ctx instanceof NextResponse) return ctx;
  const { db, me } = ctx;
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

  if (b.action === 'view') {
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter(uuid).slice(0, 50);
    if (!ids.length) return json({ ok: true });
    const { error } = await db.from('status_views').upsert(ids.map((status_id) => ({ status_id, profile_id: me.id })), { onConflict: 'status_id,profile_id', ignoreDuplicates: true });
    if (error && !/foreign key/i.test(error.message)) return json({ error: missing(error.message) ? 'run_migration_0040' : 'db_write' }, missing(error.message) ? 503 : 500);
    return json({ ok: true });
  }

  if (b.action === 'delete') {
    if (!uuid(b.id)) return json({ error: 'invalid' }, 400);
    const { error } = await db.from('statuses').delete().eq('id', b.id).eq('profile_id', me.id);
    if (error) return json({ error: 'db_write' }, 500);
    return json({ ok: true });
  }

  if (b.action !== 'create') return json({ error: 'invalid' }, 400);
  if (!burst('status:' + me.id, 10, 3_600_000)) return json({ error: 'Slow down. Up to 10 statuses an hour.' }, 429);
  const kind = b.kind === 'image' ? 'image' : 'text';
  const body = cleanBody(typeof b.body === 'string' ? b.body : '', 280) || null;
  const media = kind === 'image' ? b.media : null;
  if (kind === 'image' && (!ownMediaUrl(media) || /tenor|giphy/.test(String(media)))) return json({ error: 'bad_image' }, 400);
  if (kind === 'text' && !body) return json({ error: 'Write something first.' }, 400);
  const bg = Number.isInteger(b.bg) && (b.bg as number) >= 0 && (b.bg as number) <= 11 ? (b.bg as number) : 0;
  const { count } = await db.from('statuses').select('id', { count: 'exact', head: true }).eq('profile_id', me.id).gt('expires_at', new Date().toISOString());
  if ((count || 0) >= 30) return json({ error: 'You have 30 live statuses. Let some expire first.' }, 429);
  const row: Record<string, unknown> = { profile_id: me.id, kind, body, media_url: media as string | null, bg, mint: isMint(b.mint) ? b.mint : null, audience: b.audience === 'followers' ? 'followers' : 'everyone' };
  let { data, error } = await db.from('statuses').insert(row).select('id').single();
  // No audience column yet: a Private status would leak as public, so refuse it; post Public ones without the column.
  if (error && /audience/.test(error.message)) {
    if (row.audience === 'followers') return json({ error: 'Private status switches on after the database update. Post it as Public for now.' }, 503);
    delete row.audience;
    ({ data, error } = await db.from('statuses').insert(row).select('id').single());
  }
  if (error) return json({ error: missing(error.message) ? 'run_migration_0040' : 'db_write', detail: error.message }, missing(error.message) ? 503 : 500);
  return json({ id: data!.id });
}
