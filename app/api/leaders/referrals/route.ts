import { NextResponse } from 'next/server';
import { dbOrNull } from '@/lib/db/me';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/leaders/referrals?window=7d|30d|All time — the public Referrals board.
 * Ranked by ACTIVE invites (the invitee made a verified trade, so empty sign-ups can't farm it), then
 * referral points, then total invites. Referral SOL is never shown here: each user sees their own on /api/referrals.
 */
export async function GET(req: Request) {
  const db = dbOrNull();
  if (!db) return NextResponse.json({ referrers: [] });
  const w = new URL(req.url).searchParams.get('window') || '30d';
  const days = w === '7d' ? 7 : w === '30d' ? 30 : 0;
  const since = days ? new Date(Date.now() - days * 864e5).toISOString() : new Date(0).toISOString();

  // Who invited whom (migration 0029). Empty board until it has run.
  const { data: inv, error } = await db.from('profiles').select('id, referred_by, created_at').not('referred_by', 'is', null).limit(20000);
  if (error) return NextResponse.json({ referrers: [], ready: false });
  const invited = new Map<string, number>();
  for (const r of (inv || []) as { id: string; referred_by: string; created_at: string }[]) {
    if (r.referred_by === r.id || r.created_at < since) continue;
    invited.set(r.referred_by, (invited.get(r.referred_by) || 0) + 1);
  }
  // Active invites + referral points come from the points ledger ("ri:" = an invite went active).
  const { data: pts } = await db.from('points').select('profile_id, amount, ref').eq('kind', 'referral').gte('created_at', since).limit(50000);
  const active = new Map<string, number>(), rp = new Map<string, number>();
  for (const r of (pts || []) as { profile_id: string; amount: number; ref: string }[]) {
    rp.set(r.profile_id, (rp.get(r.profile_id) || 0) + Number(r.amount || 0));
    if (r.ref?.startsWith('ri:')) active.set(r.profile_id, (active.get(r.profile_id) || 0) + 1);
  }
  const ids = [...new Set([...invited.keys(), ...active.keys()])];
  if (!ids.length) return NextResponse.json({ referrers: [] }, { headers: { 'cache-control': 'public, s-maxage=30' } });
  const { data: profs } = await db.from('profiles').select('id, handle, display_name, avatar_url').in('id', ids);
  const referrers = ((profs || []) as { id: string; handle: string; display_name: string | null; avatar_url: string | null }[])
    .map((p) => ({ handle: p.handle, display_name: p.display_name, avatar_url: p.avatar_url, invited: invited.get(p.id) || 0, active: active.get(p.id) || 0, pts: Math.floor(rp.get(p.id) || 0) }))
    .sort((a, b) => b.active - a.active || b.pts - a.pts || b.invited - a.invited || a.handle.localeCompare(b.handle));
  return NextResponse.json({ referrers }, { headers: { 'cache-control': 'public, s-maxage=30, stale-while-revalidate=120' } });
}
