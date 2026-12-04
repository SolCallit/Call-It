import { NextResponse } from 'next/server';
import { json, isHandle, str } from '@/lib/db/me';
import { requireAdmin } from '@/lib/db/admin';
import { getPrivyUser } from '@/lib/auth/privy-server';
import { CASE_MIN_REPORTERS, REPORTER_MIN_AGE_DAYS, identitiesOf, idHash } from '@/lib/moderation/farming';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Rep = { id: number; reporter_id: string; target_id: string; reason: string; post_id: string | null; detail: string | null; created_at: string };

/** GET /api/admin/farming: reported accounts with the evidence to judge them, plus blocked accounts and their appeals. */
export async function GET(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db } = a;

  const { data: reps, error } = await db.from('farm_reports')
    .select('id, reporter_id, target_id, reason, post_id, detail, created_at').eq('status', 'open').order('created_at', { ascending: false }).limit(1000);
  if (error) return json({ error: /farm_reports/.test(error.message) ? 'migration' : error.message }, error && /farm_reports/.test(error.message) ? 200 : 500);

  const byTarget = new Map<string, Rep[]>();
  (reps as Rep[] || []).forEach((r) => { const l = byTarget.get(r.target_id) || []; l.push(r); byTarget.set(r.target_id, l); });
  const ids = new Set<string>([...byTarget.keys(), ...(reps as Rep[] || []).map((r) => r.reporter_id)]);
  const { data: people } = ids.size ? await db.from('profiles').select('id, handle, created_at').in('id', [...ids]) : { data: [] };
  const P = new Map((people || []).map((p) => [p.id as string, p as { id: string; handle: string; created_at: string }]));
  const ageOk = (id: string) => { const p = P.get(id); return !!p && Date.now() - Date.parse(p.created_at) >= REPORTER_MIN_AGE_DAYS * 864e5; };

  const targets = [...byTarget.keys()];
  const [calls, txs] = targets.length ? await Promise.all([
    db.from('posts').select('id, profile_id, kind, token_sym, mint, entry_mc, buy_usd, created_at').in('profile_id', targets).eq('kind', 'meme').order('created_at', { ascending: false }).limit(400),
    db.from('transactions').select('profile_id, kind, label, usd_value, signature, created_at').in('profile_id', targets).order('created_at', { ascending: false }).limit(600),
  ]) : [{ data: [] }, { data: [] }];

  const cases = targets.map((tid) => {
    const rl = byTarget.get(tid) || [];
    const reporters = new Set(rl.map((r) => r.reporter_id));
    const qualified = [...reporters].filter(ageOk).length;
    const reasons: Record<string, number> = {};
    rl.forEach((r) => { reasons[r.reason] = (reasons[r.reason] || 0) + 1; });
    return {
      handle: P.get(tid)?.handle || null,
      reporters: reporters.size, qualified, open: qualified >= CASE_MIN_REPORTERS, reasons,
      reports: rl.slice(0, 30).map((r) => ({ from: P.get(r.reporter_id)?.handle || null, aged: ageOk(r.reporter_id), reason: r.reason, post_id: r.post_id, detail: r.detail, at: r.created_at })),
      calls: (calls.data || []).filter((c) => c.profile_id === tid).slice(0, 15).map(({ profile_id: _p, ...c }) => c),
      trades: (txs.data || []).filter((t) => t.profile_id === tid).slice(0, 25).map(({ profile_id: _p, ...t }) => t),
    };
  }).sort((x, y) => Number(y.open) - Number(x.open) || y.qualified - x.qualified);

  const { data: blocked } = await db.from('profiles').select('handle, banned_at, banned_reason, appealed_at, appeal_body')
    .not('banned_at', 'is', null).order('banned_at', { ascending: false }).limit(100);

  return json({ cases, blocked: blocked || [], rules: { minReporters: CASE_MIN_REPORTERS, minAgeDays: REPORTER_MIN_AGE_DAYS } });
}

/** POST /api/admin/farming { action: 'guilty' | 'clear' | 'unblock', handle, note? } */
export async function POST(req: Request) {
  const a = await requireAdmin(req);
  if (a instanceof NextResponse) return a;
  const { db, me } = a;
  const b = (await req.json().catch(() => ({}))) as { action?: unknown; handle?: unknown; note?: unknown };
  if (!isHandle(b.handle)) return json({ error: 'invalid_handle' }, 400);
  const note = str(b.note, 500) || null;
  const { data: t } = await db.from('profiles').select('id, privy_id, handle, wallet_address, x_handle, banned_at').eq('handle', b.handle).maybeSingle();
  if (!t) return json({ error: 'not_found' }, 404);
  const now = new Date().toISOString();
  const verdict = (decision: string) => db.from('farm_verdicts').insert({ target_id: t.id, admin_id: me.id, decision, note });

  if (b.action === 'guilty') {
    if (t.id === me.id) return json({ error: 'You can’t block yourself' }, 400);
    // Users report, admins confirm. No block without an open case from enough real accounts.
    const { data: rl } = await db.from('farm_reports').select('reporter_id').eq('target_id', t.id).eq('status', 'open');
    const rids = [...new Set((rl || []).map((r) => r.reporter_id as string))];
    const { data: rp } = rids.length ? await db.from('profiles').select('id, created_at').in('id', rids) : { data: [] };
    const qualified = (rp || []).filter((p) => Date.now() - Date.parse(p.created_at) >= REPORTER_MIN_AGE_DAYS * 864e5).length;
    if (qualified < CASE_MIN_REPORTERS) return json({ error: `Needs reports from ${CASE_MIN_REPORTERS} accounts older than ${REPORTER_MIN_AGE_DAYS} days (has ${qualified})` }, 400);

    const info = await getPrivyUser(t.privy_id);
    const idl = identitiesOf(t.privy_id, info);
    if (t.wallet_address) idl.push({ kind: 'wallet', value: t.wallet_address });
    if (t.x_handle) idl.push({ kind: 'x', value: t.x_handle });
    const rows = [...new Map(idl.map((i) => [i.kind + idHash(i.kind, i.value), { kind: i.kind, value_hash: idHash(i.kind, i.value), profile_id: t.id }])).values()];
    const ins = await db.from('banned_identities').upsert(rows, { onConflict: 'kind,value_hash', ignoreDuplicates: true });
    if (ins.error) return json({ error: 'db_write', detail: ins.error.message }, 500);
    const up = await db.from('profiles').update({ banned_at: now, banned_reason: note || 'Farming' }).eq('id', t.id);
    if (up.error) return json({ error: 'db_write', detail: up.error.message }, 500);
    await db.from('farm_reports').update({ status: 'guilty', resolved_at: now }).eq('target_id', t.id).eq('status', 'open');
    await verdict('guilty');
    return json({ ok: true, identities: rows.length });
  }

  if (b.action === 'clear') {
    await db.from('farm_reports').update({ status: 'cleared', resolved_at: now }).eq('target_id', t.id).eq('status', 'open');
    await verdict('cleared');
    return json({ ok: true });
  }

  if (b.action === 'unblock') {
    if (!t.banned_at) return json({ error: 'Not blocked' }, 400);
    await db.from('banned_identities').delete().eq('profile_id', t.id);
    const up = await db.from('profiles').update({ banned_at: null, banned_reason: null }).eq('id', t.id);
    if (up.error) return json({ error: 'db_write', detail: up.error.message }, 500);
    await verdict('unblocked');
    return json({ ok: true });
  }

  return json({ error: 'invalid_action' }, 400);
}
