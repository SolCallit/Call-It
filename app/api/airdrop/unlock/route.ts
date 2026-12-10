import { NextResponse } from 'next/server';
import { dbOrNull } from '@/lib/db/me';
import { unlockState, STEPS, AIRDROP_PCT, BACKSTOP_DAYS, BACKSTOP_SPREAD } from '@/lib/airdrop/unlock';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/airdrop/unlock: the Grow to Unlock meter (7-day average market cap, steps reached, backstop). */
export async function GET() {
  try {
    const s = await unlockState(dbOrNull());
    return NextResponse.json({ ...s, rules: { steps: STEPS, airdropPct: AIRDROP_PCT, backstopDays: BACKSTOP_DAYS, backstopSpread: BACKSTOP_SPREAD } },
      { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } });
  } catch {
    return NextResponse.json({ error: 'Couldn’t load the unlock meter.' }, { status: 500 });
  }
}
