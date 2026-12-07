/**
 * Callit fee model (tune before $CALL launches).
 *
 * The swap fee is Jupiter's referral fee: it lands in Callit's referral account and
 * Jupiter keeps 20% of it. Callit's 80% is then split into buckets by trade type:
 *  - call: a BUY that came from a call's Buy button, where the caller bought in
 *  - buy:  any other buy
 *  - sell: every sell. Sell fees never go to callers, referrers or cashback.
 * Shares are percentages of Callit's 80%; each column adds up to 100.
 */
export const FEE_BPS_STANDARD = 100; // 1.00%
export const FEE_BPS_PREMIUM = 80;   // 0.80% Premium (UltraMax 0.60%): see lib/premium/perks
export const JUP_CUT = 0.2;          // Jupiter keeps 20% of referral fees

export type Bucket = 'caller' | 'referrer' | 'cashback' | 'buyback' | 'treasury';
export type Mode = 'call' | 'buy' | 'sell';

export const BUCKETS: { key: Bucket; label: string; call: number; buy: number; sell: number; note: string }[] = [
  { key: 'caller',   label: 'Callers',           call: 20, buy: 0,  sell: 0,  note: 'Buys from a call, once it holds 2X. Bought in: 20% up to 30%, plus up to +20% hold bonus after target (max 50%). No buy: 5%' },
  { key: 'referrer', label: 'Referrals',         call: 10, buy: 10, sell: 0,  note: 'Whoever invited the buyer, on every verified buy they make' },
  { key: 'cashback', label: 'Trader cashback',   call: 10, buy: 10, sell: 0,  note: 'Back to the buyer, from the moment they qualify: 10% at 5,000 season points (everyone), 30% at 15,000 (Premium or a season top caller), 50% at 30,000 ($CALL stakers or Premium UltraMax). 25% max on buys through a call. Extra above 10% comes out of Treasury' },
  { key: 'buyback',  label: 'Buyback & burn',    call: 15, buy: 20, sell: 30, note: '$CALL bought and burned after launch' },
  { key: 'treasury', label: 'Treasury & growth', call: 45, buy: 60, sell: 70, note: 'Team, infra, product expansion. Hold bonuses come out of this slice on call buys' },
];

/**
 * Caller pay. Nothing is paid until the call holds 2X on its rolling-average MC (a wick doesn't count).
 * - Bought in and held to target: 20% base, +2.5 points per doubling reached, capped at 30%.
 * - Didn't buy, or sold before the target: a flat 5%.
 * Whatever a caller doesn't take stays in Treasury & growth.
 */
export const CALLER_MIN_X = 2;
export const CALLER_BASE = 20, CALLER_STEP = 2.5, CALLER_CAP = 30;
export const CALLER_NOBUY = 5;

/**
 * Hold bonus: after the call hits its target the base share is paid at once. If the caller keeps holding,
 * a bonus of up to HOLD.maxPct builds on ALL the buy fees the call brought in (before and after target).
 * - It only builds while the caller's position is worth HOLD.minUsd+ (buy $50+ and it counts from target;
 *   buy less and it starts once the bag grows past $50).
 * - Each minute counts in full only if they still hold their whole bag and the token is still at/above target
 *   (rolling-average MC, wick-proof). Partial sells or a bleeding token slow it down.
 * - Full bonus after HOLD.fullMin of such holding. Selling out (or HOLD.windowDays after target) locks it in
 *   and it's paid like any other earning. Max total: CALLER_CAP + HOLD.maxPct = 50%.
 * Callers who didn't buy, or sold before their target, get no hold bonus.
 */
export const HOLD = {
  maxPct: 20,
  minUsd: 50,
  fullMin: 72 * 60,
  windowDays: 7,
  sampleMin: 5,
};
export const holdOn = () => process.env.HOLD_BONUS !== '0';

/**
 * Follower health: a caller only earns on a follower's buy once that follower is in profit.
 * Every buy through a call stores the call's rolling-average X at that moment (transactions.call_x).
 * From FOLLOWER.minMin after the buy, the first time the call's rolling-average X is at or above that
 * snapshot, the buy pays the caller (and counts toward the hold bonus). Never back in profit, never paid:
 * the fee stays in Treasury & growth. Stops callers getting paid for shilling followers into the top.
 * Buys without a snapshot (before migration 0028) keep the old rule. FOLLOWER_HEALTH=0 switches it off.
 */
export const FOLLOWER = { minMin: 60 };
// One switch for payouts AND the docs copy: NEXT_PUBLIC_FOLLOWER_HEALTH=0 turns it off (set in Vercel, redeploy).
// Off at launch (Dec 2026) so early callers aren't held back; flip to 1 to switch the protection back on.
export const followerOn = () => process.env.FOLLOWER_HEALTH !== '0' && process.env.NEXT_PUBLIC_FOLLOWER_HEALTH !== '0';
export function followerInProfit(callX: number | null | undefined, xNow: number | null | undefined, boughtAt: string | number): boolean {
  if (!followerOn()) return true;
  const cx = Number(callX);
  if (!(cx > 0)) return true; // no snapshot: old rule
  if (Date.now() - new Date(boughtAt).getTime() < FOLLOWER.minMin * 60_000) return false;
  return Number(xNow) >= cx;
}
export const holdPct = (heldMin: number) => +(HOLD.maxPct * Math.min(1, Math.max(0, heldMin) / HOLD.fullMin)).toFixed(2);
export function callerShare(xReached: number, boughtIn = true): number {
  if (!(xReached >= CALLER_MIN_X)) return 0;
  if (!boughtIn) return CALLER_NOBUY;
  return Math.min(CALLER_CAP, CALLER_BASE + CALLER_STEP * Math.floor(Math.log2(xReached)));
}

/** Buyer cashback: % of Callit's fee (after Jupiter's cut) on every buy, paid once the buyer has CASHBACK_MIN_POINTS. */
export const CASHBACK_PCT = BUCKETS.find((b) => b.key === 'cashback')!.buy;

/**
 * Cashback tiers by SEASON points, each with who can reach it (Dec 2026):
 *  - 5,000 points: 10% for everyone
 *  - 15,000 points: 30% for Premium (any tier) or a season top caller
 *  - 30,000 points: 50% for $CALL stakers or Premium UltraMax
 * Points only set the %; the money is always a share of the fees the buyer's own buys paid.
 * Someone above a tier they aren't eligible for gets the best tier they are eligible for.
 * Forward only: cashback is credited on buys made while you qualify. Buys before that earn nothing.
 * Budget: on a normal buy Callit's slice is referral 10 + buyback 20 + treasury 60, so 50% cashback fits.
 * On a buy through a call the caller can take up to 50% and buyback 15 + referral 10, so cashback there is
 * capped at CASHBACK_CALL_CAP (25%): Callit never pays out more than the fee it took.
 */
export type CashbackElig = { premium?: boolean; ultramax?: boolean; staker?: boolean; topCaller?: boolean };
export type CashbackTier = { pts: number; pct: number; who: 'all' | 'premium' | 'ultramax'; label: string };
export const CASHBACK_TIERS: CashbackTier[] = [
  { pts: 30000, pct: 50, who: 'ultramax', label: '$CALL stakers or Premium UltraMax' },
  { pts: 15000, pct: 30, who: 'premium', label: 'Premium or a season top caller' },
  { pts: 5000, pct: 10, who: 'all', label: 'Everyone' },
];
/** How many callers at the top of the season Callerboard count as "top callers" for the 30% tier. */
export const TOP_CALLERS = () => num(process.env.CASHBACK_TOP_CALLERS, 10);
export const CASHBACK_CALL_CAP = 25;
const tierOpen = (t: CashbackTier, e: CashbackElig) =>
  t.who === 'all' || (t.who === 'premium' && !!(e.premium || e.ultramax || e.topCaller || e.staker)) || (t.who === 'ultramax' && !!(e.ultramax || e.staker));
/** The cashback % for a buy right now. 0 = doesn't qualify yet (nothing is credited). */
export function cashbackPct(seasonPts: number, viaCall: boolean, elig: CashbackElig = {}): number {
  const t = CASHBACK_TIERS.find((x) => seasonPts >= x.pts && tierOpen(x, elig));
  const pct = t ? t.pct : 0;
  return viaCall ? Math.min(pct, CASHBACK_CALL_CAP) : pct;
}

/** Season: points count toward cashback tiers and the season boards from SEASON_START (ISO date). Unset = all time. */
export function seasonStart(): Date {
  const d = Date.parse(process.env.SEASON_START || '');
  return Number.isFinite(d) ? new Date(d) : new Date(0);
}

/**
 * Referrals. Every user's link is callit.buzz/?ref=<handle>; the invite sticks only on a brand-new account.
 * - Fee share: the inviter earns REFERRAL_PCT of Callit's fee on every verified buy their invitee makes, for good.
 * - Points: +REFERRAL.activePts per ACTIVE invite (the invitee made a verified trade worth REFERRAL.activateUsd+).
 *   Sign-ups alone count for nothing, so bot accounts can't farm points.
 * - Daily bonus: active invites on one UTC day unlock each tier once: 10 → +25, 25 → +75, 50 → +200, 100 → +500.
 */
export const REFERRAL_PCT = BUCKETS.find((b) => b.key === 'referrer')!.buy;
export const REFERRAL = {
  activePts: 10,
  activateUsd: () => num(process.env.REF_ACTIVATE_USD, 5),
  dayBonus: [ { n: 10, pts: 25 }, { n: 25, pts: 75 }, { n: 50, pts: 200 }, { n: 100, pts: 500 } ],
};
export const referralOn = () => process.env.REFERRALS !== '0';

/**
 * Creators (viral posts). Creator points are their OWN tally: they never count toward cashback tiers, the
 * points board or caller rewards, and only creator points earn creator rewards. Stricter than callers:
 * - only regular posts (not calls), from the last CREATOR.windowDays
 * - only engagement from REAL accounts: 3+ days old with a call or a verified trade, never the author
 * - a post earns nothing until CREATOR.minReal different real accounts engaged with it
 * - like 1 · reply 2 · repost or quote 3 · capped at CREATOR.perPostCap per post
 * Rewards come from a small fixed season pool set by the team (smaller than caller and cashback payouts).
 * CREATOR_POINTS=0 switches tracking off.
 */
export const CREATOR = { windowDays: 7, minReal: 10, realMinAgeDays: 3, like: 1, reply: 2, repost: 3, perPostCap: 300 };
export const creatorOn = () => process.env.CREATOR_POINTS !== '0';
// 1,000 points = $1,000 traded at 10 pts per $10 (was 100 at the old 1-per-$10 rate: same unlock, new scale).
export const cashbackMinPoints = () => num(process.env.CASHBACK_MIN_POINTS, 5000);

/**
 * Points (server side, from verified facts only, so they can back real rewards):
 * - trading: 10 points for every $10 of verified volume through Callit (buys and sells), up to 10,000 per trade
 * - call points only when the caller bought into their own call (Dec 2026), each step paid once and they add up:
 *   2X +100 · 5X +300 · 10X +500 · 25X +1,000 · 50X +2,500 · 100X +5,000 · 1,000X +25,000. No target bonus.
 * Fees make wash trading cost more than it earns back (cashback is a slice of the fee you paid).
 */
export const POINTS = { perUsd: 1, perTradeCap: 10000, qualified: 100 };

/**
 * Daily check-in + daily quests (Dec 2026). UTC days.
 * Check-in: day N of a 7-day run pays N × 5 (5, 10 … 35 = 140 a week); miss a day and it starts over at day 1,
 * finish day 7 and the next run starts at day 1. Quests are checked against verified actions that day.
 * Neither counts toward the Callerboard rank (showing up shouldn't outrank calling), but both count as season points.
 * CHECKIN_NEEDS_TRADE=0 lets accounts check in before their first $5 trade (on by default: stops empty alt farms).
 */
export const DAILY = {
  base: () => Math.max(1, Math.round(num(process.env.CHECKIN_BASE_POINTS, 5))),
  days: 7,
  needsTrade: () => process.env.CHECKIN_NEEDS_TRADE !== '0',
  activateUsd: 5,
  quests: [
    { id: 'trade', title: 'Trade $5 or more on Callit', pts: 15, icon: 'swap' },
    { id: 'buycall', title: 'Buy someone’s call', pts: 15, icon: 'market' },
    { id: 'call', title: 'Make a call and buy into it', pts: 20, icon: 'target' },
  ] as { id: 'trade' | 'buycall' | 'call'; title: string; pts: number; icon: string }[],
};

/** Points for a piece of tester feedback an admin marks as valid (FEEDBACK_POINTS, default 25). One award per report. */
export const feedbackPoints = () => Math.max(0, Math.round(num(process.env.FEEDBACK_POINTS, 25)));

/**
 * Milestone points on top of the 2X step: a call earns each once, as its rolling-average X (peak_x, wick-proof)
 * climbs. Only callers who bought in. Running totals: 2X = 100, 5X = 400, 10X = 900, 25X = 1,900,
 * 50X = 4,400, 100X = 9,400, 1,000X = 34,400. Points convert from a fixed season pool, so a huge runner
 * takes a bigger slice of that pool but never costs Callit more.
 * Tiers from 25X up also need the token's rolling-average MC to reach MOONSHOT_MIN_MC, so a caller
 * can't farm them by pumping a dust-cap token they launched.
 */
export const MILESTONES: { x: number; pts: number }[] = [
  { x: 5, pts: 300 },
  { x: 10, pts: 500 },
  { x: 25, pts: 1000 },
  { x: 50, pts: 2500 },
  { x: 100, pts: 5000 },
  { x: 1000, pts: 25000 },
];
export const MOONSHOT_FROM_X = 25;
export const moonshotMinMc = () => num(process.env.MOONSHOT_MIN_MC, 250_000);

/** Claim limits (USD). Payouts stay off until PAYOUTS_ON=1 and a payout wallet is set. */
export const PAYOUT = {
  minUsd: () => num(process.env.PAYOUT_MIN_USD, 1),
  // No caps by default: callers are paid whatever they earned, 24/7. The payout wallet's balance is the
  // real limit, and the admin pause switch stops everything at once. Set these only as an emergency brake.
  maxPerClaimUsd: () => num(process.env.PAYOUT_MAX_CLAIM_USD, Infinity),
  dailyCapUsd: () => num(process.env.PAYOUT_DAILY_CAP_USD, Infinity),
};
const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** Splits Callit's fee (after Jupiter's cut) into buckets. */
export function split(feeUsd: number, mode: Mode): Record<Bucket, number> {
  const out = {} as Record<Bucket, number>;
  for (const b of BUCKETS) out[b.key] = (feeUsd * b[mode]) / 100;
  return out;
}

/** The fee rate Callit is actually charging right now (0 until the Jupiter referral account is set). */
export function liveFeeBps(): number {
  const bps = Number(process.env.JUPITER_REFERRAL_FEE_BPS);
  return process.env.JUPITER_REFERRAL_ACCOUNT && Number.isFinite(bps) && bps > 0 ? bps : 0;
}
