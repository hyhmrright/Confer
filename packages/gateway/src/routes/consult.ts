import { AppError, consultRequestSchema, newId } from '@confer/shared';
import { and, asc, desc, eq, gt, isNull, lte, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { deliverConsult } from '../a2a/consult.js';
import { getDb } from '../db/connection.js';
import { conversationParticipants, conversations, messages } from '../db/schema.js';
import { conversationPeerId } from '../lib/conversation-peer.js';
import { derivedId } from '../lib/derived-id.js';
import { assertIsContact, assertOwnsConversation } from '../lib/tenant.js';
import { authMiddleware } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rate-limit.js';
import type { AppEnv } from '../types.js';

export const consultRoutes = new Hono<AppEnv>();
consultRoutes.use('/*', authMiddleware);

// Return the consult conversation for this (user, peer), creating it on first
// use. The conversation id is deterministic and the insert is conflict-safe, so
// concurrent callers converge on one thread (the loser's insert is a no-op).
async function getOrCreateConsultConversation(userId: string, peerId: string): Promise<string> {
  const db = getDb();
  const convId = derivedId('consult', userId, peerId);

  // Atomic so a conversation row can never persist without its participants:
  // the creator inserts both or neither. Concurrent callers conflict on the
  // deterministic primary key and skip participant seeding (no duplicates).
  await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(conversations)
      .values({ id: convId, type: 'consult', created_by: userId })
      .onConflictDoNothing()
      .returning({ id: conversations.id });
    if (inserted.length === 0) return;

    await tx.insert(conversationParticipants).values([
      {
        id: newId(),
        conversation_id: convId,
        participant_type: 'user',
        user_id: userId,
        role: 'owner',
      },
      {
        id: newId(),
        conversation_id: convId,
        participant_type: 'peer_agent',
        peer_id: peerId,
        role: 'member',
      },
    ]);
  });
  return convId;
}

// Verify the user owns the conversation before exposing its messages.
// Each consult is a signed request to someone else's agent, and costs them a
// model turn: an owner — or a script holding their API token — gets a quota.
consultRoutes.post(
  '/:peerId',
  rateLimit<AppEnv>(30, 60_000, { keyBy: (c) => `consult:${c.get('user').sub}` }),
  async (c) => {
    const user = c.get('user');
    const db = getDb();
    const peerId = c.req.param('peerId');
    const parsed = consultRequestSchema.parse(await c.req.json());

    // Only peers the user has connected to may be consulted.
    await assertIsContact(user.sub, peerId, db);

    const convId = await getOrCreateConsultConversation(user.sub, peerId);

    const content = parsed.code_context
      ? `${parsed.question}\n\n---\n\`\`\`\n${parsed.code_context}\n\`\`\``
      : parsed.question;

    const msgId = newId();
    await db.insert(messages).values({
      id: msgId,
      conversation_id: convId,
      sender_type: 'user',
      sender_id: user.sub,
      content_type: 'text',
      content,
      language: parsed.language,
      via: 'a2a',
    });

    const result = await deliverConsult({
      userId: user.sub,
      peerId,
      conversationId: convId,
      questionId: msgId,
      content,
    });

    await db
      .update(messages)
      .set({
        delivery_status: result.ok ? 'sent' : 'failed',
        delivered_at: result.ok ? new Date() : null,
      })
      .where(eq(messages.id, msgId));

    await db
      .update(conversations)
      .set({ updated_at: new Date() })
      .where(eq(conversations.id, convId));

    // A failed question stays in the thread on purpose (auditable); clients can
    // tell it apart by its delivery_status, which the history endpoint returns.
    if (!result.ok) {
      return c.json(
        { conversation_id: convId, message_id: msgId, status: 'failed', error: result.error },
        502,
      );
    }
    return c.json({ conversation_id: convId, message_id: msgId, status: 'sent' }, 201);
  },
);

// Earlier peers only echoed the thread id. Replay the compact sequence up to an
// untagged reply. Overlapping questions stay ambiguous until the group drains.
async function legacyAnswer(
  conversationId: string,
  peerId: string,
  questionId: string,
  until: string,
) {
  const pending = new Set<string>();
  let ambiguousAnswers = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await getDb()
      .select({
        id: messages.id,
        sender: messages.sender_type,
        delivery: messages.delivery_status,
        replyTo: messages.in_reply_to,
        metadata: messages.content_json,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversation_id, conversationId),
          or(
            and(eq(messages.sender_type, 'user'), eq(messages.via, 'a2a')),
            and(eq(messages.sender_type, 'peer_agent'), eq(messages.sender_id, peerId)),
          ),
          cursor ? gt(messages.id, cursor) : undefined,
          lte(messages.id, until),
        ),
      )
      .orderBy(asc(messages.id))
      .limit(200);
    for (const row of page) {
      cursor = row.id;
      if (row.sender === 'user') {
        if (row.delivery !== 'failed') pending.add(row.id);
        continue;
      }
      if (row.replyTo) pending.delete(row.replyTo);
      else {
        const metadata = row.metadata as { a2a_type?: string; has_question_id?: boolean } | null;
        if (metadata?.a2a_type === 'question' || metadata?.has_question_id || !pending.size)
          continue;
        if (pending.size === 1 && pending.has(questionId) && ambiguousAnswers === 0) return row.id;
        ambiguousAnswers++;
      }
      if (ambiguousAnswers >= pending.size) {
        pending.clear();
        ambiguousAnswers = 0;
      }
    }
    if (page.length < 200) return undefined;
  }
}

// More specific route must be registered before `/:conversationId`.
consultRoutes.get('/:conversationId/reply', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const convId = c.req.param('conversationId');
  await assertOwnsConversation(user.sub, convId);

  // Clamp wait defensively: a non-numeric query param must not produce a NaN
  // deadline (which would make the poll loop run forever). An explicitly
  // garbage value is treated as 0 (return immediately), not the absent-default.
  const rawWait = Number(c.req.query('wait') ?? '25');
  const waitMs = (Number.isFinite(rawWait) ? Math.min(Math.max(rawWait, 0), 55) : 0) * 1000;

  // The cursor is the id alone. `newId` is monotonic, so an id IS the order —
  // whereas this used to lead on created_at, which comes back from the driver
  // as a millisecond JS Date after the column stored microseconds. Compared
  // against another row that truncation reads as "later than", so a reply
  // written just BEFORE the question could be handed back as its answer.
  //
  // `after` is the user's question id; an unknown one is a client bug, not
  // "return the oldest reply" — reject it rather than misattribute.
  const afterId = c.req.query('after');
  let afterCursorId = '';
  if (afterId) {
    // Scope the cursor lookup to this conversation: a message id from another
    // thread must not silently set the cursor.
    const [m] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.id, afterId), eq(messages.conversation_id, convId)))
      .limit(1);
    if (!m) throw new AppError('unknown_cursor', 'after message not found in this thread', 400);
    afterCursorId = m.id;
  }

  // Correlate only with replies from THIS thread's peer participant, so a
  // message from any other sender can never be returned as the answer.
  const peerId = await conversationPeerId(convId);
  // No peer participant => nothing can answer this thread; don't poll.
  if (!peerId) return c.json({ status: 'pending' });

  const fromPeer = and(
    eq(messages.conversation_id, convId),
    eq(messages.sender_type, 'peer_agent'),
    eq(messages.sender_id, peerId),
  );
  let checkedLegacyId: string | undefined;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const [reply] = await db
      .select()
      .from(messages)
      .where(and(fromPeer, afterCursorId ? eq(messages.in_reply_to, afterCursorId) : undefined))
      .orderBy(asc(messages.id))
      .limit(1);
    if (reply) return c.json({ status: 'answered', message: reply });

    if (afterCursorId) {
      const [latest] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            fromPeer,
            isNull(messages.in_reply_to),
            gt(messages.id, checkedLegacyId ?? afterCursorId),
          ),
        )
        .orderBy(desc(messages.id))
        .limit(1);
      if (latest) {
        checkedLegacyId = latest.id;
        const id = await legacyAnswer(convId, peerId, afterCursorId, latest.id);
        if (id) {
          const [message] = await db
            .select()
            .from(messages)
            .where(and(fromPeer, eq(messages.id, id)))
            .limit(1);
          if (message) return c.json({ status: 'answered', message });
        }
      }
    }
    if (Date.now() >= deadline) return c.json({ status: 'pending' });
    await Bun.sleep(500);
  }
});

consultRoutes.get('/:conversationId', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const convId = c.req.param('conversationId');
  await assertOwnsConversation(user.sub, convId);

  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.conversation_id, convId))
    .orderBy(asc(messages.id))
    .limit(200);

  return c.json({ conversation_id: convId, messages: rows });
});
