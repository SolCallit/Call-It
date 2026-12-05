import { profileFeats } from '@/lib/earnings/titles';
import { NextResponse } from 'next/server';
import { verifyPrivyToken } from '@/lib/auth/privy-server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { ownMediaUrl, isHandle } from '@/lib/db/me';
import { HANDLE_RE } from '@/lib/auth/handle';
import { adminHandles } from '@/lib/db/admin';
import { perksOf } from '@/lib/premium/perks';

/** Names nobody can take: they'd look like Callit staff or collide with app routes. */
const RESERVED = new Set(['callit', 'admin', 'support', 'help', 'official', 'team', 'staff', 'mod', 'moderator', 'system', 'root', 'api', 'home', 'market', 'profile', 'settings', 'wallet', 'swap', 'stake', 'premium', 'bookmarks', 'notifications', 'null', 'undefined']);

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) || null : undefined);

/** Updates the signed-in user's own profile text fields. */
export async function PATCH(req: Request) {
  const privyId = await verifyPrivyToken(req);
  if (!privyId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const db = supabaseAdmin();
  if (!db) return NextResponse.json({ error: 'database_not_configured' }, { status: 503 });

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: Record<string, string | null> = {};
  // Premium perks: longer bio, pinned call (lib/premium/perks).
  const me0 = await db.from('profiles').select('id, premium_tier, premium_until').eq('privy_id', privyId).maybeSingle();
  const m0 = me0.data as { id: string; premium_tier?: string | null; premium_until?: string | null } | null;
  const perks = perksOf(m0?.premium_tier && m0.premium_until && Date.parse(m0.premium_until) > Date.now() ? m0.premium_tier : null);
  if (typeof body.bio === 'string' && body.bio.trim().length > perks.bio) {
    return NextResponse.json({ error: `Bios can be up to ${perks.bio} characters${perks.bio < 500 ? '. Premium gets longer bios.' : '.'}` }, { status: 400 });
  }
  if (body.pinned_post !== undefined) {
    const pin = body.pinned_post;
    if (pin !== null && !(typeof pin === 'string' && /^[0-9a-f-]{36}$/i.test(pin))) return NextResponse.json({ error: 'invalid_post' }, { status: 400 });
    if (pin !== null && !perks.pinnedCall) return NextResponse.json({ error: 'Pinning isn’t available right now.' }, { status: 403 });
    if (pin && m0) {
      const own = await db.from('posts').select('id').eq('id', pin).eq('profile_id', m0.id).is('deleted_at', null).maybeSingle();
      if (!own.data) return NextResponse.json({ error: 'You can only pin your own post.' }, { status: 400 });
    }
    patch.pinned_post = (pin as string | null);
  }
  const f: [string, number][] = [['display_name', 40], ['bio', perks.bio], ['website', 80], ['x_handle', 30]];
  for (const [k, max] of f) {
    const v = clean(body[k], max);
    if (v !== undefined) patch[k] = k === 'x_handle' && v ? v.replace(/^@/, '') : v;
  }
  for (const k of ['avatar_url', 'banner_url']) {
    if (body[k] === null || body[k] === '') patch[k] = null;
    else if (body[k] !== undefined) {
      if (!ownMediaUrl(body[k])) return NextResponse.json({ error: 'invalid_image' }, { status: 400 });
      patch[k] = body[k] as string;
    }
  }
  if (patch.website && !/^(https?:\/\/)?[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(patch.website)) {
    return NextResponse.json({ error: 'invalid_website' }, { status: 400 });
  }
  // Username (@handle): 3–20 chars, a–z 0–9 _, unique. Follows etc. move with it (migration 0005 trigger).
  if (body.handle !== undefined) {
    const h = typeof body.handle === 'string' ? body.handle.trim().replace(/^@/, '').toLowerCase() : '';
    if (!HANDLE_RE.test(h)) return NextResponse.json({ error: 'Usernames are 3–20 characters: letters, numbers and _ only.' }, { status: 400 });
    if (RESERVED.has(h) || adminHandles().includes(h)) return NextResponse.json({ error: 'That username is reserved. Try another.' }, { status: 400 });
    const cur = await db.from('profiles').select('handle').eq('privy_id', privyId).maybeSingle();
    if (cur.data && cur.data.handle !== h) {
      const taken = await db.from('profiles').select('id').eq('handle', h).maybeSingle();
      if (taken.data) return NextResponse.json({ error: `@${h} is taken. Try another.` }, { status: 409 });
      patch.handle = h;
    }
  }
  if (!Object.keys(patch).length) return NextResponse.json({ error: 'nothing_to_update' }, { status: 400 });

  let { data, error } = await db.from('profiles').update(patch).eq('privy_id', privyId).select('*').single();
  // pinned_post arrives with migration 0037: save everything else and say so.
  if (error && /pinned_post/.test(error.message)) {
    if ('pinned_post' in patch) delete patch.pinned_post;
    if (!Object.keys(patch).length) return NextResponse.json({ error: 'Pinned calls switch on in a few minutes.' }, { status: 503 });
    ({ data, error } = await db.from('profiles').update(patch).eq('privy_id', privyId).select('*').single());
  }
  if (error) {
    if (error.code === '23505') return NextResponse.json({ error: 'That username was just taken. Try another.' }, { status: 409 });
    return NextResponse.json({ error: 'db_write', detail: error.message }, { status: 500 });
  }
  return NextResponse.json({ profile: data });
}

/**
 * GET /api/profile?handle=<h> — a public profile with follower and post counts.
 * GET /api/profile?check=<h> — is this username free? { available, reason? }
 * GET /api/profile?q=<text> — caller search by username or display name.
 */
export async function GET(req: Request) {
  const db = supabaseAdmin();
  const sp = new URL(req.url).searchParams;
  const check = sp.get('check');
  if (check !== null) {
    const h = check.trim().replace(/^@/, '').toLowerCase();
    if (!HANDLE_RE.test(h)) return NextResponse.json({ available: false, reason: '3–20 characters: letters, numbers and _' });
    if (RESERVED.has(h)) return NextResponse.json({ available: false, reason: 'Reserved' });
    if (!db) return NextResponse.json({ available: true });
    const { data } = await db.from('profiles').select('id').eq('handle', h).maybeSingle();
    return NextResponse.json({ available: !data, reason: data ? 'Taken' : undefined }, { headers: { 'cache-control': 'no-store' } });
  }
  // wallets=<a,b,c>: which of these wallets belong to Callit callers (holders list, wallet tracker).
  const wl = (sp.get('wallets') || '').split(',').map((x) => x.trim()).filter((x) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x)).slice(0, 100);
  if (wl.length) {
    if (!db) return NextResponse.json({ map: {} });
    const { data } = await db.from('profiles').select('handle, display_name, avatar_url, wallet_address').in('wallet_address', wl);
    const map: Record<string, { handle: string; display_name: string | null; avatar_url: string | null }> = {};
    (data || []).forEach((p) => { map[p.wallet_address as string] = { handle: p.handle, display_name: p.display_name, avatar_url: p.avatar_url }; });
    return NextResponse.json({ map }, { headers: { 'cache-control': 'public, s-maxage=60, stale-while-revalidate=300' } });
  }
  const q = sp.get('q');
  // A pasted wallet address finds the caller who owns it.
  if (q !== null && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q.trim())) {
    if (!db) return NextResponse.json({ profiles: [] });
    const { data } = await db.from('profiles').select('handle, display_name, avatar_url').eq('wallet_address', q.trim()).limit(1);
    return NextResponse.json({ profiles: (data || []).map((p) => ({ ...p, byWallet: true })) }, { headers: { 'cache-control': 'public, s-maxage=30' } });
  }
  if (q !== null) {
    // Caller search: username or display name. Only letters, numbers, _ and spaces get through, so the filter can't be broken out of.
    const term = q.trim().replace(/^@/, '').replace(/[^A-Za-z0-9_ ]/g, '').slice(0, 30);
    if (term.length < 2 || !db) return NextResponse.json({ profiles: [] });
    const like = `"%${term}%"`;
    const { data, error } = await db.from('profiles')
      .select('handle, display_name, avatar_url')
      .or(`handle.ilike.${like},display_name.ilike.${like}`)
      .order('handle', { ascending: true })
      .limit(12);
    if (error) return NextResponse.json({ profiles: [] }, { status: 500 });
    const tl = term.toLowerCase();
    const profiles = (data || []).sort((a, b) => Number(b.handle.startsWith(tl)) - Number(a.handle.startsWith(tl)));
    return NextResponse.json({ profiles }, { headers: { 'cache-control': 'public, s-maxage=10, stale-while-revalidate=30' } });
  }
  // feats=<handle>: streak and titles for the profile header (display only).
  const fh = sp.get('feats');
  if (fh !== null) {
    if (!db || !isHandle(fh)) return NextResponse.json({ streak: 0, bestStreak: 0, titles: [] });
    const { data: pr } = await db.from('profiles').select('id, created_at').eq('handle', fh).maybeSingle();
    if (!pr) return NextResponse.json({ streak: 0, bestStreak: 0, titles: [] });
    return NextResponse.json(await profileFeats(db, pr.id, pr.created_at), { headers: { 'cache-control': 'public, s-maxage=60, stale-while-revalidate=300' } });
  }
  const handle = sp.get('handle');
  if (!db) return NextResponse.json({ profile: null });
  if (!isHandle(handle)) return NextResponse.json({ error: 'invalid_handle' }, { status: 400 });
  const PUB = 'id, handle, display_name, bio, website, x_handle, avatar_url, banner_url, created_at';
  type PubRow = { id: string; banned_at?: string | null; [k: string]: unknown };
  let res = await db.from('profiles').select(PUB + ', banned_at, premium_tier, premium_until, pinned_post').eq('handle', handle).maybeSingle();
  // pinned_post arrives with migration 0037, banned_at with 0032.
  if (res.error && /pinned_post/.test(res.error.message)) res = await db.from('profiles').select(PUB + ', banned_at, premium_tier, premium_until').eq('handle', handle).maybeSingle();
  if (res.error && /banned_at|premium_/.test(res.error.message)) res = await db.from('profiles').select(PUB).eq('handle', handle).maybeSingle();
  const data = res.data as unknown as PubRow | null, error = res.error;
  if (error) return NextResponse.json({ error: 'db_read' }, { status: 500 });
  if (!data) return NextResponse.json({ profile: null }, { status: 404 });
  const [fr, fg, ps] = await Promise.all([
    db.from('follows').select('profile_id', { count: 'exact' }).eq('target_handle', handle).limit(1),
    db.from('follows').select('target_handle', { count: 'exact' }).eq('profile_id', data.id).limit(1),
    db.from('posts').select('id', { count: 'exact' }).eq('profile_id', data.id).is('deleted_at', null).limit(1),
  ]);
  const { id: _id, ...pub } = data;
  // Everyone can pin a post (perks.pinnedCall), so the pin shows whatever the owner's tier.
  const live = typeof pub.premium_until === 'string' && Date.parse(pub.premium_until) > Date.now();
  if (!perksOf(live ? (pub.premium_tier as string) : null).pinnedCall) pub.pinned_post = null;
  return NextResponse.json(
    { profile: { ...pub, followers: fr.count || 0, following: fg.count || 0, posts: ps.count || 0 } },
    // Counts change the moment someone follows: never serve a stale copy from the CDN.
    { headers: { 'cache-control': 'no-store' } },
  );
}
