'use client';

/**
 * Private Withdraw rail #2, built on Helius Privacy Rings (Solana Privacy Rings, mainnet).
 * Sits beside the Privacy Cash rail in lib/privacy/privacycash.ts — same two steps, same UX:
 *
 *  1. Add funds: the Callit wallet deposits SOL into the shielded pool. Public by design,
 *     like any shield. First-time wallets also sign a one-time registration transaction.
 *  2. Send privately: a zero-knowledge proof spends the shielded notes. The user's wallet
 *     signs the proof's owner authorization OFF-chain (a free message signature) and
 *     Callit's gas wallet pays the network fee, so the user's wallet appears nowhere in
 *     the withdrawal transaction. Without the gas wallet (HELIUS_GAS_WALLET_SECRET unset)
 *     private sends are disabled rather than silently de-anonymized.
 *
 * Keys: the private balance derives from the wallet signing the SDK's standard derivation
 * message ("TSPP/derive/v1" off-chain message), so the same balance is recoverable with the
 * same wallet in any other Privacy Rings app. Kept in memory for this tab only.
 *
 * Proving runs on Helius' attested TEE prover (requests are encrypted to the enclave and the
 * SDK verifies the attestation against its pinned mainnet policy), so there is no multi-MB
 * WASM download and no cross-origin isolation requirement. The SDK loads only when used.
 *
 * SOL only for now. SPL needs per-mint interface setup — add once the rail has mileage.
 */

import { HELIUS_MIN_SOL, PRIVATE_WS } from './config';

export class PrivateError extends Error {
  constructor(message: string, public stage: string, public raw?: unknown) {
    super(message);
    this.name = 'TxError'; // the engine shows TxError messages as-is
  }
}

/**
 * SOL to leave in the wallet when shielding. A registered wallet only needs the network fee
 * plus the rent floor (~0.00089 SOL) so the wallet account stays valid. A first deposit also
 * pays the one-time registration record rent, so it keeps a little more.
 */
export const SOL_FEE_RESERVE = 0.001;
export const SOL_FIRST_DEPOSIT_RESERVE = 0.003; // + ~0.0016 registration record rent (100-byte account)
export const feeReserve = (registered: boolean) => (registered ? SOL_FEE_RESERVE : SOL_FIRST_DEPOSIT_RESERVE);
export const MIN_SOL = HELIUS_MIN_SOL;

const b64ToBytes = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const bytesToB64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
};

function callitWallet() {
  const w = window.CallitWallet;
  if (!w || !w.signBytes) throw new PrivateError('Wallet not ready. Refresh and try again.', 'sign');
  return w;
}

type Spr = typeof import('@heliuslabs/spr');
type SprClientMod = typeof import('@heliuslabs/spr/client');
type SprKeypair = typeof import('@heliuslabs/spr/keypair');
type SprWallet = typeof import('@heliuslabs/spr/wallet');
type Kit = typeof import('@solana/kit');
type Libs = { spr: Spr; cl: SprClientMod; kp: SprKeypair; wl: SprWallet; kit: Kit };

let LIBS: Promise<Libs> | null = null;
function libs(): Promise<Libs> {
  if (!LIBS) {
    LIBS = (async () => {
      const [spr, cl, kp, wl, kit] = await Promise.all([
        import('@heliuslabs/spr'),
        import('@heliuslabs/spr/client'),
        import('@heliuslabs/spr/keypair'),
        import('@heliuslabs/spr/wallet'),
        import('@solana/kit'),
      ]);
      return { spr, cl, kp, wl, kit };
    })();
    LIBS.catch(() => { LIBS = null; });
  }
  return LIBS;
}

type Client = Awaited<ReturnType<Spr['createSprClient']>>;
type Keys = ReturnType<Spr['LocalKeys']['fromDerivationSeed']>;
type SprWalletState = InstanceType<Spr['Wallet']>;

let SESSION: { owner: string; client: Client; keys: Keys; wallet: SprWalletState } | null = null;

/** True once the user has unlocked their Helius private balance in this tab. */
export const isUnlocked = (owner: string) => !!SESSION && SESSION.owner === owner;

async function client(l: Libs): Promise<Client> {
  return l.spr.createSprClient({
    // Solana RPC goes through Callit's server key; the indexer and prover are Helius'
    // public mainnet deployment and the prover only ever sees enclave-encrypted requests.
    solanaRpcUrl: `${window.location.origin}/api/privacy/rpc`,
    solanaRpcSubscriptionsUrl: PRIVATE_WS,
    // Indexer goes through Callit's server too (same origin: no CORS, and the server can fall back
    // to Helius' keyed /v1/spr gateway). HELIUS_INDEXER stays the upstream default on the server.
    indexerUrl: `${window.location.origin}/api/privacy/idx`,
    // Prover goes through Callit's server too: Helius closed the public prover host (403), the server adds
    // Callit's Helius key. Requests are encrypted to the attested enclave, so the server relays ciphertext only.
    proverUrl: `${window.location.origin}/api/privacy/prv`,
    proverTee: l.cl.SignedTeePolicy.forNetwork('mainnet'),
  });
}

const ownerBytes = (l: Libs, owner: string) => new Uint8Array(l.kit.getAddressEncoder().encode(l.kit.address(owner)));

/**
 * Helius derives the private keys from the wallet's signature over one exact message. Some wallet apps
 * rewrite a Solana off-chain message before signing it, which gives a valid signature over the wrong
 * bytes (TRANSACTION_INVALID_DERIVATION_SEED). Check it here, work out what the wallet actually signed,
 * report that (no signature or key is sent), and explain it in plain words.
 */
async function checkDerivationSig(l: Libs, owner: string, msg: Uint8Array, seed: Uint8Array) {
  if (seed.length !== 64) {
    const e = new PrivateError('Your wallet returned an unexpected signature, so the private balance can’t be unlocked with it. Use Privacy Cash for now.', 'unlock', { variant: `len_${seed.length}` });
    reportPrivateError(e, owner);
    throw e;
  }
  const { ed25519 } = await import('@noble/curves/ed25519');
  const pub = ownerBytes(l, owner);
  const ok = (m: Uint8Array, zip215 = false) => { try { return ed25519.verify(seed, m, pub, { zip215 }); } catch { return false; } };
  if (ok(msg)) return;
  const enc = new TextEncoder();
  const cat = (...parts: (Uint8Array | number[])[]) => { const o = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of parts) { o.set(x, i); i += x.length; } return o; };
  const magic = msg.slice(0, 16), payload = msg.slice(85), len = [payload.length & 0xff, payload.length >> 8];
  const tries: [string, Uint8Array][] = [
    ['payload_only', payload],
    ['utf8_roundtrip', enc.encode(new TextDecoder().decode(msg))],
    ['no_magic', msg.slice(16)],
    ['v1_envelope', cat(magic, [1], [1], pub, payload)],
    ['v1_envelope_len', cat(magic, [1], [1], pub, len, payload)],
    ['double_wrapped_v0', cat(magic, [0], new Uint8Array(32), [0], [1], pub, [msg.length & 0xff, msg.length >> 8], msg)],
    ['hex_text', enc.encode(Array.from(msg, (b) => b.toString(16).padStart(2, '0')).join(''))],
    ['base64_text', enc.encode(bytesToB64(msg))],
  ];
  const hit = tries.find(([, m]) => ok(m))?.[0] || (ok(msg, true) ? 'zip215_only' : 'none');
  const e = new PrivateError(
    hit === 'none'
      ? 'The signature came from a different wallet than the one you’re signed in with, or your wallet changed the message. Helius Rings can’t unlock with it. Use Privacy Cash for now.'
      : 'Your wallet app changes this message before signing it, so Helius Rings can’t unlock your private balance from this wallet. Use Privacy Cash for now, or sign in with email, Google or X to use the Callit wallet.',
    'unlock', { variant: hit });
  reportPrivateError(e, owner);
  throw e;
}

/** One free signature over the SDK's derivation message unlocks the private balance keys. */
async function unlock(owner: string, step: (m: string) => void): Promise<{ l: Libs; s: NonNullable<typeof SESSION> }> {
  const l = await libs();
  if (SESSION?.owner === owner) return { l, s: SESSION };
  step('Approve the private balance signature (free)…');
  const msg = l.kp.ed25519DerivationMessage(ownerBytes(l, owner) as Parameters<SprKeypair['ed25519DerivationMessage']>[0]);
  const sigB64 = await Promise.race([
    callitWallet().signBytes!(bytesToB64(msg), owner),
    new Promise<never>((_, rej) => setTimeout(() => rej(new PrivateError('Your wallet didn’t answer. Open it, then try again.', 'sign')), 120_000)),
  ]);
  const seed = b64ToBytes(sigB64);
  await checkDerivationSig(l, owner, msg, seed);
  step('Connecting to Helius Privacy…');
  const c = await client(l);
  const keys = l.spr.LocalKeys.fromDerivationSeed({ solanaPublicKey: l.kit.address(owner), derivationSeed: seed }, c.proofService);
  seed.fill(0);
  SESSION = { owner, client: c, keys, wallet: new l.spr.Wallet({ identity: keys.address() }) };
  return { l, s: SESSION };
}

/** The shielded owner signs the transact digest with the wallet's own key — off-chain, free. */
function ownerSigner(l: Libs, owner: string, step: (m: string) => void) {
  return {
    signingPublicKey: () => l.kp.ShieldedPublicKey.fromEd25519(ownerBytes(l, owner) as never),
    sign: async (message: Uint8Array) => {
      step('Approve the private send signature (free)…');
      const sig = b64ToBytes(await callitWallet().signBytes!(bytesToB64(message), owner));
      if (sig.length !== 64) throw new PrivateError('The wallet returned an unexpected signature.', 'sign');
      step('Signed. Proving privately… keep this tab open (up to a minute)');
      return sig as never;
    },
  };
}

/** User signs a built transaction with their wallet, then it's sent through the RPC proxy. */
async function signAndSend(l: Libs, c: Client, owner: string, tx: unknown, step: (m: string) => void, label: string): Promise<string> {
  step(`${label}… approve in your wallet`);
  const unsigned = l.kit.getBase64EncodedWireTransaction(tx as Parameters<Kit['getBase64EncodedWireTransaction']>[0]);
  const signed = await callitWallet().signTx(unsigned, owner, 'solana:mainnet');
  const sig = await c.solanaRpc
    .sendTransaction(signed as Parameters<Client['solanaRpc']['sendTransaction']>[0], { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3n })
    .send();
  await confirm(c, String(sig), step);
  return String(sig);
}

async function confirm(c: Client, sig: string, step: (m: string) => void): Promise<void> {
  step('Waiting for Solana to confirm…');
  for (let i = 0; i < 45; i++) {
    const st = (await c.solanaRpc.getSignatureStatuses([sig as never]).send()).value[0];
    if (st?.err) throw new PrivateError('The transaction failed on Solana. Nothing moved.', 'confirm', st.err);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new PrivateError('Solana is slow right now. Check your balance before trying again.', 'confirm');
}

/** The SDK error codes under a wrapper like WALLET_SYNC (e.g. ["WALLET_SYNC","INDEXER_HTTP"]). */
const codesOf = (e: unknown): string[] => {
  const x = e as { code?: string; causeCodes?: string[]; cause?: unknown } | null;
  if (!x) return [];
  return [...new Set([x.code, ...(x.causeCodes || [])].filter(Boolean) as string[])];
};

/**
 * Reads the private balance from Helius' indexer. A deposit that just landed can take a few
 * seconds to show up there, and a single slow indexer call shouldn't strand the user, so it
 * retries twice before giving up — with the real cause in the message instead of a bare code.
 */
async function syncW(l: Libs, s: NonNullable<typeof SESSION>): Promise<void> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      await l.spr.syncWallet({ client: s.client, wallet: s.wallet, keys: s.keys, config: {} });
      return;
    } catch (e) {
      last = e;
      console.error('[helius] private balance sync failed', codesOf(e), e);
      if (i < 2) await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    }
  }
  const codes = codesOf(last).join(' → ') || 'unknown';
  throw new PrivateError(`Couldn’t read your private balance from Helius right now (${codes}). Your funds are safe — try again in a minute.`, 'sync', last);
}

export type HeliusBalance = { ui: number; notes: number; registered: boolean };

/** Private (shielded) SOL balance. Asks for the unlock signature the first time. */
export async function privateBalance(owner: string, step: (m: string) => void = () => {}): Promise<HeliusBalance> {
  const { l, s } = await unlock(owner, step);
  step('Checking your private balance…');
  const rec = await l.wl.fetchUserRecord({ rpc: s.client, owner: l.kit.address(owner) });
  if (rec !== undefined) {
    await syncW(l, s);
  }
  const b = s.wallet.balance(l.spr.SOL_MINT);
  return { ui: Number(b.amount) / 1e9, notes: b.utxos.length, registered: rec !== undefined };
}

/** Public SOL balance of the Callit wallet (for the Add funds form). */
export async function walletSol(owner: string): Promise<number> {
  const l = await libs();
  const c = SESSION?.owner === owner ? SESSION.client : await client(l);
  const r = await c.solanaRpc.getBalance(l.kit.address(owner), { commitment: 'confirmed' }).send();
  return Number(r.value) / 1e9;
}

/** The gas wallet that pays withdrawal fees, or null when private sends are paused. */
export async function gasInfo(): Promise<{ address: string } | null> {
  const r = await fetch('/api/privacy/hgas', { cache: 'no-store' }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = (await r.json().catch(() => null)) as { address?: string } | null;
  return j?.address ? { address: j.address } : null;
}

/** Callit's protocol fee on the Helius rail (USD, taken in SOL with the deposit). Null when it's switched off. */
export type HeliusFee = { usd: number; sol: number; lamports: number; treasury: string } | null;
export async function protocolFee(): Promise<HeliusFee> {
  const r = await fetch('/api/privacy/hfee', { cache: 'no-store', headers: await authHdr() }).catch(() => null);
  const j = r && r.ok ? ((await r.json().catch(() => null)) as { treasury?: string | null; usd?: number; lamports?: number } | null) : null;
  if (!j?.treasury || !(Number(j.lamports) > 0)) return null;
  return { usd: Number(j.usd) || 0, sol: Number(j.lamports) / 1e9, lamports: Number(j.lamports), treasury: j.treasury };
}

/** Moves `amount` SOL from the Callit wallet into the private balance. Registers first-time wallets. */
export async function shield(p: { owner: string; amount: number }, step: (m: string) => void): Promise<string> {
  const { l, s } = await unlock(p.owner, step);
  const owner = l.kit.address(p.owner);
  const rec = await l.wl.fetchUserRecord({ rpc: s.client, owner });
  if (rec === undefined) {
    step('First time here: registering your private wallet…');
    const reg = await l.spr.buildRegistrationTransaction({ client: s.client, owner, address: s.keys.address(), payer: owner });
    if (reg) await signAndSend(l, s.client, p.owner, reg, step, 'One-time registration');
  }
  step('Preparing your private deposit…');
  // The protocol fee (when on) rides in the same transaction as the deposit: one approval, and if the
  // deposit fails the fee isn't taken either.
  const fee = await protocolFee();
  let setupInstructions: unknown[] | undefined;
  if (fee) {
    const { getTransferSolInstruction } = await import('@solana-program/system');
    setupInstructions = [getTransferSolInstruction({ source: l.kit.createNoopSigner(owner), destination: l.kit.address(fee.treasury), amount: BigInt(fee.lamports) })];
  }
  const tx = await l.spr.buildDepositTransaction({
    client: s.client,
    feePayer: owner,
    recipient: s.keys.address(),
    amount: BigInt(Math.floor(p.amount * 1e9)),
    ...(setupInstructions ? { setupInstructions: setupInstructions as never } : {}),
  });
  return signAndSend(l, s.client, p.owner, tx, step, 'Adding to your private balance');
}

/**
 * Pays `amount` SOL from the private balance to `to`. The user's wallet signs nothing on-chain:
 * the proof carries the owner's off-chain signature and Callit's gas wallet pays the network fee.
 */
/**
 * Sponsored send (kept for when Helius enables it): Callit's gas wallet pays and the owner approves
 * inside the proof (confidentialEddsa circuit), so the owner's wallet doesn't sign the transaction.
 * Helius has that circuit switched off on mainnet (program error 7083), so it's off by default.
 * Turn on with NEXT_PUBLIC_HELIUS_SPONSORED_SEND=1 once Helius enables it.
 */
const SPONSORED = process.env.NEXT_PUBLIC_HELIUS_SPONSORED_SEND === '1';

export async function sendPrivately(
  p: { owner: string; amount: number; to: string },
  step: (m: string) => void,
): Promise<{ tx: string }> {
  const { l, s } = await unlock(p.owner, step);
  let recipient: ReturnType<Kit['address']>;
  try { recipient = l.kit.address(p.to); } catch { throw new PrivateError('That isn’t a valid Solana address.', 'validate'); }
  const gas = SPONSORED ? await gasInfo() : null;
  if (SPONSORED && !gas) throw new PrivateError('Private sending is paused right now. Your funds are safe in your private balance — try again later.', 'gas');
  step('Syncing your private balance…');
  await syncW(l, s);
  step('Proving privately… keep this tab open (up to a minute)');
  let tx: unknown;
  try {
    tx = await l.spr.buildWithdrawalTransaction({
      client: s.client,
      wallet: s.wallet,
      keys: s.keys,
      // The user's own wallet pays the network fee and signs, like Add funds. No `owner` option: that
      // switches the SDK to the in-proof signature circuit (confidentialEddsa), which Helius has
      // disabled on mainnet (program error 7083 CircuitFeatureDisabled). The standard circuit lists
      // the owner as a transaction signer anyway, so a separate gas wallet would hide nothing.
      feePayer: l.kit.address(gas ? gas.address : p.owner),
      ...(gas ? { owner: ownerSigner(l, p.owner, step) } : {}),
      recipient,
      amount: BigInt(Math.floor(p.amount * 1e9)),
    });
  } catch (e) {
    const codes = codesOf(e);
    const all = [String((e as Error)?.message || ''), ...codes].join(' ');
    console.error('[helius] private send build failed', codes, e);
    if (/TOO_MANY_INPUTS/i.test(all)) {
      throw new PrivateError('Your private balance is split across too many small deposits. Send a smaller amount for now.', 'prove', e);
    }
    if (/INSUFFICIENT_BALANCE/i.test(all)) {
      throw new PrivateError('That’s more than your private balance. Tap Max and try again.', 'prove', e);
    }
    if (/REJECT|DENIED|CANCEL/i.test(all)) {
      throw new PrivateError('Signature cancelled. Nothing moved.', 'sign', e);
    }
    if (/PROVER|ATTEST|TEE|CLIENT_TIMEOUT/i.test(all)) {
      throw new PrivateError(`Helius’ prover didn’t answer (${codes.join(' → ') || 'prover'}). Your private balance is safe — try again in a minute.`, 'prove', e);
    }
    throw new PrivateError(`The private send couldn’t be prepared (${codes.join(' → ') || 'unknown'}). Your private balance is unchanged.`, 'prove', e);
  }
  if (gas) return relaySponsored(l, s, tx, step);
  step('Approve the private send in your wallet…');
  // Helius builds version 1 transactions, which wallet transaction signers can't decode yet
  // ("Reached end of buffer unexpectedly"). A transaction signature is just an ed25519 signature
  // over the message bytes, so the wallet signs those bytes directly (same raw path as the unlock)
  // and we attach the signature. Verified locally before anything is sent.
  let b64: string;
  try {
    const t = tx as { messageBytes: Uint8Array; signatures: Record<string, Uint8Array | null> };
    if (!t?.messageBytes || !t.signatures || !(p.owner in t.signatures)) throw new Error('owner_not_signer');
    const sig = b64ToBytes(await callitWallet().signBytes!(bytesToB64(new Uint8Array(t.messageBytes)), p.owner));
    const { ed25519 } = await import('@noble/curves/ed25519');
    if (sig.length !== 64 || !ed25519.verify(sig, new Uint8Array(t.messageBytes), ownerBytes(l, p.owner), { zip215: false })) {
      throw new Error('signature_mismatch');
    }
    const signed = { ...t, signatures: { ...t.signatures, [p.owner]: sig } };
    b64 = l.kit.getBase64EncodedWireTransaction(signed as unknown as Parameters<Kit['getBase64EncodedWireTransaction']>[0]);
  } catch (e) {
    const m = String((e as Error)?.message || e);
    if (/REJECT|DENIED|CANCEL|declin/i.test(m)) throw new PrivateError('Signature cancelled. Nothing moved.', 'sign', e);
    throw new PrivateError('Your wallet couldn’t sign the private send. Your private balance is unchanged.', 'sign', e);
  }
  step('Sending privately…');
  let sig: string;
  try {
    sig = String(await s.client.solanaRpc
      .sendTransaction(b64 as Parameters<Client['solanaRpc']['sendTransaction']>[0], { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3n })
      .send());
  } catch (e) {
    const all = JSON.stringify((e as { context?: unknown })?.context ?? '') + ' ' + String((e as Error)?.message || '');
    if (/insufficient (funds|lamports)|InsufficientFundsForRent|0x1\b/i.test(all)) {
      throw new PrivateError('Your wallet needs about 0.003 SOL (outside the private balance) to pay the network fee. Add a little SOL, then send again. Your private balance is unchanged.', 'send', e);
    }
    throw new PrivateError('Solana rejected the private send. Your private balance is unchanged.', 'send', e);
  }
  await confirm(s.client, sig, step);
  s.wallet = new l.spr.Wallet({ identity: s.keys.address() }); // next balance read re-syncs clean
  return { tx: sig };
}

/** Sponsored path: the gas relay signs as fee payer and broadcasts. */
async function relaySponsored(l: Libs, s: NonNullable<typeof SESSION>, tx: unknown, step: (m: string) => void): Promise<{ tx: string }> {
  step('Sending privately…');
  const b64 = l.kit.getBase64EncodedWireTransaction(tx as Parameters<Kit['getBase64EncodedWireTransaction']>[0]);
  // Signed-in users only (stops gas-wallet drain by bots); the server verifies and forgets — nothing is logged.
  const token = await callitWallet().token().catch(() => null);
  const r = await fetch('/api/privacy/hgas', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ tx: b64 }),
  });
  const j = (await r.json().catch(() => ({}))) as { tx?: string; error?: string; logs?: string[]; programErr?: unknown };
  if (!r.ok || !j.tx) throw new PrivateError(j.error || 'The private send didn’t go through. Your private balance is unchanged.', 'relay', { status: r.status, programErr: j.programErr, logs: j.logs });
  await confirm(s.client, j.tx, step);
  s.wallet = new l.spr.Wallet({ identity: s.keys.address() });
  return { tx: j.tx };
}

/** Shield, then send straight away (faster, but easier to match by timing). */
export async function shieldAndSend(
  p: { owner: string; amount: number; to: string },
  step: (m: string) => void,
): Promise<{ shieldTx: string; sendTx: string }> {
  const shieldTx = await shield(p, step);
  try {
    step('Waiting for the pool to see your deposit…');
    let bal = 0;
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      bal = (await privateBalance(p.owner, () => {})).ui;
      if (bal >= p.amount * 0.999) break;
    }
    if (bal <= 0) throw new Error('not indexed yet');
    const { tx } = await sendPrivately({ ...p, amount: Math.min(p.amount, bal) }, step);
    return { shieldTx, sendTx: tx };
  } catch (e) {
    throw new PrivateError('Added and safe in your private balance. Send it from Withdraw → Private → 2. Send privately.', 'send', e);
  }
}

/** Forget the private balance key (sign-out or wallet switch). */
export function resetPrivate() {
  SESSION = null;
}

/**
 * Sends a failed private action to the admin error log (tx_errors, action 'private').
 * Every Solana address is scrubbed from the text, so the recipient is never recorded;
 * the owner wallet is kept only so the failure can be matched to the user who hit it.
 */
export function reportPrivateError(e: unknown, owner?: string) {
  const scrub = (v: unknown) => String(v ?? '').replace(/[1-9A-HJ-NP-Za-km-z]{32,88}/g, '…').slice(0, 400);
  const pe = e as { message?: string; stage?: string; raw?: unknown; name?: string };
  const chain: string[] = [];
  let c: unknown = pe?.raw ?? e;
  for (let i = 0; i < 6 && c; i++) {
    const o = c as { message?: string; name?: string; context?: unknown; cause?: unknown };
    chain.push(scrub(`${o?.name || ''} ${o?.message || (typeof c === 'object' ? JSON.stringify(c) : c)}${o?.context ? ' ' + JSON.stringify(o.context) : ''}`));
    c = o?.cause;
  }
  const relay = pe?.raw as { programErr?: unknown; logs?: string[] } | undefined;
  Promise.resolve().then(() => callitWallet().token()).then((token) => fetch('/api/wallet/errors', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({
      action: 'private', wallet: owner, stage: pe?.stage || 'unknown', message: scrub(pe?.message || e),
      raw: { chain, programErr: relay?.programErr ?? null, logs: (relay?.logs || []).map(scrub), variant: (pe?.raw as { variant?: string } | undefined)?.variant ?? null },
    }),
  })).catch(() => {});
}
export const SPONSORED_SEND = SPONSORED;

/** Sends the sign-in token so Premium users get the fee waived. */
async function authHdr(): Promise<Record<string, string>> {
  try { const t = await (window as unknown as { CallitWallet?: { token?: () => Promise<string | null> } }).CallitWallet?.token?.(); return t ? { authorization: `Bearer ${t}` } : {}; } catch { return {}; }
}
