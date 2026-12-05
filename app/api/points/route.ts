import { NextResponse } from 'next/server';
import { dbOrNull, maybeMe, json } from '@/lib/db/me';
import { premiumTiers, seasonTopCallers } from '@/lib/premium/server';
import { POINTS, cashbackMinPoints, feedbackPoints, CASHBACK_TIERS, CASHBACK_CALL_CAP, cashbackPct, REFERRAL, CREATOR, creatorOn, seasonStart } from '@/lib/fees/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); };

/**
 * GET /api/points?period=month|all
 * The Points board (top users by verified points), plus your own points and rank when signed in.
 * Monthly rewards pay the top of the month board; they switch on with MONTHLY_REWARDS_ON=1.
 */
export async function GET(req: Request) {
  const db = dbOrNull();
  if (!db) return json({ ready: false, board: [] });
  const sp = new URL(req.url).searchParams;
  const period = sp.get('period') === 'all' ? 'all' : 'month';
  const creator = sp.get('board') === 'creator';
  // Creator board ranks the season's creator points; the main board leaves creator points out.
  const since = creator ? seasonStart() : period === 'all' ? new Date(0) : monthStart();
  const [{ data, error }, me] = await Promise.all([
    db.rpc(creator ? 'creator_board' : 'points_board', { p_since: since.toISOString(), p_limit: 100 }),
    maybeMe(req),
  ]);
  if (error) return json({ ready: false, board: [], reason: creator ? 'Creator rewards are coming soon.' : 'Run migration 0015 in Supabase.' });
  const board = ((data || []) as { handle: string; display_name: string | null; avatar_url: string | null; pts: number }[])
    .map((r, i) => ({ rank: i + 1, handle: r.handle, name: r.display_name, avatar: r.avatar_url, pts: Math.floor(Number(r.pts)) }));

  let mine: { pts: number; total: number; rank: number | null; season: number; tier: number; next: { pts: number; pct: number } | null; creator: number } | null = null;
  if (me) {
    const [{ data: tot }, { data: rows }] = await Promise.all([
      db.rpc('points_of', { p: me.id }),
      db.from('points').select('amount, kind, created_at').eq('profile_id', me.id).gte('created_at', new Date(Math.min(since.getTime(), seasonStart().getTime())).toISOString()).limit(50000),
    ]);
    const R = (rows || []) as { amount: number; kind: string; created_at: string }[];
    const add = (f: (r: { amount: number; kind: string; created_at: string }) => boolean) => Math.floor(R.filter(f).reduce((a, r) => a + Number(r.amount), 0));
    const t0 = since.getTime(), s0 = seasonStart().getTime();
    const pts = add((r) => Date.parse(r.created_at) >= t0 && (creator ? r.kind === 'creator' : r.kind !== 'creator'));
    const season = add((r) => Date.parse(r.created_at) >= s0 && r.kind !== 'creator');
    const [prem, top] = await Promise.all([premiumTiers(db, [me.id]), seasonTopCallers(db)]);
    const pt = prem.get(me.id), elig = { premium: pt === 'premium', ultramax: pt === 'ultramax', topCaller: top.has(me.id) };
    const tier = cashbackPct(season, false, elig);
    const next = [...CASHBACK_TIERS].reverse().find((x) => season < x.pts) || null;
    const at = board.findIndex((b) => b.handle === me.handle);
    mine = { pts, total: Math.floor(Number(tot) || 0), rank: at >= 0 ? at + 1 : null, season, tier, next, creator: add((r) => Date.parse(r.created_at) >= s0 && r.kind === 'creator') };
  }
  const end = new Date(Date.UTC(monthStart().getUTCFullYear(), monthStart().getUTCMonth() + 1, 1));
  return NextResponse.json({
    ready: true, period, board, me: mine,
    rules: { ...POINTS, cashbackPoints: cashbackMinPoints(), feedback: feedbackPoints(), referral: { activePts: REFERRAL.activePts, dayBonus: REFERRAL.dayBonus },
      tiers: CASHBACK_TIERS, callCap: CASHBACK_CALL_CAP, creator: creatorOn() ? CREATOR : null },
    board_kind: creator ? 'creator' : 'points', seasonStart: seasonStart().getTime() > 0 ? seasonStart().toISOString() : null,
    monthly: { on: process.env.MONTHLY_REWARDS_ON === '1', top: Number(process.env.MONTHLY_REWARDS_TOP) || 50, endsAt: end.toISOString() },
  }, { headers: { 'cache-control': me ? 'no-store' : 'public, s-maxage=30, stale-while-revalidate=120' } });
}
