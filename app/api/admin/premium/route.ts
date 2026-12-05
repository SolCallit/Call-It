import { NextResponse } from 'next/server';
import { json, isHandle, str } from '@/lib/db/me';
import { requireAdmin } from '@/lib/db/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/admin/premium { handle, tier: 'premium'|'ultramax'|'none', days?, note? }: grant, extend or remove Premium. */
export async function POST(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db } = a;
  const b = (await req.json().catch(() => ({}))) as { handle?: unknown; tier?: unknown; days?: unknown; note?: unknown };
  if (!isHandle(b.handle)) return json({ error: 'invalid_handle' }, 400);
  const { data: p } = await db.from('profiles').select('id, premium_tier, premium_until').eq('handle', b.handle).maybeSingle();
  if (!p) return json({ error: 'not_found' }, 404);
  if (b.tier === 'none') {
    const up = await db.from('profiles').update({ premium_tier: null, premium_until: null }).eq('id', p.id);
    return up.error ? json({ error: up.error.message }, 500) : json({ ok: true });
  }
  if (b.tier !== 'premium' && b.tier !== 'ultramax') return json({ error: 'invalid_tier' }, 400);
  const days = Math.max(1, Math.min(3650, Math.round(Number(b.days) || 30)));
  const live = p.premium_until && Date.parse(p.premium_until) > Date.now() && p.premium_tier === b.tier;
  const until = new Date((live ? Date.parse(p.premium_until) : Date.now()) + days * 864e5).toISOString();
  const ins = await db.from('premium_payments').insert({ profile_id: p.id, tier: b.tier, plan: 'grant', source: 'grant', days, note: str(b.note, 300) || null });
  if (ins.error) return json({ error: ins.error.message }, 500);
  const up = await db.from('profiles').update({ premium_tier: b.tier, premium_until: until }).eq('id', p.id);
  return up.error ? json({ error: up.error.message }, 500) : json({ ok: true, until });
}
