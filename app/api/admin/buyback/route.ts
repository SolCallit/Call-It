import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/db/admin';
import { json } from '@/lib/db/me';
import { buybackEarnedUsd } from '@/lib/fees/buyback';
import { solPrice, walletLamports } from '@/lib/payouts/payout';
import { rpc, isAddress } from '@/lib/solana/rpc';

export const dynamic = 'force-dynamic';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes: Uint8Array) {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex')), s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
const missingTable = (m?: string) => /buyback_fundings/.test(m || '') && /does not exist|schema cache|relation/i.test(m || '');

/**
 * GET /api/admin/buyback: buyback share earned (lifetime), already funded, still owed, and a Solana Pay link
 * the admin opens in the treasury wallet to send what's owed. Callit never holds the treasury key.
 */
export async function GET(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db } = a;
  const wallet = process.env.BUYBACK_WALLET?.trim() || '';
  if (!isAddress(wallet)) return json({ error: 'no_buyback_wallet' }, 400);

  const [earnedUsd, price, lamports, f] = await Promise.all([
    buybackEarnedUsd(db),
    solPrice().catch(() => null),
    walletLamports(wallet).catch(() => 0n),
    db.from('buyback_fundings').select('tx_sig, sol, usd, created_at').order('created_at', { ascending: false }).limit(200),
  ]);
  const migrated = !(f.error && missingTable(f.error.message));
  const fundings = (f.data || []) as { tx_sig: string; sol: number; usd: number | null; created_at: string }[];
  const fundedUsd = fundings.reduce((s, x) => s + (Number(x.usd) || 0), 0);
  const owedUsd = Math.max(0, earnedUsd - fundedUsd);
  const owedSol = price ? Math.floor((owedUsd / price) * 1e6) / 1e6 : null;

  const reference = b58(crypto.getRandomValues(new Uint8Array(32)));
  const pay = owedSol && owedSol >= 0.001
    ? `solana:${wallet}?amount=${owedSol}&reference=${reference}&label=${encodeURIComponent('Callit buyback')}&message=${encodeURIComponent('Buyback share from fees')}`
    : null;

  return json({
    wallet, balanceSol: Number(lamports) / 1e9, price, migrated,
    earnedUsd, fundedUsd, owedUsd, owedSol, reference, pay,
    fundings: fundings.slice(0, 20),
  });
}

/**
 * POST /api/admin/buyback { reference }: finds the transfer made from the Solana Pay link, checks it sent SOL
 * to the buyback wallet, and records it. Safe to call again: each transaction is recorded once.
 */
export async function POST(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const wallet = process.env.BUYBACK_WALLET?.trim() || '';
  const { reference } = (await req.json().catch(() => ({}))) as { reference?: string };
  if (!isAddress(wallet) || !isAddress(reference)) return json({ error: 'bad_request' }, 400);

  const sigs = await rpc<{ signature: string; err: unknown }[]>('getSignaturesForAddress', [reference, { limit: 5, commitment: 'confirmed' }]).catch(() => []);
  const ok = sigs.find((s) => !s.err);
  if (!ok) return json({ found: false });

  const tx = await rpc<any>('getTransaction', [ok.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
  const keys: string[] = (tx?.transaction?.message?.accountKeys || []).map((k: { pubkey?: string } | string) => (typeof k === 'string' ? k : k.pubkey));
  const i = keys.indexOf(wallet);
  if (i < 0 || !tx?.meta) return json({ error: 'not_to_buyback_wallet' }, 400);
  const sol = (Number(tx.meta.postBalances[i]) - Number(tx.meta.preBalances[i])) / 1e9;
  if (!(sol > 0)) return json({ error: 'no_sol_received' }, 400);

  const price = await solPrice().catch(() => null);
  const { error } = await db.from('buyback_fundings').upsert(
    { tx_sig: ok.signature, reference, sol, usd: price ? sol * price : null, created_by: me?.id ?? null },
    { onConflict: 'tx_sig', ignoreDuplicates: true });
  if (error) return json({ error: missingTable(error.message) ? 'run_migration_0031' : 'db_write', detail: error.message }, 500);
  return json({ found: true, tx: ok.signature, sol });
}
