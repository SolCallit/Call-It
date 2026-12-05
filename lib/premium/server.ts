import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { seasonStart, TOP_CALLERS } from '@/lib/fees/model';

/** Active Premium tier per profile. Empty before the Premium migration runs. */
export async function premiumTiers(db: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data, error } = await db.from('profiles').select('id, premium_tier, premium_until').in('id', ids);
  if (error) return out;
  const now = Date.now();
  for (const r of (data || []) as { id: string; premium_tier: string | null; premium_until: string | null }[]) {
    if (r.premium_tier && r.premium_until && Date.parse(r.premium_until) > now) out.set(r.id, r.premium_tier);
  }
  return out;
}

/** The season's top callers by call points (TOP_CALLERS of them). */
export async function seasonTopCallers(db: SupabaseClient): Promise<Set<string>> {
  const { data } = await db.from('points').select('profile_id, amount').eq('kind', 'call').gte('created_at', seasonStart().toISOString()).limit(50000);
  const sum = new Map<string, number>();
  for (const r of (data || []) as { profile_id: string; amount: number }[]) sum.set(r.profile_id, (sum.get(r.profile_id) || 0) + Number(r.amount));
  return new Set([...sum.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, TOP_CALLERS()).map(([k]) => k));
}


/** The signed-in caller's active Premium tier, or null. Never throws (fees fall back to the normal price). */
export async function premiumOfReq(req: Request): Promise<'premium' | 'ultramax' | null> {
  try {
    const { maybeMe, dbOrNull } = await import('@/lib/db/me');
    const me = await maybeMe(req);
    const db = dbOrNull();
    if (!me || !db) return null;
    const t = (await premiumTiers(db, [me.id])).get(me.id);
    return t === 'premium' || t === 'ultramax' ? t : null;
  } catch {
    return null;
  }
}

/** Active tier of one profile ('free' when none). */
export async function tierOf(db: SupabaseClient, id: string): Promise<'free' | 'premium' | 'ultramax'> {
  const t = (await premiumTiers(db, [id])).get(id);
  return t === 'premium' || t === 'ultramax' ? t : 'free';
}
