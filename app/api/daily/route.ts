import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requireMe, json } from '@/lib/db/me';
import { DAILY } from '@/lib/fees/model';
import { tierOf } from '@/lib/premium/server';
import { perksOf } from '@/lib/premium/perks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Daily check-in + quests. Points go in the normal ledger with unique refs, so a double tap can't pay twice:
   ci:<profile>:<YYYY-MM-DD> for the check-in, qd:<quest>:<profile>:<YYYY-MM-DD> for each quest. */

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const UUID = /^[0-9a-f-]{36}$/i;

type State = Awaited<ReturnType<typeof state>>;
async function state(db: SupabaseClient, id: string) {
  const now = new Date(), today = dayOf(now), yday = dayOf(new Date(now.getTime() - 864e5)), d2 = dayOf(new Date(now.getTime() - 2 * 864e5));
  const dayStart = today + 'T00:00:00.000Z';
  const base = DAILY.base();
  const [{ data: ci }, { data: tx }, { data: posts }, { data: first }, { data: shields }, tier] = await Promise.all([
    db.from('points').select('ref, amount').in('ref', [`ci:${id}:${today}`, `ci:${id}:${yday}`, `ci:${id}:${d2}`, ...DAILY.quests.map((q) => `qd:${q.id}:${id}:${today}`)]),
    db.from('transactions').select('kind, usd_value, call_ref').eq('profile_id', id).eq('verified', true).in('kind', ['buy', 'sell', 'swap']).gte('created_at', dayStart).limit(500),
    db.from('posts').select('id, buy_sig').eq('profile_id', id).eq('kind', 'meme').is('deleted_at', null).gte('created_at', dayStart).limit(50),
    db.from('transactions').select('id').eq('profile_id', id).eq('verified', true).in('kind', ['buy', 'sell', 'swap']).gte('usd_value', DAILY.activateUsd).limit(1),
    // Streak shield uses in the last 7 days (Premium: one missed day a week keeps the streak).
    db.from('points').select('ref').like('ref', `cs:${id}:%`).gte('created_at', new Date(now.getTime() - 7 * 864e5).toISOString()).limit(5),
    tierOf(db, id),
  ]);
  const got = new Map(((ci || []) as { ref: string; amount: number }[]).map((r) => [r.ref, Number(r.amount)]));
  const todayAmt = got.get(`ci:${id}:${today}`), ydayAmt = got.get(`ci:${id}:${yday}`), d2Amt = got.get(`ci:${id}:${d2}`);
  // Day in the 7-day run: yesterday's day + 1 (back to 1 after day 7 or after a missed day).
  const next = (n: number) => (n >= 1 && n < DAILY.days ? n + 1 : 1);
  const ydayN = ydayAmt ? Math.round(ydayAmt / base) : 0, d2N = d2Amt ? Math.round(d2Amt / base) : 0;
  const hasShield = perksOf(tier).streakShield, shieldUsed = !!shields?.length;
  // Missed only yesterday, Premium, shield not used this week: the streak carries on from the day before.
  const shieldSaves = !todayAmt && !ydayAmt && !!d2N && hasShield && !shieldUsed;
  const day = todayAmt ? Math.round(todayAmt / base) : ydayN ? next(ydayN) : shieldSaves ? next(d2N) : 1;

  // Quest checks, from verified facts only.
  const T = (tx || []) as { kind: string; usd_value: number | null; call_ref: string | null }[];
  const mine = new Set(((posts || []) as { id: string }[]).map((p) => p.id));
  const callRefs = [...new Set(T.filter((t) => t.kind === 'buy' && t.call_ref && UUID.test(t.call_ref) && !mine.has(t.call_ref)).map((t) => t.call_ref as string))];
  let boughtOthers = false;
  if (callRefs.length) {
    const { data: owners } = await db.from('posts').select('id').in('id', callRefs).neq('profile_id', id).limit(1);
    boughtOthers = !!owners?.length;
  }
  const done: Record<string, boolean> = {
    trade: T.some((t) => Number(t.usd_value) >= DAILY.activateUsd),
    buycall: boughtOthers,
    call: ((posts || []) as { buy_sig: string | null }[]).some((p) => !!p.buy_sig),
  };
  return {
    today, yday, day, checkedIn: todayAmt != null, base, days: DAILY.days,
    shield: { has: hasShield, ready: hasShield && !shieldUsed, saves: shieldSaves },
    schedule: Array.from({ length: DAILY.days }, (_, i) => (i + 1) * base),
    eligible: !DAILY.needsTrade() || !!first?.length, activateUsd: DAILY.activateUsd,
    resetsAt: new Date(Date.parse(dayStart) + 864e5).toISOString(),
    quests: DAILY.quests.map((q) => ({ ...q, done: done[q.id], claimed: got.has(`qd:${q.id}:${id}:${today}`) })),
  };
}

/** Insert one ledger row. Uses its own kind when migration 0036 has run, 'bonus' before that (the ref keeps it apart). */
async function award(db: SupabaseClient, row: { profile_id: string; kind: 'daily' | 'quest'; amount: number; ref: string; note: string }) {
  let { error } = await db.from('points').insert(row);
  if (error && /points_kind_check|check constraint/i.test(error.message)) ({ error } = await db.from('points').insert({ ...row, kind: 'bonus' }));
  if (error && /duplicate|unique/i.test(error.message)) return 'dup';
  return error ? 'err' : 'ok';
}

/** GET /api/daily: today's check-in and quests for the signed-in user. */
export async function GET(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  return json(await state(a.db, a.me.id));
}

/** POST /api/daily { action: 'checkin' } or { action: 'claim', quest } */
export async function POST(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const b = (await req.json().catch(() => ({}))) as { action?: string; quest?: string };
  const s: State = await state(db, me.id);
  if (b.action === 'checkin') {
    if (!s.eligible) return json({ ...s, error: `Make your first $${s.activateUsd} trade on Callit to start checking in.` }, 403);
    if (s.checkedIn) return json(s);
    // Spend the shield on yesterday first (0 points, just marks it used for the week).
    if (s.shield.saves) await award(db, { profile_id: me.id, kind: 'daily', amount: 0, ref: `cs:${me.id}:${s.yday}`, note: 'Streak shield' });
    const r = await award(db, { profile_id: me.id, kind: 'daily', amount: s.day * s.base, ref: `ci:${me.id}:${s.today}`, note: `Daily check-in · day ${s.day}` });
    if (r === 'err') return json({ ...s, error: 'Couldn’t check in. Try again in a minute.' }, 500);
    return json({ ...(await state(db, me.id)), earned: r === 'ok' ? s.day * s.base : 0 });
  }
  if (b.action === 'claim') {
    const q = s.quests.find((x) => x.id === b.quest);
    if (!q) return json({ error: 'invalid' }, 400);
    if (q.claimed) return json(s);
    if (!q.done) return json({ ...s, error: 'Finish the quest first.' }, 409);
    const r = await award(db, { profile_id: me.id, kind: 'quest', amount: q.pts, ref: `qd:${q.id}:${me.id}:${s.today}`, note: `Daily quest · ${q.title}` });
    if (r === 'err') return json({ ...s, error: 'Couldn’t claim it. Try again in a minute.' }, 500);
    return json({ ...(await state(db, me.id)), earned: r === 'ok' ? q.pts : 0 });
  }
  return json({ error: 'invalid' }, 400);
}
