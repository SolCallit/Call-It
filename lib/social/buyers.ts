import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

/** A buy smaller than this through a call doesn't count, so dust can't buy a badge or a voice. */
export const BUYER_MIN_USD = 2;

/** The caller's "Buyers only" switch. Off until NEXT_PUBLIC_BUYERS_ONLY=1, so it can go live after launch. */
export const BUYERS_GATE = process.env.NEXT_PUBLIC_BUYERS_ONLY === '1';

const UUID = /^[0-9a-f-]{36}$/i;

/** Profiles that bought at least BUYER_MIN_USD through this call (verified buys only). */
export async function buyersOf(db: SupabaseClient, ref: string): Promise<Set<string>> {
  if (!UUID.test(ref)) return new Set();
  const { data, error } = await db.from('transactions').select('profile_id')
    .eq('call_ref', ref).eq('kind', 'buy').eq('verified', true).gte('usd_value', BUYER_MIN_USD).limit(5000);
  if (error) return new Set();
  return new Set((data || []).map((r: { profile_id: string }) => r.profile_id).filter(Boolean));
}

/** Who made the call, and whether they've locked comments to buyers. Survives migration 0033 not being run. */
export async function callInfo(db: SupabaseClient, ref: string): Promise<{ owner: string | null; buyersOnly: boolean }> {
  if (!UUID.test(ref)) return { owner: null, buyersOnly: false };
  let { data, error } = await db.from('posts').select('profile_id, buyers_only').eq('id', ref).maybeSingle();
  if (error && /buyers_only/.test(error.message)) {
    ({ data, error } = await db.from('posts').select('profile_id').eq('id', ref).maybeSingle());
  }
  if (error || !data) return { owner: null, buyersOnly: false };
  const d = data as { profile_id: string; buyers_only?: boolean };
  return { owner: d.profile_id, buyersOnly: BUYERS_GATE && !!d.buyers_only };
}
