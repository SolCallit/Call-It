import { split, JUP_CUT, type Mode } from '@/lib/fees/model';

type Db = { from: (t: string) => any };
type Tx = { kind: string; profile_id: string; usd_value: number | null; fee_usd: number | null; call_ref: string | null };

/**
 * Lifetime buyback share earned (USD): Callit's net fee on every recorded trade (after Jupiter's cut),
 * split with the same rules as the admin radar. Pages through all trades, not just 90 days.
 */
export async function buybackEarnedUsd(db: Db): Promise<number> {
  const txs: Tx[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('transactions').select('kind, profile_id, usd_value, fee_usd, call_ref')
      .in('kind', ['buy', 'sell', 'swap']).order('created_at', { ascending: true }).range(from, from + 999);
    if (error) throw new Error(error.message);
    txs.push(...((data || []) as Tx[]));
    if (!data || data.length < 1000) break;
  }
  const refs = [...new Set(txs.map((t) => t.call_ref).filter((r): r is string => !!r && /^[0-9a-f-]{36}$/i.test(r)))];
  const calls = new Map<string, { owner: string; bought: boolean }>();
  for (let i = 0; i < refs.length; i += 500) {
    const { data: ps } = await db.from('posts').select('id, profile_id, buy_sig').in('id', refs.slice(i, i + 500));
    (ps || []).forEach((p: { id: string; profile_id: string; buy_sig: string | null }) => calls.set(p.id, { owner: p.profile_id, bought: !!p.buy_sig }));
  }
  let usd = 0;
  for (const t of txs) {
    const c = t.call_ref ? calls.get(t.call_ref) : null;
    const viaCall = t.kind === 'buy' && !!c && c.bought && c.owner !== t.profile_id;
    const m: Mode = viaCall ? 'call' : t.kind === 'sell' ? 'sell' : 'buy';
    usd += split((Number(t.fee_usd) || 0) * (1 - JUP_CUT), m).buyback;
  }
  return usd;
}
