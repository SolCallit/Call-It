'use client';

/**
 * Private Withdraw, built on Privacy Cash (a zero-knowledge shielded pool on Solana mainnet).
 *
 * Two steps, and the user controls the gap between them:
 *  1. Shield: the user's Callit wallet deposits into Privacy Cash's shared pool. The user signs this.
 *     Their private balance is encrypted notes only they can read.
 *  2. Send privately: a zero-knowledge proof spends those notes and Privacy Cash's relayer pays any
 *     address. The Callit wallet signs nothing and appears nowhere in that payout.
 * Waiting between the two, and not sending the exact amount you shielded, is what stops anyone
 * matching them up.
 *
 * Keys: the private balance key comes from the wallet signing "Privacy Money account sign in",
 * the same message privacycash.org uses. So a user can always see and withdraw the same balance on
 * privacycash.org with the same wallet, even if Callit is down. It's kept in memory for this tab only.
 *
 * Callit never sees a wallet key: every signature goes through window.CallitWallet.
 * The SDK and its ~19MB of proving files load only when the Private tab is used.
 */

import { PRIVATE_TOKENS, PRIVATE_WS, type PrivateToken } from './config';

export class PrivateError extends Error {
  constructor(message: string, public stage: string, public raw?: unknown) {
    super(message);
    this.name = 'TxError'; // the engine shows TxError messages as-is
  }
}

/** Shown when shielding worked but the send didn't. The engine never offers Retry on this one. */
export const SHIELDED_MSG = 'Added and safe in your private balance. Send it from Withdraw → Private → 2. Send privately.';

/** Keep this much SOL in the wallet for fees when shielding SOL. */
export const SOL_FEE_RESERVE = 0.01;

const KEY_BASE = '/circuit2/transaction2';
const SIGN_MESSAGE = 'Privacy Money account sign in';

const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const bytesToB64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
};

function wallet() {
  const w = window.CallitWallet;
  if (!w) throw new PrivateError('Wallet not ready. Refresh and try again.', 'sign');
  return w;
}

type Libs = {
  web3: typeof import('@solana/web3.js');
  pc: typeof import('privacycash/utils');
  lightWasm: import('@lightprotocol/hasher.rs').LightWasm;
};
let LIBS: Promise<Libs> | null = null;
function libs(): Promise<Libs> {
  if (!LIBS) {
    LIBS = (async () => {
      const [web3, pc, hasher] = await Promise.all([
        import('@solana/web3.js'),
        import('privacycash/utils'),
        import('@lightprotocol/hasher.rs'),
      ]);
      const lightWasm = await hasher.WasmFactory.getInstance();
      return { web3, pc, lightWasm };
    })();
    LIBS.catch(() => { LIBS = null; });
  }
  return LIBS;
}

let SESSION: { owner: string; enc: InstanceType<Libs['pc']['EncryptionService']> } | null = null;

function connection(l: Libs) {
  return new l.web3.Connection(`${window.location.origin}/api/privacy/rpc`, { commitment: 'confirmed', wsEndpoint: PRIVATE_WS });
}

/** True once the user has unlocked their private balance in this tab. */
export const isUnlocked = (owner: string) => !!SESSION && SESSION.owner === owner;

/** One signature (free, no transaction) derives the key that reads the private balance. */
async function unlock(owner: string, step: (m: string) => void) {
  const l = await libs();
  if (SESSION?.owner === owner) return { l, enc: SESSION.enc };
  step('Approve the private balance signature (free)…');
  const sig = b64ToBytes(await Promise.race([
    wallet().signMsg(SIGN_MESSAGE, owner),
    new Promise<never>((_, rej) => setTimeout(() => rej(new PrivateError('Your wallet didn’t answer. Open it, then try again.', 'sign')), 120_000)),
  ]));
  const enc = new l.pc.EncryptionService();
  enc.deriveEncryptionKeyFromSignature(sig);
  SESSION = { owner, enc };
  return { l, enc };
}

/**
 * The pool has ~1M notes, and finding yours means downloading and trial-decrypting all of them
 * (minutes on a phone). A wallet that has never used Privacy Cash has nothing in that history, so on
 * first use we start scanning from the pool's current end. `fullHistory` scans everything instead,
 * for wallets that used privacycash.org before.
 */
const FAST_KEY = (owner: string) => `callit.pc.faststart.${owner}`;
async function fastStart(l: Libs, owner: string, fullHistory: boolean) {
  const pk = new l.web3.PublicKey(owner);
  const pid = l.pc.localstorageKey; // PROGRAM_ID prefix + key, same as the SDK uses
  const { getAssociatedTokenAddress } = await import('@solana/spl-token');
  const keys: { key: string; token: string | null }[] = [{ key: 'fetch_offset' + pid(pk), token: null }];
  for (const t of PRIVATE_TOKENS) {
    if (t.native) continue;
    const ata = await getAssociatedTokenAddress(new l.web3.PublicKey(t.mint), pk);
    keys.push({ key: 'fetch_offset' + pid(ata), token: l.pc.getRelayerTokenName(t.sym.toLowerCase()) });
  }
  if (fullHistory) {
    for (const k of keys) localStorage.removeItem(k.key);
    localStorage.setItem(FAST_KEY(owner), 'full');
    return;
  }
  if (localStorage.getItem(FAST_KEY(owner))) return; // already decided for this wallet on this device
  await Promise.all(keys.map(async (k) => {
    if (localStorage.getItem(k.key)) return;
    const q = `start=0&end=1${k.token ? `&token=${k.token}` : ''}`;
    const r = await fetch(`/api/privacy/relayer/utxos/range?${q}`, { cache: 'no-store' });
    const j = (await r.json().catch(() => ({}))) as { total?: number };
    if (r.ok && typeof j.total === 'number' && j.total > 0) localStorage.setItem(k.key, String(j.total));
  }));
  localStorage.setItem(FAST_KEY(owner), 'fast');
}

/** Whether this device skipped old pool history for this wallet (see fastStart). */
export const scannedFull = (owner: string) => localStorage.getItem(FAST_KEY(owner)) === 'full';

export type PrivateBalances = Record<string, { ui: number; token: PrivateToken }>;

/** Private (shielded) balances. Asks for the unlock signature the first time. */
export async function privateBalances(owner: string, step: (m: string) => void = () => {}, fullHistory = false): Promise<PrivateBalances> {
  const { l, enc } = await unlock(owner, step);
  step(fullHistory ? 'Scanning the whole pool… this can take several minutes' : 'Checking your private balance…');
  await fastStart(l, owner, fullHistory);
  const conn = connection(l);
  const publicKey = new l.web3.PublicKey(owner);
  const out: PrivateBalances = {};
  for (const t of PRIVATE_TOKENS) {
    if (t.native) {
      const utxos = await l.pc.getUtxos({ publicKey, connection: conn, encryptionService: enc, storage: localStorage });
      out[t.sym] = { ui: l.pc.getBalanceFromUtxos(utxos).lamports / 1e9, token: t };
    } else {
      const utxos = await l.pc.getUtxosSPL({ publicKey, connection: conn, encryptionService: enc, storage: localStorage, mintAddress: t.mint });
      out[t.sym] = { ui: l.pc.getBalanceFromUtxosSPL(utxos).base_units / 10 ** t.decimals, token: t };
    }
  }
  return out;
}

/** Public wallet balances for the tokens Private Withdraw supports. */
export async function walletBalances(owner: string): Promise<Record<string, number>> {
  const l = await libs();
  const conn = connection(l);
  const pk = new l.web3.PublicKey(owner);
  const out: Record<string, number> = {};
  out.SOL = (await conn.getBalance(pk, 'confirmed')) / 1e9;
  const r = await conn.getParsedTokenAccountsByOwner(pk, { programId: new l.web3.PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') }).catch(() => null);
  for (const t of PRIVATE_TOKENS) {
    if (t.native) continue;
    out[t.sym] = (r?.value || [])
      .filter((a) => a.account.data.parsed?.info?.mint === t.mint)
      .reduce((s, a) => s + Number(a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
  }
  return out;
}

/** Live fee settings from the relayer: 0.35% plus a small flat rent fee per send. */
export async function feeInfo(): Promise<{ rate: number; rent: Record<string, number>; min: Record<string, number> }> {
  const r = await fetch('/api/privacy/relayer/config', { cache: 'no-store' });
  if (!r.ok) throw new PrivateError('Privacy Cash is unreachable right now. Try again shortly.', 'config');
  const j = (await r.json()) as { withdraw_fee_rate: number; rent_fees: Record<string, number>; minimum_withdrawal: Record<string, number> };
  return { rate: j.withdraw_fee_rate, rent: j.rent_fees || {}, min: j.minimum_withdrawal || {} };
}

const tok = (sym: string) => {
  const t = PRIVATE_TOKENS.find((x) => x.sym === sym);
  if (!t) throw new PrivateError('That token can’t be used privately.', 'validate');
  return t;
};

/** Callit's privacy fee (USD, charged in SOL to the treasury when adding funds). Null when not configured. */
export type CallitFee = { usd: number; sol: number; lamports: number; treasury: string } | null;
export async function callitFee(): Promise<CallitFee> {
  const [f, c] = await Promise.all([
    fetch('/api/privacy/fee', { cache: 'no-store', headers: await authHdr() }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ treasury: string | null; usd: number } | null>,
    fetch('/api/privacy/relayer/config', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as Promise<{ prices?: { sol?: number } } | null>,
  ]);
  const price = Number(c?.prices?.sol);
  if (!f?.treasury || !(f.usd > 0) || !(price > 0)) return null;
  const sol = f.usd / price;
  return { usd: f.usd, sol, lamports: Math.ceil(sol * 1e9), treasury: f.treasury };
}

/** A fee paid for a deposit that then failed is reused by the next attempt (within 30 min) instead of charged again. */
const FEE_CREDIT = (owner: string) => `callit.pc.feecredit.${owner}`;
const hasFeeCredit = (owner: string) => {
  try { return Date.now() - Number(localStorage.getItem(FEE_CREDIT(owner)) || 0) < 30 * 60_000; } catch { return false; }
};
const setFeeCredit = (owner: string, on: boolean) => {
  try { if (on) localStorage.setItem(FEE_CREDIT(owner), String(Date.now())); else localStorage.removeItem(FEE_CREDIT(owner)); } catch { /* storage blocked */ }
};

async function payFee(l: Libs, owner: string, fee: NonNullable<CallitFee>, step: (m: string) => void) {
  const conn = connection(l);
  const from = new l.web3.PublicKey(owner);
  const { blockhash } = await conn.getLatestBlockhash('confirmed');
  const msg = new l.web3.TransactionMessage({
    payerKey: from,
    recentBlockhash: blockhash,
    instructions: [l.web3.SystemProgram.transfer({ fromPubkey: from, toPubkey: new l.web3.PublicKey(fee.treasury), lamports: fee.lamports })],
  }).compileToV0Message();
  step(`Callit privacy fee ($${fee.usd.toFixed(2)})… approve in your wallet`);
  const signed = await wallet().signTx(bytesToB64(new l.web3.VersionedTransaction(msg).serialize()), owner, 'solana:mainnet');
  const sig = await conn.sendRawTransaction(b64ToBytes(signed), { preflightCommitment: 'confirmed' });
  for (let i = 0; i < 40; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new PrivateError('The privacy fee didn’t go through. Nothing was added.', 'fee', st.err);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new PrivateError('Solana is slow right now. Check your balance before trying again.', 'fee');
}

/** Moves `amount` (UI units) from the Callit wallet into the private balance. The user signs the fee, then the deposit. */
export async function shield(p: { owner: string; sym: string; amount: number }, step: (m: string) => void): Promise<string> {
  const t = tok(p.sym);
  const { l, enc } = await unlock(p.owner, step);
  await fastStart(l, p.owner, false);
  const conn = connection(l);
  const publicKey = new l.web3.PublicKey(p.owner);
  const transactionSigner = async (tx: import('@solana/web3.js').VersionedTransaction) => {
    step('Adding to your private balance… approve in your wallet');
    const signed = await wallet().signTx(bytesToB64(tx.serialize()), p.owner, 'solana:mainnet');
    return l.web3.VersionedTransaction.deserialize(b64ToBytes(signed));
  };
  const fee = await callitFee();
  if (fee && !hasFeeCredit(p.owner)) {
    await payFee(l, p.owner, fee, step);
    setFeeCredit(p.owner, true);
  }
  step('Preparing your private deposit (this takes a few seconds)…');
  const common = { lightWasm: l.lightWasm, connection: conn, keyBasePath: KEY_BASE, publicKey, transactionSigner, storage: localStorage, encryptionService: enc };
  const r = t.native
    ? await l.pc.deposit({ ...common, amount_in_lamports: Math.floor(p.amount * 1e9) })
    : await l.pc.depositSPL({ ...common, mintAddress: t.mint, base_units: Math.floor(p.amount * 10 ** t.decimals) });
  setFeeCredit(p.owner, false); // fee used
  return r.tx;
}

/** Pays `amount` (UI units) from the private balance to `to`. No wallet signature: a proof + Privacy Cash's relayer. */
export async function sendPrivately(
  p: { owner: string; sym: string; amount: number; to: string },
  step: (m: string) => void,
): Promise<{ tx: string; fee: number; partial: boolean }> {
  const t = tok(p.sym);
  const { l, enc } = await unlock(p.owner, step);
  await fastStart(l, p.owner, false);
  const conn = connection(l);
  const publicKey = new l.web3.PublicKey(p.owner);
  let recipient: import('@solana/web3.js').PublicKey;
  try { recipient = new l.web3.PublicKey(p.to); } catch { throw new PrivateError('That isn’t a valid Solana address.', 'validate'); }
  step('Proving and sending privately… keep this tab open (up to a minute)');
  const referralId = (process.env.NEXT_PUBLIC_PRIVACYCASH_REFERRAL_ID || '').trim() || undefined;
  const common = { lightWasm: l.lightWasm, connection: conn, keyBasePath: KEY_BASE, publicKey, recipient, storage: localStorage, encryptionService: enc, referralId };
  if (t.native) {
    const r = await l.pc.withdraw({ ...common, amount_in_lamports: Math.floor(p.amount * 1e9) });
    return { tx: r.tx, fee: r.fee_in_lamports / 1e9, partial: r.isPartial };
  }
  const r = await l.pc.withdrawSPL({ ...common, mintAddress: t.mint, base_units: Math.floor(p.amount * 10 ** t.decimals) });
  return { tx: r.tx, fee: r.fee_base_units / 10 ** t.decimals, partial: r.isPartial };
}

/** Shield, then send straight away (faster, but easier to match by timing). */
export async function shieldAndSend(
  p: { owner: string; sym: string; amount: number; to: string },
  step: (m: string) => void,
): Promise<{ shieldTx: string; sendTx: string }> {
  const shieldTx = await shield(p, step);
  try {
    step('Waiting for the pool to see your deposit…');
    await new Promise((r) => setTimeout(r, 8000));
    let bal = 0;
    for (let i = 0; i < 10; i++) {
      bal = (await privateBalances(p.owner))[p.sym]?.ui || 0;
      if (bal >= p.amount * 0.999) break;
      await new Promise((r) => setTimeout(r, 4000));
    }
    if (bal <= 0) throw new Error('not indexed yet');
    const { tx } = await sendPrivately({ ...p, amount: Math.min(p.amount, bal) }, step);
    return { shieldTx, sendTx: tx };
  } catch (e) {
    throw new PrivateError(SHIELDED_MSG, 'send', e);
  }
}

/** Forget the private balance key (sign-out or wallet switch). */
export function resetPrivate() {
  SESSION = null;
}

/** Sends the sign-in token so Premium users get the fee waived. */
async function authHdr(): Promise<Record<string, string>> {
  try { const t = await (window as unknown as { CallitWallet?: { token?: () => Promise<string | null> } }).CallitWallet?.token?.(); return t ? { authorization: `Bearer ${t}` } : {}; } catch { return {}; }
}
