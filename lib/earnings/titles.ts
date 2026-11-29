import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { moonshotMinMc } from '@/lib/fees/model';

/**
 * Profile titles and call streaks. Display only: nothing here pays or awards points.
 * Every title comes from verified data (calls priced on the rolling-average MC, active invites, creator points),
 * so it can't be bought or faked with likes.
 */
export const TITLES: { key: string; name: string; icon: string; how: string }[] = [
  { key: 'og', name: 'OG', icon: 'crown', how: 'One of the first 100 people on Callit' },
  { key: 'sniper', name: 'Sniper', icon: 'target', how: 'A call that held 2X' },
  { key: 'runner', name: 'Runner', icon: 'up', how: 'A call that held 5X' },
  { key: 'oracle', name: 'Oracle', icon: 'eye', how: 'Five calls that held 10X' },
  { key: 'moonshot', name: 'Moonshot', icon: 'star', how: 'A call that held 100X (token reached $250K MC)' },
  { key: 'onfire', name: 'On Fire', icon: 'sprout', how: 'A 7-day call streak' },
  { key: 'iron', name: 'Iron Caller', icon: 'verified', how: 'A 30-day call streak' },
  { key: 'connector', name: 'Connector', icon: 'people', how: '10 active invites' },
  { key: 'creator', name: 'Creator', icon: 'heart', how: '300 creator points' },
];

const day = (t: number) => Math.floor(t / 864e5);

/** Current and best streak: consecutive UTC days with at least one call. Current counts if the last call was today or yesterday. */
export function streaks(times: number[]): { current: number; best: number } {
  const days = [...new Set(times.map(day))].sort((a, b) => a - b);
  let best = 0, run = 0, prev = NaN;
  for (const d of days) { run = d === prev + 1 ? run + 1 : 1; best = Math.max(best, run); prev = d; }
  const today = day(Date.now());
  const current = days.length && today - days[days.length - 1] <= 1 ? run : 0;
  return { current, best };
}

export async function profileFeats(db: SupabaseClient, profileId: string, createdAt: string) {
  const [{ data: calls }, { count: earlier }, { data: pts }] = await Promise.all([
    db.from('posts').select('created_at, peak_x, entry_mc').eq('profile_id', profileId).eq('kind', 'meme').is('deleted_at', null).limit(5000),
    db.from('profiles').select('id', { count: 'exact', head: true }).lt('created_at', createdAt),
    db.from('points').select('kind, ref, amount').eq('profile_id', profileId).in('kind', ['referral', 'creator']).limit(20000),
  ]);
  const C = (calls || []) as { created_at: string; peak_x: number | null; entry_mc: number | null }[];
  const P = (pts || []) as { kind: string; ref: string; amount: number }[];
  const s = streaks(C.map((c) => Date.parse(c.created_at)));
  const x = (n: number) => C.filter((c) => Number(c.peak_x) >= n);
  const has: Record<string, boolean> = {
    og: earlier != null && earlier < 100,
    sniper: x(2).length > 0,
    runner: x(5).length > 0,
    oracle: x(10).length >= 5,
    moonshot: x(100).some((c) => Number(c.entry_mc || 0) * Number(c.peak_x) >= moonshotMinMc()),
    onfire: s.best >= 7,
    iron: s.best >= 30,
    connector: P.filter((p) => p.ref.startsWith('ri:')).length >= 10,
    creator: P.filter((p) => p.kind === 'creator').reduce((a, p) => a + Number(p.amount), 0) >= 300,
  };
  return { streak: s.current, bestStreak: s.best, titles: TITLES.filter((t) => has[t.key]) };
}
