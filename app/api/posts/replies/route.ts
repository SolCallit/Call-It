import { NextResponse } from 'next/server';
import { requireMe, maybeMe, dbOrNull, json, str, ownMediaUrl } from '@/lib/db/me';
import { buyersOf, callInfo, BUYERS_GATE } from '@/lib/social/buyers';
import { notifySocial, notifyMentions, postOwner } from '@/lib/notify/social';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const COLS = 'id, body, media, created_at, profile_id, profiles!inner(handle, display_name, avatar_url)';
/** Migration 0022 adds parent_id. Until it's run, fall back to the flat shape instead of 500ing. */
const COLS_T = `${COLS}, parent_id`;
const missingParent = (m?: string) => /parent_id/i.test(m || '');

type Row = Record<string, unknown>;
const shape = (r: Row, buyers: Set<string>, owner: string | null) => {
  const pid = r.profile_id as string;
  const p = r.profiles as { handle: string; display_name: string | null; avatar_url: string | null } | null;
  return {
    id: r.id, body: r.body, media: r.media, created_at: r.created_at,
    parent_id: (r.parent_id as string | null) ?? null,
    handle: p?.handle, display_name: p?.display_name ?? null, avatar_url: p?.avatar_url ?? null,
    caller: !!owner && pid === owner, bought: buyers.has(pid),
  };
};

/**
 * GET /api/posts/replies?ref=<post>
 * Every reply on the post, newest first. Each carries parent_id, so the app can show
 * top-level replies with their responses collapsed underneath.
 */
export async function GET(req: Request) {
  const db = dbOrNull();
  if (!db) return json({ replies: [] });
  const ref = (new URL(req.url).searchParams.get('ref') || '').slice(0, 64);
  if (!ref) return json({ error: 'invalid' }, 400);

  const q = (cols: string) => db.from('post_replies').select(cols)
    .eq('post_ref', ref).is('deleted_at', null).order('created_at', { ascending: false }).limit(200);

  let { data, error } = await q(COLS_T);
  if (error && missingParent(error.message)) ({ data, error } = await q(COLS));
  if (error) return json({ error: 'db_read', detail: error.message }, 500);
  // Buyers of the call get a badge and sit on top; everyone else folds under "Others".
  const [buyers, info, me] = await Promise.all([buyersOf(db, ref), callInfo(db, ref), maybeMe(req)]);
  return json({
    replies: ((data || []) as unknown as Row[]).map((r) => shape(r, buyers, info.owner)),
    gate: BUYERS_GATE, buyers_only: info.buyersOnly,
    me_bought: !!me && buyers.has(me.id), me_caller: !!me && me.id === info.owner,
  });
}

/**
 * POST /api/posts/replies { ref, body, media[], parent? }
 * `parent` is the id of the reply being answered. Threads stay one level deep: answering
 * a child attaches to the same top-level reply, so a conversation never runs off the screen.
 */
export async function POST(req: Request) {
  const ctx = await requireMe(req);
  if (ctx instanceof NextResponse) return ctx;
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const ref = typeof b.ref === 'string' || typeof b.ref === 'number' ? String(b.ref).slice(0, 64) : '';
  const body = str(b.body, 280);
  const media = Array.isArray(b.media) ? b.media.filter(ownMediaUrl).slice(0, 4) : [];
  const parentIn = typeof b.parent === 'string' && /^[0-9a-f-]{36}$/i.test(b.parent) ? b.parent : null;
  if (!ref || (!body && !media.length)) return json({ error: 'Write something first.' }, 400);

  // Caller locked this thread to buyers: only they and people who bought through the call can reply.
  const info = await callInfo(ctx.db, ref);
  if (info.buyersOnly && ctx.me.id !== info.owner && !(await buyersOf(ctx.db, ref)).has(ctx.me.id)) {
    return json({ error: 'buyers_only', message: 'Only people who bought this call can reply.' }, 403);
  }

  // Keep threads one level deep, and make sure the parent is really on this post.
  let parent: string | null = null;
  let parentOwner: string | null = null;
  if (parentIn) {
    const { data: p, error: pe } = await ctx.db.from('post_replies')
      .select('id, post_ref, parent_id, profile_id').eq('id', parentIn).is('deleted_at', null).maybeSingle();
    if (!pe && p && p.post_ref === ref) {
      parent = (p.parent_id as string | null) || (p.id as string);
      parentOwner = p.profile_id as string;
    }
  }

  const row: Record<string, unknown> = { post_ref: ref, profile_id: ctx.me.id, body, media };
  if (parent) row.parent_id = parent;
  let { data, error } = await ctx.db.from('post_replies').insert(row).select('id, created_at').single();
  if (error && parent && missingParent(error.message)) {
    delete row.parent_id; // migration 0022 not run yet: post it flat rather than lose the reply
    ({ data, error } = await ctx.db.from('post_replies').insert(row).select('id, created_at').single());
  }
  if (error) return json({ error: 'db_write', detail: error.message }, 500);

  const owner = await postOwner(ctx.db, ref);
  const told: string[] = [];
  if (owner) { await notifySocial(ctx.db, ctx.me, 'replies', { profileId: owner.profileId }, { link: `#/post/${ref}`, snippet: body || 'sent a photo' }); told.push(owner.profileId); }
  // Whoever you answered inside the thread hears about it too.
  if (parentOwner && !told.includes(parentOwner)) {
    await notifySocial(ctx.db, ctx.me, 'replies', { profileId: parentOwner }, { link: `#/post/${ref}`, snippet: body || 'sent a photo' });
    told.push(parentOwner);
  }
  if (body) await notifyMentions(ctx.db, ctx.me, body, `#/post/${ref}`, told);
  return json({ reply: { ...data, parent_id: parent } });
}

/**
 * PATCH /api/posts/replies { ref, buyers_only }
 * The caller locks (or opens) their own call's thread. Hidden until NEXT_PUBLIC_BUYERS_ONLY=1.
 */
export async function PATCH(req: Request) {
  if (!BUYERS_GATE) return json({ error: 'not_live' }, 404);
  const ctx = await requireMe(req);
  if (ctx instanceof NextResponse) return ctx;
  const b = (await req.json().catch(() => ({}))) as { ref?: unknown; buyers_only?: unknown };
  const ref = typeof b.ref === 'string' && /^[0-9a-f-]{36}$/i.test(b.ref) ? b.ref : '';
  if (!ref || typeof b.buyers_only !== 'boolean') return json({ error: 'invalid' }, 400);
  const { data, error } = await ctx.db.from('posts').update({ buyers_only: b.buyers_only })
    .eq('id', ref).eq('profile_id', ctx.me.id).is('deleted_at', null).select('id').maybeSingle();
  if (error) return json({ error: /buyers_only/.test(error.message) ? 'Not switched on yet' : 'db_write' }, error && /buyers_only/.test(error.message) ? 503 : 500);
  if (!data) return json({ error: 'Only the caller can change this.' }, 403);
  return json({ buyers_only: b.buyers_only });
}
