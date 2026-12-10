/**
 * "Grow to Unlock": the 40% $CALL airdrop unlocks in steps as $CALL's 7-day average market cap grows,
 * with a time backstop so the community is never left waiting forever.
 *
 *   ~$625K 7-day average market cap  -> 25% unlocks
 *   ~$1.25M                          -> another 25%
 *   ~$2.5M  (the airdrop is worth $1M) -> the last 50%
 *   Backstop: whatever is still locked BACKSTOP_DAYS after launch unlocks evenly over BACKSTOP_SPREAD days.
 *
 * Measured on a 7-day average (hourly closes, gaps filled forward) so one pump can't trigger a step.
 * A step that's been reached stays reached (saved in airdrop_unlocks). Without that table the page still
 * works; steps then follow the live average until the migration runs.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { candles, liveToken, tokenPools, busiest } from '@/lib/market/sources';
import { CALL_MINT, SUPPLY } from '@/lib/airdrop/config';

export const AIRDROP_PCT = 40;
export const WINDOW_H = 168; // 7 days
export const BACKSTOP_DAYS = Number(process.env.AIRDROP_BACKSTOP_DAYS || 90);
export const BACKSTOP_SPREAD = Number(process.env.AIRDROP_BACKSTOP_SPREAD || 30);

/** "625000:25,1250000:25,2500000:50" → market-cap target and % of the airdrop each step releases. */
export const STEPS: { mc: number; pct: number }[] = (process.env.AIRDROP_UNLOCK_STEPS || '625000:25,1250000:25,2500000:50')
  .split(',').map((s) => s.split(':').map(Number)).filter(([mc, pct]) => mc > 0 && pct > 0).map(([mc, pct]) => ({ mc, pct }))
  .sort((a, b) => a.mc - b.mc);

export type UnlockState = {
  live: boolean; mint: string | null; tge: string | null; avgMc: number | null; avgHours: number; mcNow: number | null;
  steps: { n: number; mc: number; value: number; pct: number; reached: boolean; at: string | null }[];
  milestonePct: number; backstop: { starts: string | null; ends: string | null; pct: number };
  unlockedPct: number; next: { n: number; mc: number; pct: number; progress: number } | null; sticky: boolean; updated: string;
};

const DAY = 864e5;

/** Time-weighted average market cap over the last 7 days (or since launch, if younger). */
export function avgMarketCap(c: number[][], now = Date.now()): { avg: number | null; hours: number; first: number | null } {
  if (!c.length) return { avg: null, hours: 0, first: null };
  const first = c[0][0];
  const end = Math.floor(now / 3.6e6) * 3600, start = Math.max(first, end - (WINDOW_H - 1) * 3600);
  const byHour = new Map(c.map((k) => [Math.floor(k[0] / 3600) * 3600, k[4]]));
  // last close at or before the window start seeds the fill-forward
  let last = 0;
  for (const k of c) { if (k[0] <= start) last = k[4]; else break; }
  let sum = 0, n = 0;
  for (let t = Math.floor(start / 3600) * 3600; t <= end; t += 3600) {
    const v = byHour.get(t); if (v != null && v > 0) last = v;
    if (last > 0) { sum += last; n++; }
  }
  return { avg: n ? (sum / n) * SUPPLY : null, hours: n, first };
}

export function backstopPct(tge: number | null, milestonePct: number, now = Date.now()) {
  if (!tge) return { starts: null, ends: null, pct: 0 };
  const starts = tge + BACKSTOP_DAYS * DAY, ends = starts + BACKSTOP_SPREAD * DAY;
  const f = now <= starts ? 0 : now >= ends ? 1 : (now - starts) / (ends - starts);
  // the backstop releases the part the milestones haven't
  return { starts: new Date(starts).toISOString(), ends: new Date(ends).toISOString(), pct: Math.round((100 - milestonePct) * f * 10) / 10 };
}

const missing = (m?: string) => /airdrop_unlocks/.test(m || '') && /does not exist|schema cache|relation/i.test(m || '');

let cache: { at: number; v: UnlockState } | null = null;

export async function unlockState(db: SupabaseClient | null, now = Date.now()): Promise<UnlockState> {
  if (cache && now - cache.at < 5 * 60_000) return cache.v;
  const mint = CALL_MINT || null;
  let avgMc: number | null = null, hours = 0, first: number | null = null, mcNow: number | null = null;
  if (mint) {
    const [pools, tok] = await Promise.all([tokenPools(mint).catch(() => []), liveToken(mint).catch(() => null)]);
    mcNow = tok?.mc ?? null;
    const pool = busiest(pools)?.address;
    if (pool) {
      const c = await candles(pool, mint, '1h').catch(() => null);
      if (c?.length) ({ avg: avgMc, hours, first } = avgMarketCap(c, now));
    }
  }
  const tgeEnv = process.env.AIRDROP_TGE ? Date.parse(process.env.AIRDROP_TGE) : NaN;
  const tge = Number.isFinite(tgeEnv) ? tgeEnv : first ? first * 1000 : null;

  // reached steps: saved ones stick; new ones are saved the first time the average crosses them
  let saved = new Map<number, string>(), sticky = false;
  if (db) {
    const { data, error } = await db.from('airdrop_unlocks').select('step, reached_at');
    if (!error) { sticky = true; for (const r of data || []) saved.set(Number(r.step), String(r.reached_at)); }
    else if (!missing(error.message)) sticky = false;
  }
  const steps = STEPS.map((s, i) => {
    const n = i + 1, at = saved.get(n) || null;
    const hit = !!at || (avgMc != null && avgMc >= s.mc && hours >= 24); // at least a day of trading before any step
    return { n, mc: s.mc, value: (s.mc * AIRDROP_PCT) / 100, pct: s.pct, reached: hit, at };
  });
  if (db && sticky) {
    const fresh = steps.filter((s) => s.reached && !s.at);
    if (fresh.length) {
      const at = new Date(now).toISOString();
      const { error } = await db.from('airdrop_unlocks').upsert(fresh.map((s) => ({ step: s.n, mc_target: s.mc, avg_mc: avgMc, reached_at: at })), { onConflict: 'step', ignoreDuplicates: true });
      if (!error) fresh.forEach((s) => { s.at = at; });
    }
  }
  const milestonePct = steps.filter((s) => s.reached).reduce((a, s) => a + s.pct, 0);
  const backstop = backstopPct(tge, milestonePct, now);
  const nx = steps.find((s) => !s.reached) || null;
  const v: UnlockState = {
    live: avgMc != null, mint, tge: tge ? new Date(tge).toISOString() : null, avgMc, avgHours: hours, mcNow,
    steps, milestonePct, backstop, unlockedPct: Math.min(100, milestonePct + backstop.pct),
    next: nx ? { n: nx.n, mc: nx.mc, pct: nx.pct, progress: avgMc ? Math.min(1, avgMc / nx.mc) : 0 } : null,
    sticky, updated: new Date(now).toISOString(),
  };
  cache = { at: now, v };
  return v;
}
