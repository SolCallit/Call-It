import 'server-only';
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { PrivyUserSummary } from '@/lib/auth/privy-server';

/**
 * Anti-farming rules.
 * - Users report. Callit never opens a case on its own suspicion.
 * - A case opens once CASE_MIN_REPORTERS different accounts, each at least REPORTER_MIN_AGE_DAYS old, have reported.
 *   Stops a rival's community mass-reporting with fresh accounts.
 * - An admin checks the evidence and decides. Guilty = blocked; record frozen and public.
 * - Blocked users can start over, but not with the same Privy login, wallet, email or X account.
 */
export const CASE_MIN_REPORTERS = Number(process.env.FARM_CASE_MIN_REPORTERS) || 3;
export const REPORTER_MIN_AGE_DAYS = Number(process.env.FARM_REPORTER_MIN_AGE_DAYS) || 7;
export const REPORTS_PER_DAY = 5;

// Alt accounts are allowed (testing, friends sharing a device), so they're not a farming reason.
export const FARM_REASONS = ['dumped_on_followers', 'coordinated_pump', 'fake_engagement', 'other'] as const;
export type FarmReason = (typeof FARM_REASONS)[number];

export type IdKind = 'privy' | 'wallet' | 'email' | 'x';

/** Identities are stored hashed: the table proves a match without keeping emails or handles in clear. */
export const idHash = (kind: IdKind, value: string) =>
  createHash('sha256').update(`callit-ban:${process.env.FARM_ID_SALT || ''}:${kind}:${value.trim().toLowerCase()}`).digest('hex');

/** Every identity a Privy user signs in with. */
export function identitiesOf(privyId: string, info: PrivyUserSummary): { kind: IdKind; value: string }[] {
  const out: { kind: IdKind; value: string }[] = [{ kind: 'privy', value: privyId }];
  const wallets = new Set([...(info.solanaWallets || []), ...(info.solanaWallet ? [info.solanaWallet] : [])]);
  wallets.forEach((w) => out.push({ kind: 'wallet', value: w }));
  if (info.email) out.push({ kind: 'email', value: info.email });
  if (info.xUsername) out.push({ kind: 'x', value: info.xUsername });
  return out;
}

/** True when any of these identities belongs to a blocked account. Fails open if the table isn't there yet. */
export async function identityBanned(db: SupabaseClient, ids: { kind: IdKind; value: string }[]): Promise<boolean> {
  if (!ids.length) return false;
  const { data, error } = await db.from('banned_identities').select('id').in('value_hash', ids.map((i) => idHash(i.kind, i.value))).limit(1);
  if (error) return false;
  return !!(data && data.length);
}
