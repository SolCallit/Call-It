import { adminHandles } from '@/lib/db/admin';
import { NextResponse } from 'next/server';
import { timed, mark } from '@/lib/obs/timing';
import { verifyPrivyToken, getPrivyUser } from '@/lib/auth/privy-server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { toHandle } from '@/lib/auth/handle';
import type { CallitProfile } from '@/lib/auth/types';
import { welcomeNewUser } from '@/lib/notify/welcome';
import { referralOn } from '@/lib/fees/model';
import { identitiesOf, identityBanned } from '@/lib/moderation/farming';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Called by the client right after Privy sign-in.
 * Verifies the Privy token, then creates or refreshes the user's Callit profile.
 */
export const POST = timed('session', async (req: Request) => {
  const privyId = await verifyPrivyToken(req);
  if (!privyId) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  mark('auth');

  const info = await getPrivyUser(privyId);
  mark('privy_user');
  const db = supabaseAdmin();

  // A signed-in user must never be locked out because the database is missing or failing.
  // They get a derived profile; it just isn't saved until the database is healthy.
  const fallback = (reason: string) => {
    console.error('[session] serving unsaved profile:', reason);
    const p: CallitProfile = {
      id: privyId, privy_id: privyId, handle: toHandle(info.xUsername || info.emailLocal, info.solanaWallet),
      display_name: info.name, bio: null, website: null, x_handle: info.xUsername, avatar_url: null, banner_url: null,
      wallet_address: info.solanaWallet,
    };
    return NextResponse.json({ profile: p, isNew: false, persisted: false, reason });
  };

  if (!db) return fallback('no_database_config');
  // Invite link (callit.buzz/?ref=<handle>): the client sends the code it saved. Only used on a brand-new account.
  const body = (await req.json().catch(() => ({}))) as { ref?: unknown };
  const refCode = typeof body.ref === 'string' ? body.ref.replace(/[^A-Za-z0-9_]/g, '').slice(0, 30) : '';

  const existing = await db.from('profiles').select('*').eq('privy_id', privyId).maybeSingle();
  if (existing.error) return fallback(`db_read: ${existing.error.message}`);

  if (existing.data) {
    const patch: Record<string, unknown> = {};
    if (info.solanaWallet && existing.data.wallet_address !== info.solanaWallet) patch.wallet_address = info.solanaWallet;
    if (Object.keys(patch).length) {
      const up = await db.from('profiles').update(patch).eq('privy_id', privyId).select('*').single();
      if (!up.error) return NextResponse.json({ profile: up.data, isNew: false, persisted: true });
    }
    return NextResponse.json({ profile: existing.data, isNew: false, persisted: true });
  }

  // New user: an account blocked for farming can't come back with the same login, wallet, email or X account.
  if (await identityBanned(db, identitiesOf(privyId, info))) {
    return NextResponse.json({ error: 'blocked_identity' }, { status: 403 });
  }

  // New user: pick a unique handle.
  const base = toHandle(info.xUsername || info.emailLocal, info.solanaWallet);
  for (let i = 0; i < 6; i++) {
    // Admin handles are never handed out at signup (an X username matching one gets a numbered variant).
    const handle = i === 0 && !adminHandles().includes(base) ? base : (base.slice(0, 16) + Math.floor(100 + Math.random() * 900)).slice(0, 20);
    const ins = await db
      .from('profiles')
      .insert({ privy_id: privyId, handle, display_name: info.name, x_handle: info.xUsername, wallet_address: info.solanaWallet })
      .select('*')
      .single();
    if (!ins.error) {
      await attachReferral(db, ins.data.id, refCode).catch(() => {});
      await welcomeNewUser(db, {
        profileId: ins.data.id, handle: ins.data.handle, name: info.name,
        email: info.email, signupMethod: info.signupMethod,
      });
      return NextResponse.json({ profile: ins.data, isNew: true, persisted: true });
    }
    if (ins.error.code !== '23505') return fallback(`db_write: ${ins.error.message}`);
    // 23505 = unique violation. If it was privy_id (race), read it back; otherwise try another handle.
    const again = await db.from('profiles').select('*').eq('privy_id', privyId).maybeSingle();
    if (again.data) return NextResponse.json({ profile: again.data, isNew: false, persisted: true });
  }
  return fallback('handle_taken');
});

/** Links a brand-new account to whoever invited it. Never yourself; silently skipped before migration 0029. */
async function attachReferral(db: NonNullable<ReturnType<typeof supabaseAdmin>>, profileId: string, code: string) {
  if (!code || !referralOn()) return;
  // _ is a LIKE wildcard: escape it so the handle matches literally.
  const { data: inviter } = await db.from('profiles').select('id').ilike('handle', code.replace(/_/g, '\\_')).maybeSingle();
  if (!inviter || inviter.id === profileId) return;
  await db.from('profiles').update({ referred_by: inviter.id, referred_at: new Date().toISOString() })
    .eq('id', profileId).is('referred_by', null);
}
