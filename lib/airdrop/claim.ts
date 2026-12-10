import 'server-only';
import type { Pool } from './config';

/** The claim link Streamflow shows after you create an airdrop, one per pool (set in Vercel). */
export const claimUrl = (pool: Pool) => {
  const u = (process.env[`AIRDROP_CLAIM_URL_${pool.toUpperCase()}`] || '').trim();
  return /^https:\/\/([a-z0-9-]+\.)*streamflow\.finance\//i.test(u) ? u : null;
};

