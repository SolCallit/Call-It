import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { OPENS, type Pool } from './config';
import { boostByWallet, boosted } from './boost';

export type Alloc = { pool: Pool; community: string; tier: number; rank: number | null; tokens: number; opensAt: string; open: boolean };

/** Allocations for a set of wallets. Returns null when the table isn't there yet (migration pending). */
export async function allocationsFor(db: SupabaseClient, wallets: string[]): Promise<Alloc[] | null> {
  if (!wallets.length) return [];
  const { data, error } = await db.from('airdrop_allocations').select('wallet, pool, community, tier, rank, tokens').in('wallet', wallets);
  if (error) { if (error.code === '42P01') return null; throw error; }
  const bw = data?.length ? await boostByWallet(db, wallets).catch(() => new Map<string, number>()) : new Map<string, number>();
  const now = Date.now();
  return (data || []).map((r) => {
    const pool = r.pool as Pool, tokens = boosted(Number(r.tokens), bw.get(r.wallet as string));
    return { pool, community: r.community || '', tier: r.tier, rank: r.rank ?? null, tokens, opensAt: OPENS[pool], open: Date.parse(OPENS[pool]) <= now };
  }).sort((a, b) => b.tokens - a.tokens);
}
