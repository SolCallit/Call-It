import { NextResponse, after } from 'next/server';
import { candles, isMint, livePool, tokenPools, TIMEFRAMES, type Tf } from '@/lib/market/sources';
import { isIndexed, poolSwaps, syncPool, toCandles } from '@/lib/market/swaps';

export const runtime = 'nodejs';
export const maxDuration = 30;

const SEC = { minute: 60, hour: 3600, day: 86400 } as const;

/** GET /api/market/chart?pool=<pair>&mint=<mint>&tf=1m|5m|15m|1h|4h|1d
 *  Recent candles come from Callit's own swap indexer (Helius); GeckoTerminal fills older history. */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const pool = u.searchParams.get('pool') || '';
  const mint = u.searchParams.get('mint') || '';
  const tf = (u.searchParams.get('tf') || '15m') as Tf;
  if (!isMint(pool) || !isMint(mint) || !(tf in TIMEFRAMES)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  // lite=1 (mini charts on call cards): use our own candles only for pools we already index, never start
  // indexing one (that costs Helius credits). n = how many candles the caller needs (default 120).
  const lite = u.searchParams.get('lite') === '1';
  const need = Math.min(1000, Math.max(10, Number(u.searchParams.get('n')) || 120));
  const b = Number(u.searchParams.get('before') || 0);
  const before = Number.isFinite(b) && b > 1e9 ? Math.floor(b) : undefined;
  const [unit, agg, ttl] = TIMEFRAMES[tf];
  const bucket = SEC[unit] * agg;

  let own: number[][] = [];
  if (!before) {
    const live = await livePool(pool, mint);
    // Only index a pool the token's own pool list confirms: never an arbitrary address from the URL.
    const known = (await tokenPools(mint)).some((x) => x.address === live);
    const since = Date.now() - Math.min(3 * 864e5, bucket * 1000 * 600);
    // Already indexed: answer from stored swaps now and catch up in the background, so opening a chart never
    // waits on Helius. A new pool is indexed inline once (full charts only), then it's fast from then on.
    const indexed = known && (await isIndexed(live));
    const sw = indexed ? await poolSwaps(live, mint, since, 5000, false) : known && !lite ? await poolSwaps(live, mint, since) : null;
    if (indexed) after(() => syncPool(live, mint).then(() => undefined));
    if (sw?.length) own = toCandles(sw, bucket);
  }
  // Our own data covers what's on screen: no third-party call at all. Otherwise GeckoTerminal adds older history.
  const gt = !before && own.length >= need ? null : await candles(pool, mint, tf, before);
  if (!gt && !own.length) return NextResponse.json({ error: 'upstream_unavailable', candles: [] }, { status: 502, headers: { 'cache-control': 'no-store' } });
  // Our own candles win from the first bucket we indexed; older history from GeckoTerminal.
  const from = own.length ? own[0][0] : Infinity;
  const list = [...(gt || []).filter((c) => c[0] < from), ...own];
  return NextResponse.json({ tf, candles: list, src: own.length ? 'callit' : 'gt' }, { headers: { 'cache-control': `public, s-maxage=${own.length ? Math.min(ttl, 3) : ttl}, stale-while-revalidate=${ttl * 2}` } });
}
