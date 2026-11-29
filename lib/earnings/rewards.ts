import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { JUP_CUT, REFERRAL, REFERRAL_PCT, referralOn, CALL_POINTS, CREATOR, creatorOn } from '@/lib/fees/model';

type PointRow = { profile_id: string; kind: string; amount: number; ref: string; note: string };
const day = (iso: string) => iso.slice(0, 10); // UTC day
const isUuid = (s: string | null | undefined) => !!s && /^[0-9a-f-]{36}$/i.test(s);

async function upsertPoints(db: SupabaseClient, rows: PointRow[], update = false): Promise<number> {
  const uniq = [...new Map(rows.map((r) => [r.ref, r])).values()];
  let n = 0;
  for (let i = 0; i < uniq.length; i += 500) {
    const { error } = await db.from('points').upsert(uniq.slice(i, i + 500), { onConflict: 'ref', ignoreDuplicates: !update });
    if (error) { console.warn('[rewards] points', error.message); return n; } // migration 0029 not run yet
    n += Math.min(500, uniq.length - i);
  }
  return n;
}

/** Who invited whom (profiles.referred_by). Empty before migration 0029. */
async function invites(db: SupabaseClient): Promise<{ id: string; referred_by: string; created_at: string }[]> {
  const { data, error } = await db.from('profiles').select('id, referred_by, created_at').not('referred_by', 'is', null).limit(20000);
  if (error) return [];
  return (data || []) as { id: string; referred_by: string; created_at: string }[];
}

/**
 * Referral fee share: the inviter earns REFERRAL_PCT of Callit's fee on every verified buy their invitee makes.
 * One earnings row per trade ("rf:" + signature), paid like any other earning. Idempotent.
 */
export async function creditReferrals(db: SupabaseClient): Promise<{ credited: number; usd: number }> {
  if (!referralOn()) return { credited: 0, usd: 0 };
  const inv = await invites(db);
  if (!inv.length) return { credited: 0, usd: 0 };
  const by = new Map(inv.map((i) => [i.id, i.referred_by]));
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const { data: buys } = await db.from('transactions').select('signature, profile_id, fee_usd')
    .eq('kind', 'buy').eq('verified', true).gt('fee_usd', 0).gte('created_at', since).in('profile_id', [...by.keys()]).limit(5000);
  const rows = ((buys || []) as { signature: string; profile_id: string; fee_usd: number }[])
    .filter((b) => by.get(b.profile_id) && by.get(b.profile_id) !== b.profile_id)
    .map((b) => ({
      profile_id: by.get(b.profile_id)!, kind: 'referral', call_id: null, tx_signature: 'rf:' + b.signature, bought_in: false,
      share_pct: REFERRAL_PCT, fee_usd: Number(b.fee_usd), usd: +(Number(b.fee_usd) * (1 - JUP_CUT) * (REFERRAL_PCT / 100)).toFixed(6),
    })).filter((r) => r.usd > 0);
  if (!rows.length) return { credited: 0, usd: 0 };
  const { error } = await db.from('earnings').upsert(rows, { onConflict: 'tx_signature', ignoreDuplicates: true });
  if (error) { console.warn('[referral]', error.message); return { credited: 0, usd: 0 }; }
  return { credited: rows.length, usd: rows.reduce((a, r) => a + r.usd, 0) };
}

/**
 * Referral points. An invite counts once the invitee makes a verified trade worth REFERRAL.activateUsd+
 * (sign-ups alone earn nothing). +activePts per active invite; active invites on one UTC day unlock each
 * daily bonus tier once (10 → +25, 25 → +75, …). Refs: "ri:" invitee, "rb:" inviter:day:tier.
 */
export async function referralPoints(db: SupabaseClient): Promise<number> {
  if (!referralOn()) return 0;
  const inv = await invites(db);
  if (!inv.length) return 0;
  const { data: tx } = await db.from('transactions').select('profile_id, created_at')
    .in('kind', ['buy', 'sell', 'swap']).eq('verified', true).gte('usd_value', REFERRAL.activateUsd())
    .in('profile_id', inv.map((i) => i.id)).order('created_at', { ascending: true }).limit(20000);
  const firstTrade = new Map<string, string>();
  for (const t of (tx || []) as { profile_id: string; created_at: string }[]) if (!firstTrade.has(t.profile_id)) firstTrade.set(t.profile_id, t.created_at);
  const rows: PointRow[] = [];
  const perDay = new Map<string, number>(); // inviter|day → active invites that day
  for (const i of inv) {
    const at = firstTrade.get(i.id);
    if (!at || i.referred_by === i.id) continue;
    rows.push({ profile_id: i.referred_by, kind: 'referral', amount: REFERRAL.activePts, ref: 'ri:' + i.id, note: 'Invite became active' });
    const k = i.referred_by + '|' + day(at);
    perDay.set(k, (perDay.get(k) || 0) + 1);
  }
  for (const [k, n] of perDay) {
    const [who, d] = k.split('|');
    for (const t of REFERRAL.dayBonus) if (n >= t.n) rows.push({ profile_id: who, kind: 'referral', amount: t.pts, ref: `rb:${who}:${d}:${t.n}`, note: `${t.n} active invites in one day` });
  }
  return rows.length ? upsertPoints(db, rows) : 0;
}

/** +CALL_POINTS.pts for each of your first CALL_POINTS.perDay calls per UTC day (real token calls only). */
export async function callPoints(db: SupabaseClient): Promise<number> {
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const { data } = await db.from('posts').select('id, profile_id, token_sym, created_at')
    .eq('kind', 'meme').is('deleted_at', null).gt('entry_mc', 0).gte('created_at', since)
    .order('created_at', { ascending: true }).limit(5000);
  const count = new Map<string, number>();
  const rows: PointRow[] = [];
  for (const c of (data || []) as { id: string; profile_id: string; token_sym: string | null; created_at: string }[]) {
    const k = c.profile_id + '|' + day(c.created_at), n = (count.get(k) || 0) + 1;
    count.set(k, n);
    if (n <= CALL_POINTS.perDay) rows.push({ profile_id: c.profile_id, kind: 'call', amount: CALL_POINTS.pts, ref: 'c:' + c.id, note: `Called $${c.token_sym || '?'}` });
  }
  return rows.length ? upsertPoints(db, rows) : 0;
}

/**
 * Creator points for regular posts, from engagement by REAL accounts only (see CREATOR in the fee model).
 * One row per post ("cr:" + post id); its amount follows the post's score while the post is in the window.
 */
export async function creatorPoints(db: SupabaseClient): Promise<number> {
  if (!creatorOn()) return 0;
  const since = new Date(Date.now() - CREATOR.windowDays * 864e5).toISOString();
  const { data: posts } = await db.from('posts').select('id, profile_id').eq('kind', 'random').is('deleted_at', null).gte('created_at', since).limit(3000);
  const P = (posts || []) as { id: string; profile_id: string }[];
  if (!P.length) return 0;
  const ids = P.map((p) => p.id), author = new Map(P.map((p) => [p.id, p.profile_id]));
  const [{ data: re }, { data: rp }, { data: qt }] = await Promise.all([
    db.from('post_reactions').select('post_ref, profile_id, kind').in('post_ref', ids).limit(50000),
    db.from('post_replies').select('post_ref, profile_id').in('post_ref', ids).is('deleted_at', null).limit(50000),
    db.from('posts').select('quote_ref, profile_id').in('quote_ref', ids).is('deleted_at', null).limit(50000),
  ]);
  type Hit = { post: string; who: string; w: number; key: string };
  const hits: Hit[] = [];
  for (const r of (re || []) as { post_ref: string; profile_id: string; kind: string }[])
    hits.push({ post: r.post_ref, who: r.profile_id, w: r.kind === 'repost' ? CREATOR.repost : CREATOR.like, key: r.kind });
  for (const r of (rp || []) as { post_ref: string; profile_id: string }[]) hits.push({ post: r.post_ref, who: r.profile_id, w: CREATOR.reply, key: 'reply' });
  for (const r of (qt || []) as { quote_ref: string; profile_id: string }[]) hits.push({ post: r.quote_ref, who: r.profile_id, w: CREATOR.repost, key: 'quote' });
  const fans = [...new Set(hits.map((h) => h.who))];
  if (!fans.length) return 0;
  // Real accounts: CREATOR.realMinAgeDays+ old, with at least one call or one verified trade.
  const old = new Date(Date.now() - CREATOR.realMinAgeDays * 864e5).toISOString();
  const [{ data: aged }, { data: callers }, { data: traders }] = await Promise.all([
    db.from('profiles').select('id').in('id', fans).lte('created_at', old).limit(20000),
    db.from('posts').select('profile_id').eq('kind', 'meme').is('deleted_at', null).in('profile_id', fans).limit(20000),
    db.from('transactions').select('profile_id').eq('verified', true).in('kind', ['buy', 'sell', 'swap']).in('profile_id', fans).limit(20000),
  ]);
  const active = new Set([...(callers || []), ...(traders || [])].map((r: { profile_id: string }) => r.profile_id));
  const real = new Set(((aged || []) as { id: string }[]).map((r) => r.id).filter((id) => active.has(id)));
  const score = new Map<string, number>(), people = new Map<string, Set<string>>(), counted = new Set<string>();
  for (const h of hits) {
    if (!real.has(h.who) || author.get(h.post) === h.who) continue;
    const k = h.post + '|' + h.who + '|' + h.key;
    if (counted.has(k)) continue;
    counted.add(k);
    score.set(h.post, (score.get(h.post) || 0) + h.w);
    (people.get(h.post) || people.set(h.post, new Set()).get(h.post)!).add(h.who);
  }
  const rows: PointRow[] = [];
  for (const [post, s] of score) {
    if ((people.get(post)?.size || 0) < CREATOR.minReal) continue;
    rows.push({ profile_id: author.get(post)!, kind: 'creator', amount: Math.min(CREATOR.perPostCap, s), ref: 'cr:' + post, note: 'Post engagement' });
  }
  return rows.length ? upsertPoints(db, rows, true) : 0;
}
