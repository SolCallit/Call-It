import 'server-only';

/**
 * Gas sponsor for Helius Privacy Rings withdrawals.
 *
 * A private send must not be paid for by the user's wallet — the fee payer is public, so that
 * would link them to the withdrawal and undo the privacy. Instead the browser builds and proves
 * the withdrawal with Callit's gas wallet as fee payer (the user authorizes inside the proof,
 * off-chain), and this module signs as fee payer and broadcasts.
 *
 * The gas wallet can't be drained into someone's pocket, because a transaction is signed only when
 *  - its fee payer is the gas wallet, and
 *  - every instruction is ComputeBudget, or the shielded-pool program's `transact` (tag 16).
 * `transact` spends only shielded notes the prover proved the sender owns; `deposit` (tag 15),
 * System transfers and every other program are refused, so the gas wallet only ever pays fees.
 * Keep it a fresh wallet holding a little SOL (0.05 or so) all the same.
 *
 * HELIUS_GAS_WALLET_SECRET: base58 like Phantom's export, or a [12,34,...] CLI keypair array.
 * Unset = private sends on the Helius rail are disabled (the client shows them as paused).
 */

import { NextResponse } from 'next/server';
import {
  createKeyPairSignerFromBytes,
  getBase58Encoder,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  partiallySignTransaction,
  type KeyPairSigner,
  type Transaction,
} from '@solana/kit';
import { rpcUrl } from '@/lib/solana/rpc';

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const TRANSACT_TAG = 16; // InstructionTag.transact in @heliuslabs/spr
const MAX_CU = 1_400_000;          // Solana's per-transaction max
const MAX_CU_PRICE = 2_000_000n;   // micro-lamports per CU: at most ~0.0028 SOL priority fee per relay
const MAX_PRIORITY_LAMPORTS = 3_000_000n; // v1 transactions state the priority fee in lamports: same ~0.003 SOL ceiling
const MAX_LOADED_DATA = 64 * 1024 * 1024; // the SDK sets 64 MiB; anything bigger is refused
const MIN_GAS_LAMPORTS = 2_000_000; // ~0.002 SOL: network fee + spent-note rent for one send, plus the wallet's own rent floor

/** ComputeBudget instructions we'll pay for: limit, price and heap size only, with caps. */
function budgetOk(raw?: ArrayLike<number>): boolean {
  if (!raw || raw.length < 1) return false;
  const data = Uint8Array.from(raw);
  const dv = new DataView(data.buffer);
  switch (data[0]) {
    case 1: return data.length === 5 && dv.getUint32(1, true) <= 256 * 1024;   // RequestHeapFrame
    case 2: return data.length === 5 && dv.getUint32(1, true) <= MAX_CU;       // SetComputeUnitLimit
    case 3: return data.length === 9 && dv.getBigUint64(1, true) <= MAX_CU_PRICE; // SetComputeUnitPrice
    case 4: return data.length === 5;                                         // SetLoadedAccountsDataSizeLimit
    default: return false;
  }
}

let signerP: Promise<KeyPairSigner | null> | null = null;
function gasSigner(): Promise<KeyPairSigner | null> {
  if (signerP) return signerP;
  signerP = (async () => {
    const raw = (process.env.HELIUS_GAS_WALLET_SECRET || '').trim().replace(/^["']|["']$/g, '');
    if (!raw) return null;
    try {
      const bytes = raw.startsWith('[') ? new Uint8Array(JSON.parse(raw) as number[]) : new Uint8Array(getBase58Encoder().encode(raw));
      if (bytes.length !== 64) return null;
      return await createKeyPairSignerFromBytes(bytes);
    } catch {
      return null;
    }
  })();
  return signerP;
}

/** The gas wallet's public address (the fee payer the client builds against), or null when unset. */
export async function gasAddress(): Promise<string | null> {
  const s = await gasSigner();
  return s ? String(s.address) : null;
}

const err = (message: string, status: number) => NextResponse.json({ error: message }, { status });

async function shieldedPoolProgramId(): Promise<string> {
  const { SHIELDED_POOL_PROGRAM_ID } = await import('@heliuslabs/spr/interface');
  return String(SHIELDED_POOL_PROGRAM_ID);
}

/** Validates, signs as fee payer, and broadcasts a proved shielded-pool withdrawal. */
export async function relayWithdrawal(txB64: string): Promise<NextResponse> {
  const signer = await gasSigner();
  if (!signer) return err('Private sending is paused right now.', 503);

  let tx: Transaction;
  let message: ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>;
  try {
    tx = getTransactionDecoder().decode(new Uint8Array(getBase64Encoder().encode(txB64)));
    message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  } catch {
    return err('invalid_tx', 400);
  }

  const accounts = message.staticAccounts.map(String);
  if (accounts[0] !== String(signer.address)) return err('wrong_fee_payer', 400);
  // The Helius SDK builds version 1 transactions: instructions come as headers + payloads and the
  // compute limit / priority fee sit in the message config instead of ComputeBudget instructions.
  // Legacy and v0 messages carry a plain instruction list. Normalise both to {program index, data}.
  type Ix = { programAddressIndex: number; data?: ArrayLike<number> };
  const m = message as unknown as {
    version?: number | string;
    instructions?: Ix[];
    instructionHeaders?: { programAccountIndex: number }[];
    instructionPayloads?: { instructionData?: ArrayLike<number> }[];
    configValues?: { kind: string; value: number | bigint }[];
  };
  let instructions: Ix[] | null = null;
  if (Array.isArray(m.instructions)) {
    instructions = m.instructions;
  } else if (Array.isArray(m.instructionHeaders) && Array.isArray(m.instructionPayloads) && m.instructionHeaders.length === m.instructionPayloads.length) {
    instructions = m.instructionHeaders.map((h, i) => ({ programAddressIndex: h.programAccountIndex, data: m.instructionPayloads![i]?.instructionData }));
    // v1 config: the only u64 is the priority fee (lamports); u32s are the compute-unit and loaded-data limits.
    for (const c of m.configValues || []) {
      const v = BigInt(c.value);
      if (c.kind === 'u64' && v > MAX_PRIORITY_LAMPORTS) return err('fee_too_high', 400);
      if (c.kind === 'u32' && v > BigInt(MAX_LOADED_DATA)) return err('fee_too_high', 400);
      if (c.kind !== 'u64' && c.kind !== 'u32') return err('invalid_tx', 400);
    }
  }
  if (!instructions || instructions.length === 0) {
    console.warn('[privacy/hgas] unreadable message', m.version, Object.keys(message as object).join(','));
    return err('invalid_tx', 400);
  }

  const pool = await shieldedPoolProgramId();
  for (const ix of instructions) {
    const program = accounts[ix.programAddressIndex];
    if (program === COMPUTE_BUDGET) {
      // The gas wallet pays these fees: refuse a priority fee or compute limit big enough to drain it.
      if (!budgetOk(ix.data)) return err('fee_too_high', 400);
      continue;
    }
    const tag = ix.data && ix.data.length > 0 ? ix.data[0] : -1;
    if (program === pool && tag === TRANSACT_TAG) continue;
    return err('not_allowed', 400);
  }

  // An empty gas wallet fails deep inside the program with an unreadable code. Check first and say so.
  try {
    const br = await fetch(rpcUrl(), {
      method: 'POST', headers: { 'content-type': 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [String(signer.address), { commitment: 'confirmed' }] }),
    });
    const bj = (await br.json().catch(() => null)) as { result?: { value?: number } } | null;
    const lamports = Number(bj?.result?.value ?? NaN);
    if (Number.isFinite(lamports) && lamports < MIN_GAS_LAMPORTS) {
      console.warn('[privacy/hgas] gas wallet low', lamports);
      return err('Private sending is paused for a moment while the network-fee wallet refills. Your private balance is safe — try again shortly.', 503);
    }
  } catch { /* balance check is best effort; the send below still reports its own error */ }

  try {
    const signed = await partiallySignTransaction([signer.keyPair], tx);
    const wire = getBase64EncodedWireTransaction(signed);
    const r = await fetch(rpcUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'sendTransaction',
        params: [wire, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 }],
      }),
    });
    const j = (await r.json().catch(() => null)) as { result?: string; error?: { message?: string; data?: { logs?: string[]; err?: unknown } } } | null;
    if (!j?.result) {
      // Keep the program's own error lines (addresses scrubbed: who sends where is never logged) so failures can be diagnosed.
      const logs = (j?.error?.data?.logs || [])
        .map((l) => l.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, '…').slice(0, 200)).slice(-14);
      console.warn('[privacy/hgas] rejected', (j?.error?.message || '').replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, '…').slice(0, 200), JSON.stringify(j?.error?.data?.err ?? null).slice(0, 200), logs);
      return NextResponse.json({
        error: j?.error?.message || 'Solana rejected the transaction. Your private balance is unchanged.',
        programErr: j?.error?.data?.err ?? null, logs,
      }, { status: 502 });
    }
    return NextResponse.json({ tx: j.result }, { headers: { 'cache-control': 'no-store' } });
  } catch {
    return err('Solana RPC is unreachable right now.', 502);
  }
}
