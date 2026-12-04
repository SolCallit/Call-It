import { NextResponse } from 'next/server';
import { requireMe, json, isHandle, str } from '@/lib/db/me';
import { FARM_REASONS, REPORTS_PER_DAY, type FarmReason } from '@/lib/moderation/farming';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/reports/farming { handle, reason, post_id?, detail? }
 * A user reports another account for farming. Reports are private: the reported user is never told who reported them.
 */
export async function POST(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const b = (await req.json().catch(() => ({}))) as { handle?: unknown; reason?: unknown; post_id?: unknown; detail?: unknown };
  if (!isHandle(b.handle)) return json({ error: 'invalid_handle' }, 400);
  if (!FARM_REASONS.includes(b.reason as FarmReason)) return json({ error: 'invalid_reason' }, 400);
  const detail = str(b.detail, 1000) || null;
  if (b.reason === 'other' && (!detail || detail.length < 10)) return json({ error: 'Tell us what happened (at least 10 characters)' }, 400);

  const { data: target } = await db.from('profiles').select('id').eq('handle', b.handle).maybeSingle();
  if (!target) return json({ error: 'not_found' }, 404);
  if (target.id === me.id) return json({ error: 'You can’t report yourself' }, 400);

  const since = new Date(Date.now() - 864e5).toISOString();
  const recent = await db.from('farm_reports').select('id', { count: 'exact', head: true }).eq('reporter_id', me.id).gte('created_at', since);
  if (recent.error && /farm_reports/.test(recent.error.message)) return json({ error: 'Reporting isn’t switched on yet' }, 503);
  if ((recent.count || 0) >= REPORTS_PER_DAY) return json({ error: 'Report limit reached for today' }, 429);

  // The call it's about must be the reported user's own post.
  let postId: string | null = null;
  if (typeof b.post_id === 'string' && UUID.test(b.post_id)) {
    const { data: p } = await db.from('posts').select('id').eq('id', b.post_id).eq('profile_id', target.id).maybeSingle();
    postId = p?.id || null;
  }

  const ins = await db.from('farm_reports').insert({ reporter_id: me.id, target_id: target.id, reason: b.reason, post_id: postId, detail });
  if (ins.error?.code === '23505') return json({ error: 'You’ve already reported this account. We’re reviewing it.' }, 409);
  if (ins.error) return json({ error: 'db_write', detail: ins.error.message }, 500);
  return json({ ok: true });
}
