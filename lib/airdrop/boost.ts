import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Quiet Premium boost on the $CALL airdrop. Not announced anywhere in the app.
 * Anyone who has ever paid for Premium (SOL/USDC or staking, not admin grants) gets their
 * allocation multiplied, on every pool. Ultramax beats Premium. Set a multiplier to 1 to switch it off.
 * The extra tokens sit on top of the pool, so the team funds them (the admin totals show how many).
 */
const mult = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n >= 1 && n <= 10 ? n : d; };
export const BOOST = () => ({ premium: mult(process.env.AIRDROP_BOOST_PREMIUM, 1.5), ultramax: mult(process.env.AIRDROP_BOOST_ULTRAMAX, 2) });

/** wallet → multiplier for paying subscribers. Empty map (no boost) if Premium isn't set up yet. */
export async function boostByWallet(db: SupabaseClient, wallets?: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const b = BOOST();
  if (b.premium === 1 && b.ultramax === 1) return out;
  const { data: pay, error } = await db.from('premium_payments').select('profile_id, tier').in('source', ['pay', 'stake']).limit(50000);
  if (error || !pay?.length) return out;
  const tier = new Map<string, number>();
  for (const r of pay as { profile_id: string; tier: string }[]) tier.set(r.profile_id, Math.max(tier.get(r.profile_id) || 1, r.tier === 'ultramax' ? b.ultramax : b.premium));
  let q = db.from('profiles').select('id, wallet_address').in('id', [...tier.keys()]);
  if (wallets) q = q.in('wallet_address', wallets);
  const { data: ps } = await q;
  for (const p of (ps || []) as { id: string; wallet_address: string | null }[]) if (p.wallet_address) out.set(p.wallet_address, tier.get(p.id) || 1);
  return out;
}

export const boosted = (tokens: number, m: number | undefined) => (m && m > 1 ? Math.round(tokens * m) : tokens);
