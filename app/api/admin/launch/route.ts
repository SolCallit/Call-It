import { NextResponse } from 'next/server';
import { PublicKey } from '@solana/web3.js';
import { requireAdmin } from '@/lib/db/admin';
import { json } from '@/lib/db/me';
import * as L from '@/lib/launch/dbc';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/admin/launch  (admins only) — the CTEST mainnet launch test, signed from the admin's phone wallet.
 *  { step:'plan' }                                   numbers, no transaction
 *  { step:'launch'|'buy'|'fill'|'graduate'|'claim'|'fees', owner, state, sol? }  → { txs:[{label,tx}], state? }
 *  { step:'status'|'check', owner?, state }          read-only
 *  { step:'send', tx }                               send a wallet-signed transaction → { sig }
 * The server never holds the wallet's key: it only adds signatures for one-time keys it just generated.
 */
export async function POST(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const b = (await req.json().catch(() => ({}))) as { step?: string; owner?: string; state?: L.LState; sol?: number; tx?: string };
  const pk = (v: unknown) => { try { return new PublicKey(String(v)); } catch { return null; } };
  const owner = pk(b.owner), s = b.state || {};
  const treasury = pk(process.env.TREASURY_WALLET) || owner;
  try {
    switch (b.step) {
      case 'plan': return json(L.plan());
      case 'send': if (typeof b.tx !== 'string' || b.tx.length > 4000) return json({ error: 'Bad transaction' }, 400); return json({ sig: await L.send(b.tx) });
      case 'status': return json(await L.status(s, owner || undefined));
      case 'check': return json(await L.check(s));
    }
    if (!owner) return json({ error: 'Connect the wallet that signs the launch' }, 400);
    switch (b.step) {
      case 'launch': return json(await L.launch(owner, treasury!));
      case 'buy': return json(await L.buy(owner, s, Number(b.sol)));
      case 'fill': return json(await L.fill(owner, s));
      case 'graduate': return json(await L.graduate(owner, s));
      case 'claim': return json(await L.claim(owner, s));
      case 'fees': return json(await L.fees(owner, s, treasury!));
    }
    return json({ error: 'Unknown step' }, 400);
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    console.error('[launch]', b.step, m);
    return json({ error: m.slice(0, 400) }, 500);
  }
}
