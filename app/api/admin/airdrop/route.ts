import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/db/admin';
import { json } from '@/lib/db/me';
import { CALL_MINT, type Pool } from '@/lib/airdrop/config';
import { claimUrl } from '@/lib/airdrop/claim';
import { boostByWallet, boosted, BOOST } from '@/lib/airdrop/boost';

export const dynamic = 'force-dynamic';

const POOLS: Pool[] = ['community', 'callit', 'giveaway'];
/** $CALL decimals (DBC launches use 6). Streamflow's SDK CSV wants raw amounts: tokens × 10^decimals. */
const DECIMALS = () => { const n = Number(process.env.CALL_DECIMALS); return Number.isInteger(n) && n >= 0 && n <= 9 ? n : 6; };
type Row = { wallet: string; pool: Pool; tokens: number };

/**
 * GET /api/admin/airdrop                         totals per pool and which pools have a claim link
 * GET /api/admin/airdrop?csv=<pool|all>&format=app|sdk
 *   app: "pubkey,amount" in whole tokens (Streamflow web app upload)
 *   sdk: "pubkey,amount_unlocked,amount_locked,category" in raw units, all unlocked at once
 * One line per wallet: a wallet in several communities gets one line with the total.
 */
export async function GET(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db } = a;
  const sp = new URL(req.url).searchParams;
  const { data, error } = await db.from('airdrop_allocations').select('wallet, pool, tokens').limit(50000);
  if (error) return json({ error: /does not exist|42P01/.test(error.message) ? 'Run migration 0027 (airdrop) first.' : 'db_read', detail: error.message }, 500);
  // Premium boost baked into every total and CSV; base is kept for the "extra to fund" line.
  const bw = await boostByWallet(db).catch(() => new Map<string, number>());
  const rows = ((data || []) as Row[]).map((r) => ({ ...r, base: Number(r.tokens), tokens: boosted(Number(r.tokens), bw.get(r.wallet)) }));

  const want = sp.get('csv');
  if (!want) {
    const pools = POOLS.map((p) => {
      const r = rows.filter((x) => x.pool === p);
      return { pool: p, wallets: new Set(r.map((x) => x.wallet)).size, tokens: r.reduce((s, x) => s + Number(x.tokens), 0), boostExtra: r.reduce((s, x) => s + x.tokens - x.base, 0), claimUrl: claimUrl(p) };
    });
    return json({ mint: CALL_MINT || null, decimals: DECIMALS(), pools, total: pools.reduce((s, p) => s + p.tokens, 0), boost: { ...BOOST(), wallets: bw.size, extra: pools.reduce((s, p) => s + p.boostExtra, 0) } });
  }

  const pick = want === 'all' ? rows : rows.filter((x) => x.pool === want);
  if (want !== 'all' && !POOLS.includes(want as Pool)) return json({ error: 'Unknown pool' }, 400);
  const by = new Map<string, number>();
  for (const r of pick) by.set(r.wallet, (by.get(r.wallet) || 0) + Number(r.tokens));
  const sdk = sp.get('format') === 'sdk', mult = 10n ** BigInt(DECIMALS());
  const lines = [...by.entries()].sort((x, y) => y[1] - x[1]).map(([w, t]) => {
    if (!sdk) return `${w},${t}`;
    // Whole tokens only in the allocation table, so this is exact.
    const raw = BigInt(Math.round(t)) * mult;
    return `${w},${raw},0,Staker`;
  });
  const csv = (sdk ? 'pubkey,amount_unlocked,amount_locked,category\n' : '') + lines.join('\n') + '\n';
  return json({ csv, filename: `call-airdrop-${want}-${sdk ? 'sdk' : 'app'}.csv`, wallets: by.size, tokens: [...by.values()].reduce((s, x) => s + x, 0) });
}
