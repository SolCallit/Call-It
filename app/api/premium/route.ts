import { NextResponse } from 'next/server';
import { requireMe, maybeMe, dbOrNull, json } from '@/lib/db/me';
import { getPrivyUser } from '@/lib/auth/privy-server';
import { rpc, isAddress } from '@/lib/solana/rpc';
import { solPrice } from '@/lib/payouts/payout';
import { TIER_INFO, PLAN_INFO, STAKE_OPTIONS, BENEFITS, priceUsd, type Tier, type Plan } from '@/lib/premium/plans';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const SLIP = 0.97; // SOL price can move between quote and payment
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const treasury = () => { const t = (process.env.TREASURY_WALLET || '').trim(); return isAddress(t) ? t : null; };
const monthly = () => {
  const n = (v: string | undefined) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : undefined; };
  return { premium: n(process.env.PREMIUM_USD) ?? TIER_INFO.premium.monthly, ultramax: n(process.env.ULTRAMAX_USD) ?? TIER_INFO.ultramax.monthly };
};
const isTier = (t: unknown): t is Tier => t === 'premium' || t === 'ultramax';
const isPlan = (p: unknown): p is Plan => p === 'monthly' || p === 'yearly';

/** GET /api/premium: prices, staking options, benefits, where to pay, and the caller's current plan. */
export async function GET(req: Request) {
  const m = monthly();
  const plans = (['premium', 'ultramax'] as Tier[]).map((tier) => ({
    tier, name: TIER_INFO[tier].name, short: TIER_INFO[tier].short,
    prices: (Object.keys(PLAN_INFO) as Plan[]).map((plan) => ({ plan, ...PLAN_INFO[plan], usd: priceUsd(tier, plan, m) })),
  }));
  let mine: { tier: Tier | null; until: string | null } | null = null;
  const me = await maybeMe(req);
  const db = dbOrNull();
  if (me && db) {
    const { data } = await db.from('profiles').select('premium_tier, premium_until').eq('id', me.id).maybeSingle();
    const live = data?.premium_tier && data?.premium_until && Date.parse(data.premium_until) > Date.now();
    mine = { tier: live ? (data!.premium_tier as Tier) : null, until: live ? data!.premium_until : null };
  }
  return NextResponse.json({
    open: !!treasury(), treasury: treasury(), solPrice: await solPrice().catch(() => null),
    plans, stake: STAKE_OPTIONS, benefits: BENEFITS, me: mine,
  }, { headers: { 'cache-control': 'no-store' } });
}

type Parsed = {
  blockTime: number | null;
  meta: { err: unknown; preBalances: number[]; postBalances: number[];
    preTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[];
    postTokenBalances?: { owner?: string; mint: string; uiTokenAmount: { amount: string } }[] } | null;
  transaction: { message: { accountKeys: { pubkey: string; signer: boolean }[] } };
};

/**
 * POST /api/premium { tier, plan, asset, signature }
 * The client has already sent SOL/USDC from the user's wallet to the treasury. We check the transaction
 * on-chain (signed by one of the user's wallets, paid the treasury enough, recent, never used before),
 * then switch Premium on.
 */
export async function POST(req: Request) {
  const a = await requireMe(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const b = (await req.json().catch(() => ({}))) as { tier?: unknown; plan?: unknown; asset?: unknown; signature?: unknown };
  if (!isTier(b.tier) || !isPlan(b.plan) || (b.asset !== 'SOL' && b.asset !== 'USDC')) return json({ error: 'invalid_plan' }, 400);
  if (typeof b.signature !== 'string' || !SIG.test(b.signature)) return json({ error: 'invalid_signature' }, 400);
  const t = treasury();
  if (!t) return json({ error: 'Premium payments aren’t open yet' }, 503);
  const tier = b.tier, plan = b.plan, asset = b.asset, sig = b.signature;
  const usd = priceUsd(tier, plan, monthly());

  const used = await db.from('premium_payments').select('id').eq('signature', sig).maybeSingle();
  if (used.error) return json({ error: 'Premium isn’t switched on yet' }, 503);
  if (used.data) return json({ error: 'This payment was already used' }, 409);

  // The transaction was just sent: give it a moment to be readable.
  let tx: Parsed | null = null;
  for (let i = 0; i < 8 && !tx; i++) {
    tx = await rpc<Parsed | null>('getTransaction', [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]).catch(() => null);
    if (!tx) await sleep(2000);
  }
  if (!tx || !tx.meta) return json({ error: 'We couldn’t find that payment yet. Try again in a minute.', retry: true }, 404);
  if (tx.meta.err) return json({ error: 'That payment failed on-chain. Nothing was charged.' }, 422);
  if (!tx.blockTime || Date.now() / 1000 - tx.blockTime > 60 * 60) return json({ error: 'That payment is too old to use' }, 422);

  // Signed by one of this user's wallets.
  const prof = await db.from('profiles').select('privy_id').eq('id', me.id).maybeSingle();
  const info = prof.data?.privy_id ? await getPrivyUser(prof.data.privy_id).catch(() => null) : null;
  const mine = new Set([...(info?.solanaWallets || []), info?.solanaWallet, me.wallet_address].filter((x): x is string => !!x));
  const keys = tx.transaction.message.accountKeys;
  if (!keys.some((k) => k.signer && mine.has(k.pubkey))) return json({ error: 'That payment didn’t come from your wallet' }, 403);

  // Paid the treasury enough.
  let paid = 0, need = 0;
  if (asset === 'SOL') {
    const price = await solPrice().catch(() => null);
    if (!price) return json({ error: 'SOL price unavailable. Try again shortly.', retry: true }, 503);
    const i = keys.findIndex((k) => k.pubkey === t);
    paid = i < 0 ? 0 : (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / 1e9;
    need = (usd / price) * SLIP;
  } else {
    const bal = (l?: Parsed['meta'] extends infer M ? M extends { postTokenBalances?: infer X } ? X : never : never) =>
      (l || []).filter((x) => x.owner === t && x.mint === USDC).reduce((s, x) => s + Number(x.uiTokenAmount.amount), 0);
    paid = (bal(tx.meta.postTokenBalances) - bal(tx.meta.preTokenBalances)) / 1e6;
    need = usd * 0.995;
  }
  if (!(paid >= need)) return json({ error: `Payment too small for ${TIER_INFO[tier].name} (${PLAN_INFO[plan].label})` }, 422);

  // Same tier: extend. Different tier: the new one starts now.
  const cur = await db.from('profiles').select('premium_tier, premium_until').eq('id', me.id).maybeSingle();
  const live = cur.data?.premium_until && Date.parse(cur.data.premium_until) > Date.now();
  const base = live && cur.data?.premium_tier === tier ? Date.parse(cur.data!.premium_until!) : Date.now();
  const until = new Date(base + PLAN_INFO[plan].days * 864e5).toISOString();

  const ins = await db.from('premium_payments').insert({ profile_id: me.id, tier, plan, source: 'pay', asset, amount: +paid.toFixed(9), usd, days: PLAN_INFO[plan].days, signature: sig });
  if (ins.error?.code === '23505') return json({ error: 'This payment was already used' }, 409);
  if (ins.error) return json({ error: 'db_write', detail: ins.error.message }, 500);
  const up = await db.from('profiles').update({ premium_tier: tier, premium_until: until }).eq('id', me.id);
  if (up.error) return json({ error: 'db_write', detail: up.error.message }, 500);
  return json({ ok: true, tier, until });
}
