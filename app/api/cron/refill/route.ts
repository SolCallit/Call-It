import { json } from '@/lib/db/me';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { runRefill } from '@/lib/payouts/refill';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET /api/cron/refill — hourly (vercel.json). Claims Callit's Jupiter referral fees into the payout wallet,
 * swaps them to SOL and sends everything above what users are owed (+ PAYOUT_FLOAT_USD) to TREASURY_WALLET.
 * Off unless AUTO_REFILL=1. Authorization: Bearer <CRON_SECRET>.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const given = (req.headers.get('authorization') || '').replace(/^Bearer /, '') || req.headers.get('x-cron-secret') || '';
  if (!secret || given !== secret) return json({ error: 'unauthorized' }, 401);
  if (process.env.AUTO_REFILL !== '1') return json({ ok: true, skipped: 'AUTO_REFILL is not 1' });
  const db = supabaseAdmin();
  if (!db) return json({ ok: false, error: 'no_db' }, 500);
  return json(await runRefill(db));
}
