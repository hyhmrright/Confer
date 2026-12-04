import { AppError, newId } from '@confer/shared';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { getDb } from '../db/connection.js';
import { agentMemories } from '../db/schema.js';
import { type EmbeddingProvider, embedTexts } from '../lib/embedding.js';
import { requireEmbeddingConfig } from '../lib/llm-keys.js';
import { asMemorySource, deleteMemory, upsertMemory } from '../lib/memory-store.js';
import { authMiddleware } from '../middleware/auth.js';
import type { AppEnv } from '../types.js';

export const memoriesRoutes = new Hono<AppEnv>();

memoriesRoutes.use('/*', authMiddleware);

// A memory is only reachable through vector search — the agent recalls from
// Qdrant, never from this table. So writing the row without indexing it does
// not create a memory the agent uses less often, it creates one it can never
// see at all, listed in the UI as though it worked. Both write paths here now
// index, and refuse rather than store something inert: same contract as the
// knowledge base, which already rejects a document it cannot embed.
async function embedMemory(
  userId: string,
  text: string,
): Promise<{ vector: number[]; provider: EmbeddingProvider }> {
  const config = await requireEmbeddingConfig(userId);
  const [vector] = await embedTexts([text], config.apiKey, config.provider);
  if (!vector) throw new AppError('embedding_failed', 'Could not embed this memory', 502);
  return { vector, provider: config.provider };
}

const createSchema = z.object({
  title: z.string().min(1).max(255),
  content: z.string().min(1),
  tags: z.array(z.string()).optional(),
  pinned: z.boolean().optional(),
});

const updateSchema = createSchema.partial();

memoriesRoutes.get('/', async (c) => {
  const user = c.get('user');
  const db = getDb();

  const rows = await db
    .select()
    .from(agentMemories)
    .where(eq(agentMemories.user_id, user.sub))
    .orderBy(desc(agentMemories.pinned), desc(agentMemories.updated_at))
    .limit(100);

  return c.json({ memories: rows });
});

memoriesRoutes.post('/', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const body = createSchema.parse(await c.req.json());

  // Embed before writing anything, so a missing key fails the request instead
  // of leaving a row behind.
  const { vector, provider } = await embedMemory(user.sub, body.content);

  const memoryId = newId();
  const row = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(agentMemories)
      .values({
        id: memoryId,
        user_id: user.sub,
        title: body.title,
        content: body.content,
        tags: body.tags ?? [],
        pinned: body.pinned ?? false,
      })
      .returning();

    await upsertMemory({
      memoryId,
      userId: user.sub,
      text: body.content,
      vector,
      provider,
      source: 'manual',
    });
    return inserted;
  });

  return c.json({ memory: row }, 201);
});

memoriesRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const id = c.req.param('id');
  const body = updateSchema.parse(await c.req.json());
  const owned = and(eq(agentMemories.id, id), eq(agentMemories.user_id, user.sub));

  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(agentMemories)
      .set({ ...body, updated_at: new Date() })
      .where(owned)
      .returning();
    if (!updated) throw new AppError('not_found', 'Memory not found', 404);
    // Holding the row lock through indexing orders concurrent edits and deletes.
    if (body.content !== undefined) {
      const { vector, provider } = await embedMemory(user.sub, body.content);
      await upsertMemory({
        memoryId: id,
        userId: user.sub,
        text: body.content,
        vector,
        provider,
        source: asMemorySource(updated.source) ?? 'manual',
      });
    }
    return updated;
  });
  return c.json({ memory: row });
});

memoriesRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const id = c.req.param('id');

  await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(agentMemories)
      .where(and(eq(agentMemories.id, id), eq(agentMemories.user_id, user.sub)))
      .returning({ id: agentMemories.id });
    if (!deleted.length) throw new AppError('not_found', 'Memory not found', 404);
    // Roll back the row deletion if Qdrant cannot confirm the delete. Repeating
    // the vector deletion is safe even if only the first response was lost.
    try {
      await deleteMemory(user.sub, id);
    } catch {
      throw new AppError('memory_delete_unavailable', 'Could not finish deleting memory', 503);
    }
  });

  return c.json({ ok: true });
});
