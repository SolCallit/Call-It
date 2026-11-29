import { NextResponse } from 'next/server';
import { requireMe, json } from '@/lib/db/me';
import { REFERRAL, REFERRAL_PCT, referralOn } from '@/lib/fees/model';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/referrals — your invite link and how your invites are doing.
 * An invite becomes ACTIVE once that person makes a verified trade worth REFERRAL.activateUsd+.
 */
export async function GET(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const base = { on: referralOn(), code: me.handle, pct: REFERRAL_PCT, activePts: REFERRAL.activePts, activateUsd: REFERRAL.activateUsd(), dayBonus: REFERRAL.dayBonus };
  const { data: inv, error } = await db.from('profiles').select('id').eq('referred_by', me.id).limit(20000);
  if (error) return json({ ...base, ready: false, invited: 0, active: 0, today: 0, earned: 0, points: 0 }); // migration 0029 not run yet
  const ids = ((inv || []) as { id: string }[]).map((r) => r.id);
  const [{ data: pts }, { data: er }] = await Promise.all([
    db.from('points').select('amount, ref, created_at').eq('profile_id', me.id).eq('kind', 'referral').limit(20000),
    db.from('earnings').select('usd').eq('profile_id', me.id).eq('kind', 'referral').limit(20000),
  ]);
  const P = (pts || []) as { amount: number; ref: string; created_at: string }[];
  const today = new Date().toISOString().slice(0, 10);
  const active = P.filter((p) => p.ref.startsWith('ri:')).length;
  const todayActive = P.filter((p) => p.ref.startsWith('ri:') && p.created_at.slice(0, 10) === today).length;
  const next = REFERRAL.dayBonus.find((t) => todayActive < t.n) || null;
  return json({
    ...base, ready: true, invited: ids.length, active, today: todayActive, next,
    points: Math.floor(P.reduce((s, p) => s + Number(p.amount), 0)),
    earned: +((er || []) as { usd: number }[]).reduce((s, r) => s + Number(r.usd), 0).toFixed(4),
  });
}
