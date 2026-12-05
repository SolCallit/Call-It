/**
 * What each tier can do (Dec 2026). One place for every Premium limit, shared by server and client.
 * Free keeps everything that earns: calls, payouts, points, Callerboard, referrals, check-in, quests.
 * Premium buys comfort, speed and status, never a better rank.
 */
export type PerkTier = 'free' | 'premium' | 'ultramax';

export const PERKS: Record<PerkTier, {
  wallets: number; callerBells: number; tokenBells: number; bio: number; postLen: number;
  feeBps: number | null; liveSpeed: number; streakShield: boolean; pinnedCall: boolean; wallpapers: boolean; priority: number;
}> = {
  // feeBps null = the standard live fee. liveSpeed divides chart and trade refresh times.
  // Everyone can pin a post and write long posts (4,000 characters, X-style); Premium writes up to 25,000.
  free: { wallets: 3, callerBells: 5, tokenBells: 20, bio: 160, postLen: 4000, feeBps: null, liveSpeed: 1, streakShield: false, pinnedCall: true, wallpapers: false, priority: 0 },
  premium: { wallets: 50, callerBells: 50, tokenBells: 100, bio: 320, postLen: 25000, feeBps: 80, liveSpeed: 2.5, streakShield: true, pinnedCall: true, wallpapers: true, priority: 1 },
  ultramax: { wallets: 500, callerBells: 500, tokenBells: 500, bio: 500, postLen: 25000, feeBps: 60, liveSpeed: 2.5, streakShield: true, pinnedCall: true, wallpapers: true, priority: 2 },
};

export const perkTier = (t: string | null | undefined): PerkTier => (t === 'premium' || t === 'ultramax' ? t : 'free');
export const perksOf = (t: string | null | undefined) => PERKS[perkTier(t)];

/** Swap fee for a tier, never above the live standard fee (0 stays 0 when the referral isn't set up). */
export function feeBpsFor(tier: string | null | undefined, liveBps: number): number {
  const p = perksOf(tier).feeBps;
  if (!liveBps) return 0;
  return p == null ? liveBps : Math.min(liveBps, p);
}
