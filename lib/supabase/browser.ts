'use client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '@/lib/config';

let client: SupabaseClient | null = null;
let loading: Promise<SupabaseClient | null> | null = null;

/** True when Realtime is configured (no download needed to know). */
export const supabaseConfigured = () => !!(SUPABASE_URL && SUPABASE_ANON_KEY);

/**
 * Public Supabase client (Realtime for calls). The library is downloaded the first time it's needed,
 * not on page load: it's ~150 KB of the app's first-load code and only voice/video calls use it.
 */
export function loadSupabaseBrowser(): Promise<SupabaseClient | null> {
  if (!supabaseConfigured()) return Promise.resolve(null);
  if (client) return Promise.resolve(client);
  return (loading ||= import('@supabase/supabase-js')
    .then((m) => (client = m.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)))
    .catch(() => { loading = null; return null; }));
}

/** The client if it has already loaded, else null. */
export function supabaseBrowser(): SupabaseClient | null {
  return client;
}
