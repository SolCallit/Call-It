import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Connection, Keypair, PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { createCloseAccountInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { ReferralProvider } from '@jup-ag/referral-sdk';
import { rpcUrl, SOL_MINT, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '@/lib/solana/rpc';
import { getOrder, executeOrder } from '@/lib/jupiter';
import { jupMany } from '@/lib/market/sources';
import { payoutSecret, solPrice } from '@/lib/payouts/payout';

/**
 * Payout wallet refills (Dec 2026).
 *
 * The payout wallet owns Callit's Jupiter referral account, so swap fees are claimed straight into it:
 *   1. claim   every referral token account into the payout wallet (Jupiter's 20% goes to Jupiter in the same tx)
 *   2. swap    every token that landed to SOL through Jupiter (no Callit fee on our own swaps); wSOL is unwrapped
 *   3. sweep   everything above what users are owed (+ a float) to TREASURY_WALLET
 *
 * After step 3 the hot wallet only ever holds payout money: unclaimed earnings, claims in flight and
 * PAYOUT_FLOAT_USD for earnings that haven't settled yet. Treasury, buyback and growth money leaves within the hour.
 * The sweep only ever sends to TREASURY_WALLET. Off unless AUTO_REFILL=1 (cron) — admins can run it by hand.
 */

/** Jupiter's Ultra referral project (developers.jup.ag/docs/ultra/add-fees-to-ultra). */
export const ULTRA_PROJECT = new PublicKey('DkiqsTrw1u1bYFumumC7sCG2S8K25qc2vemJFHyW2wJc');
/** Fee mints Jupiter picks first. More can be added later (each costs a little rent). */
const FEE_MINTS = [SOL_MINT, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' /* USDC */, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' /* USDT */];
const REFERRAL_NAME = () => (process.env.REFERRAL_NAME || 'callit-payouts').trim().slice(0, 32);

const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && v !== '' && v != null ? n : d; };
export const REFILL = {
  floatUsd: () => num(process.env.PAYOUT_FLOAT_USD, 50), // kept on top of what's owed, for earnings still settling
  minSweepUsd: () => num(process.env.REFILL_MIN_SWEEP_USD, 5), // don't move dust
  minSwapUsd: () => num(process.env.REFILL_MIN_SWAP_USD, 1), // tokens worth less stay put
  reserveLamports: 10_000_000, // 0.01 SOL always kept for network fees and rent
};

const conn = () => new Connection(rpcUrl(), 'confirmed');
function keypair(): Keypair | null {
  const b = payoutSecret();
  try { return b ? Keypair.fromSecretKey(b) : null; } catch { return null; }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sendLegacy(c: Connection, kp: Keypair, tx: Transaction): Promise<string> {
  tx.feePayer = kp.publicKey;
  const bh = await c.getLatestBlockhash('confirmed');
  tx.recentBlockhash = bh.blockhash;
  tx.sign(kp);
  const sig = await c.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
  await c.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
  return sig;
}
async function sendVersioned(c: Connection, kp: Keypair, tx: VersionedTransaction): Promise<string> {
  tx.sign([kp]);
  const sig = await c.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
  const bh = await c.getLatestBlockhash('confirmed');
  await c.confirmTransaction({ signature: sig, blockhash: tx.message.recentBlockhash, lastValidBlockHeight: bh.lastValidBlockHeight }, 'confirmed');
  return sig;
}

/** The referral account Callit charges fees into, and whether the payout wallet owns it. */
export async function referralStatus() {
  const kp = keypair();
  const env = (process.env.JUPITER_REFERRAL_ACCOUNT || '').trim();
  const provider = new ReferralProvider(conn());
  const own = kp ? provider.getReferralAccountWithNamePubKey({ projectPubKey: ULTRA_PROJECT, name: REFERRAL_NAME() }).toBase58() : null;
  let partner: string | null = null;
  if (env) {
    try { partner = (await provider.getReferralAccount(new PublicKey(env))).partner.toBase58(); } catch { partner = null; }
  }
  const ownExists = own ? !!(await conn().getAccountInfo(new PublicKey(own)).catch(() => null)) : false;
  return {
    payoutWallet: kp?.publicKey.toBase58() ?? null,
    active: env || null, // what /order uses now
    activeOwnedByPayout: !!kp && partner === kp.publicKey.toBase58(),
    payoutReferral: own, // the one the payout wallet owns (created by setupReferral)
    payoutReferralExists: ownExists,
  };
}

/**
 * Creates the payout wallet's own referral account on Jupiter's Ultra project plus fee token accounts
 * for SOL, USDC and USDT. Paid by the payout wallet (~0.01 SOL rent). Safe to run twice.
 * Then JUPITER_REFERRAL_ACCOUNT must be set to the returned address and the app redeployed.
 */
export async function setupReferral() {
  const kp = keypair();
  if (!kp) throw new Error('No payout wallet is set (PAYOUT_WALLET_SECRET).');
  const c = conn();
  const provider = new ReferralProvider(c);
  const ref = provider.getReferralAccountWithNamePubKey({ projectPubKey: ULTRA_PROJECT, name: REFERRAL_NAME() });
  const sigs: string[] = [];
  if (!(await c.getAccountInfo(ref))) {
    const { tx } = await provider.initializeReferralAccountWithName({ projectPubKey: ULTRA_PROJECT, partnerPubKey: kp.publicKey, payerPubKey: kp.publicKey, name: REFERRAL_NAME() });
    sigs.push(await sendLegacy(c, kp, tx));
  } else {
    const acc = await provider.getReferralAccount(ref);
    if (acc.partner.toBase58() !== kp.publicKey.toBase58()) throw new Error(`The name "${REFERRAL_NAME()}" is taken by another wallet. Set REFERRAL_NAME to something else.`);
  }
  for (const mint of FEE_MINTS) {
    const { tx, tokenAccount } = await provider.initializeReferralTokenAccountV2({ payerPubKey: kp.publicKey, referralAccountPubKey: ref, mint: new PublicKey(mint) });
    if (await c.getAccountInfo(tokenAccount)) continue;
    sigs.push(await sendLegacy(c, kp, tx));
  }
  return { referralAccount: ref.toBase58(), signatures: sigs };
}

/** Step 1: claim all referral fees into the payout wallet. Only when the payout wallet owns the account. */
async function claimFees(c: Connection, kp: Keypair) {
  const env = (process.env.JUPITER_REFERRAL_ACCOUNT || '').trim();
  if (!env) return { skipped: 'JUPITER_REFERRAL_ACCOUNT is not set' };
  const provider = new ReferralProvider(c);
  const acc = await provider.getReferralAccount(new PublicKey(env));
  if (acc.partner.toBase58() !== kp.publicKey.toBase58()) return { skipped: 'The referral account is not owned by the payout wallet yet' };
  const txs = await provider.claimAllV2({ payerPubKey: kp.publicKey, referralAccountPubKey: new PublicKey(env) });
  const sigs: string[] = [], errors: string[] = [];
  for (const tx of txs) {
    try { sigs.push(await sendVersioned(c, kp, tx)); } catch (e) { errors.push((e as Error).message.slice(0, 160)); }
  }
  return { claimed: sigs.length, signatures: sigs, errors };
}

type Held = { mint: string; amount: string; decimals: number; ui: number; program: string };
async function heldTokens(c: Connection, owner: PublicKey): Promise<Held[]> {
  const out: Held[] = [];
  for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    const r = await c.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(program) });
    for (const a of r.value) {
      const info = (a.account.data as { parsed: { info: { mint: string; tokenAmount: { amount: string; decimals: number; uiAmount: number } } } }).parsed.info;
      if (info.tokenAmount.amount !== '0') out.push({ mint: info.mint, amount: info.tokenAmount.amount, decimals: info.tokenAmount.decimals, ui: info.tokenAmount.uiAmount, program });
    }
  }
  return out;
}

/** Step 2: unwrap wSOL, swap every other token worth REFILL.minSwapUsd+ to SOL. */
async function swapToSol(c: Connection, kp: Keypair) {
  const owner = kp.publicKey;
  const swapped: { mint: string; usd: number | null; sig?: string; error?: string }[] = [];
  let unwrapped: string | null = null;
  const held = await heldTokens(c, owner);
  const wsol = held.find((h) => h.mint === SOL_MINT);
  if (wsol) {
    const ata = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), owner);
    try { unwrapped = await sendLegacy(c, kp, new Transaction().add(createCloseAccountInstruction(ata, owner, owner))); } catch (e) { swapped.push({ mint: SOL_MINT, usd: null, error: (e as Error).message.slice(0, 160) }); }
  }
  const rest = held.filter((h) => h.mint !== SOL_MINT);
  if (!rest.length) return { unwrapped, swapped };
  const prices = new Map((await jupMany(rest.map((h) => h.mint)).catch(() => [])).map((t) => [t.mint, t.price]));
  for (const h of rest) {
    const px = Number(prices.get(h.mint) || 0);
    const usd = px > 0 ? px * h.ui : null;
    if (usd == null || usd < REFILL.minSwapUsd()) continue; // unknown price or dust: leave it
    try {
      const order = await getOrder({ inputMint: h.mint, outputMint: SOL_MINT, amount: h.amount, taker: owner.toBase58(), noReferral: true });
      if (!order.transaction) throw new Error(order.errorMessage || order.error || 'no route');
      const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
      tx.sign([kp]);
      const r = await executeOrder(Buffer.from(tx.serialize()).toString('base64'), order.requestId);
      if (r.status !== 'Success') throw new Error(r.error || 'swap failed');
      swapped.push({ mint: h.mint, usd: +usd.toFixed(2), sig: r.signature });
    } catch (e) {
      swapped.push({ mint: h.mint, usd: +usd.toFixed(2), error: (e as Error).message.slice(0, 160) });
    }
  }
  return { unwrapped, swapped };
}

/** USD the payout wallet must keep: unclaimed earnings + claims in flight. */
export async function owedUsd(db: SupabaseClient): Promise<number> {
  const [e, p] = await Promise.all([
    db.from('earnings').select('usd').is('claim_id', null).limit(50000),
    db.from('claims').select('usd').eq('status', 'pending').limit(1000),
  ]);
  if (e.error) throw new Error('Could not read earnings: ' + e.error.message);
  const sum = (rows: { usd: number }[] | null) => (rows || []).reduce((a, r) => a + Number(r.usd), 0);
  return sum(e.data) + sum(p.data);
}

/** Step 3: send everything above owed + float to TREASURY_WALLET. Never anywhere else. */
async function sweep(db: SupabaseClient, c: Connection, kp: Keypair) {
  const treasury = (process.env.TREASURY_WALLET || '').trim();
  if (!treasury) return { skipped: 'TREASURY_WALLET is not set' };
  let to: PublicKey;
  try { to = new PublicKey(treasury); } catch { return { skipped: 'TREASURY_WALLET is not a valid address' }; }
  if (to.equals(kp.publicKey)) return { skipped: 'TREASURY_WALLET is the payout wallet' };
  const price = await solPrice();
  if (!price) return { skipped: 'No SOL price' };
  const owed = await owedUsd(db);
  const keepUsd = owed + REFILL.floatUsd();
  const bal = await c.getBalance(kp.publicKey, 'confirmed');
  const keepLamports = Math.ceil((keepUsd / price) * 1e9) + REFILL.reserveLamports;
  const extra = bal - keepLamports;
  const extraUsd = (extra / 1e9) * price;
  const base = { owedUsd: +owed.toFixed(2), keepUsd: +keepUsd.toFixed(2), balanceSol: bal / 1e9 };
  if (extraUsd < REFILL.minSweepUsd()) return { ...base, sweptSol: 0 };
  const { SystemProgram } = await import('@solana/web3.js');
  const sig = await sendLegacy(c, kp, new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: to, lamports: extra })));
  return { ...base, sweptSol: extra / 1e9, sweptUsd: +extraUsd.toFixed(2), signature: sig };
}

/**
 * Claim → swap → sweep, one run at a time (lock in app_kv). Result saved to app_kv 'refill_last'
 * so the admin Payouts tab can show it.
 */
export async function runRefill(db: SupabaseClient) {
  const kp = keypair();
  if (!kp) return { ok: false, skipped: 'No payout wallet is set (PAYOUT_WALLET_SECRET).' };
  const now = Date.now();
  const { data: lock } = await db.from('app_kv').select('v').eq('k', 'refill_lock').maybeSingle();
  if (lock?.v && now - Number(lock.v) < 10 * 60_000) return { ok: false, skipped: 'A refill is already running' };
  await db.from('app_kv').upsert({ k: 'refill_lock', v: String(now), updated_at: new Date().toISOString() });
  const c = conn();
  const out: Record<string, unknown> = { at: new Date().toISOString() };
  try {
    out.claim = await claimFees(c, kp).catch((e) => ({ error: (e as Error).message.slice(0, 200) }));
    await sleep(1500); // let claimed balances show up
    out.swap = await swapToSol(c, kp).catch((e) => ({ error: (e as Error).message.slice(0, 200) }));
    out.sweep = await sweep(db, c, kp).catch((e) => ({ error: (e as Error).message.slice(0, 200) }));
    out.ok = true;
  } finally {
    await db.from('app_kv').upsert({ k: 'refill_lock', v: '0', updated_at: new Date().toISOString() });
    await db.from('app_kv').upsert({ k: 'refill_last', v: JSON.stringify(out), updated_at: new Date().toISOString() });
  }
  return out;
}

export async function lastRefill(db: SupabaseClient) {
  const { data } = await db.from('app_kv').select('v').eq('k', 'refill_last').maybeSingle();
  try { return data?.v ? JSON.parse(data.v) : null; } catch { return null; }
}
