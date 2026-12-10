import { NextResponse, after } from 'next/server';
import { isMint, livePool, recentTrades, tokenPools, type Trade } from '@/lib/market/sources';
import { isIndexed, poolSwaps, syncPool } from '@/lib/market/swaps';

export const runtime = 'nodejs';
export const maxDuration = 30;

/** GET /api/market/trades?pool=<pool>&mint=<mint>: the latest buys and sells, newest first.
 *  Callit's own swap indexer (Helius) merged with GeckoTerminal, so a swap one of them misses still shows. */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const pool = u.searchParams.get('pool') || '';
  const mint = u.searchParams.get('mint') || '';
  if (!isMint(pool) || !isMint(mint)) return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  const live = await livePool(pool, mint);
  // Only index a pool the token's own pool list confirms: never an arbitrary address from the URL.
  const known = (await tokenPools(mint)).some((x) => x.address === live);
  // Indexed pools answer from storage now and sync in the background; a new pool syncs inline once.
  const indexed = known && (await isIndexed(live));
  // Both sources at once, merged by transaction. Our own index has exact prices but can miss swaps it can't
  // decode on some pools; GeckoTerminal fills those in. Whichever is down, the other still answers.
  const [sw, gt] = await Promise.all([
    known ? poolSwaps(live, mint, Date.now() - 864e5, 100, !indexed) : Promise.resolve(null),
    recentTrades(pool, mint).catch(() => null),
  ]);
  if (indexed) after(() => syncPool(live, mint).then(() => undefined));
  const byTx = new Map<string, Trade>();
  for (const x of gt || []) byTx.set(x.tx, x);
  for (const s of sw || []) byTx.set(s.sig, { tx: s.sig, t: s.t, side: s.side, usd: s.usd, px: s.px, who: s.who });
  if (!byTx.size && !sw && !gt) return NextResponse.json({ error: 'upstream_unavailable', trades: [] }, { status: 502, headers: { 'cache-control': 'no-store' } });
  const trades = [...byTx.values()].sort((x, y) => y.t - x.t).slice(0, 100);
  const src = sw?.length && gt?.length ? 'callit+gt' : sw?.length ? 'callit' : 'gt';
  return NextResponse.json({ trades, at: Date.now(), src }, { headers: { 'cache-control': 'public, s-maxage=2, stale-while-revalidate=4' } });
}
