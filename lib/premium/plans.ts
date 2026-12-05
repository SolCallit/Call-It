/**
 * Callit Premium (Dec 2026). Two tiers, X-style. Paid in SOL or USDC from the user's own wallet to the
 * treasury, verified on-chain, or (once $CALL launches) unlocked by staking $CALL.
 * Prices are defaults; the server can override them with PREMIUM_USD / ULTRAMAX_USD (monthly, USD).
 */
export type Tier = 'premium' | 'ultramax';
export type Plan = 'monthly' | 'yearly';

export const TIER_INFO: Record<Tier, { name: string; short: string; monthly: number }> = {
  premium: { name: 'Premium', short: 'Premium', monthly: 5 },
  ultramax: { name: 'Premium UltraMax', short: 'UltraMax', monthly: 20 },
};
/** Yearly = 10 months' price (2 months free). */
export const PLAN_INFO: Record<Plan, { label: string; days: number; months: number; save?: string }> = {
  monthly: { label: 'Monthly', days: 30, months: 1 },
  yearly: { label: 'Yearly', days: 365, months: 10, save: '2 months free' },
};

/** Staking options, live when $CALL staking opens. Premium lasts as long as the stake stays. */
export const STAKE_OPTIONS: { usd: number; tier: Tier; extra?: string }[] = [
  { usd: 20, tier: 'premium' },
  { usd: 200, tier: 'ultramax' },
  { usd: 1000, tier: 'ultramax', extra: 'Callit also covers the network fee on your private sends' },
];

/** What each tier gets. `soon` = shown as coming, not live yet. Only list what's true. */
export const BENEFITS: { tier: Tier; icon: string; title: string; text: string; soon?: boolean }[] = [
  { tier: 'premium', icon: 'verified', title: 'Blue check', text: 'On your profile, calls and replies.' },
  { tier: 'premium', icon: 'wallet', title: '30% cashback tier', text: 'Unlocks 30% cashback once you reach 30,000 season points.' },
  { tier: 'premium', icon: 'shield', title: 'No Callit fee on private withdraw', text: 'Hide where your winnings go without paying Callit for it.' },
  { tier: 'premium', icon: 'assistant', title: 'SI Assistant first', text: 'First access when the SI Assistant opens.', soon: true },
  { tier: 'ultramax', icon: 'wallet', title: '50% cashback tier', text: 'Unlocks the top 50% cashback once you reach 50,000 season points.' },
  { tier: 'ultramax', icon: 'assistant', title: 'All three SI agents', text: 'Trading, transacting and research agents when SI opens.', soon: true },
  { tier: 'ultramax', icon: 'promote', title: 'Top boost for your calls', text: 'Your calls get pushed first in For you and Community.', soon: true },
];

export const priceUsd = (tier: Tier, plan: Plan, monthly?: Partial<Record<Tier, number>>) =>
  +(((monthly?.[tier] ?? TIER_INFO[tier].monthly) * PLAN_INFO[plan].months)).toFixed(2);
