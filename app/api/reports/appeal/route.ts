import { NextResponse } from 'next/server';
import { requireMe, json, str } from '@/lib/db/me';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Days after the block during which one appeal is allowed. */
const APPEAL_DAYS = 14;

/** POST /api/reports/appeal { body }: a blocked user appeals once, with evidence. */
export async function POST(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const b = (await req.json().catch(() => ({}))) as { body?: unknown };
  const body = str(b.body, 2000);
  if (body.length < 20) return json({ error: 'Explain your side and add evidence (at least 20 characters)' }, 400);

  const { data: p, error } = await db.from('profiles').select('banned_at, appealed_at').eq('id', me.id).maybeSingle();
  if (error) return json({ error: 'db_read', detail: error.message }, 500);
  if (!p?.banned_at) return json({ error: 'Your account isn’t blocked' }, 400);
  if (p.appealed_at) return json({ error: 'You’ve already appealed. We’ll review it.' }, 409);
  if (Date.now() - Date.parse(p.banned_at) > APPEAL_DAYS * 864e5) return json({ error: `Appeals close ${APPEAL_DAYS} days after a block` }, 410);

  const up = await db.from('profiles').update({ appealed_at: new Date().toISOString(), appeal_body: body }).eq('id', me.id);
  if (up.error) return json({ error: 'db_write', detail: up.error.message }, 500);
  return json({ ok: true });
}
