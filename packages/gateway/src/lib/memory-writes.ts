import { AppError, newId } from '@confer/shared';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { agentMemories, pendingMemoryChanges } from '../db/schema.js';
import type { MemoryChange } from './memory-change.js';
import {
  asMemorySource,
  deleteMemory,
  ensureMemoryCollection,
  upsertMemory,
} from './memory-store.js';

// Keep the intent across a lost response, process exit or failed SQL commit.
// Replaying the same point upsert/delete is idempotent. Metadata-only patches
// update separate columns and do not need the index.
export async function applyMemoryChange(memoryId: string, operationId: string) {
  return getDb().transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(pendingMemoryChanges)
      .where(eq(pendingMemoryChanges.memory_id, memoryId))
      .for('update');
    if (!job || job.operation_id !== operationId) return;
    const { change, user_id: owner } = job;
    const owned = and(eq(agentMemories.id, memoryId), eq(agentMemories.user_id, owner));
    let row: typeof agentMemories.$inferSelect | undefined;
    if (change.kind === 'delete') {
      await deleteMemory(owner, memoryId);
      await tx.delete(agentMemories).where(owned);
    } else {
      const fields = {
        title: change.title,
        tags: change.tags,
        pinned: change.pinned,
        content: change.content,
      };
      if (change.kind === 'create') {
        [row] = await tx
          .insert(agentMemories)
          .values({
            ...fields,
            title: change.title,
            source: change.source,
            id: memoryId,
            user_id: owner,
          })
          .returning();
      } else {
        [row] = await tx
          .update(agentMemories)
          .set({ ...fields, updated_at: new Date() })
          .where(owned)
          .returning();
      }
      if (!row) throw new AppError('not_found', 'Memory not found', 404);
      await ensureMemoryCollection();
      await upsertMemory({
        memoryId,
        userId: owner,
        text: row.content,
        source: asMemorySource(row.source) ?? 'manual',
        provider: change.provider,
        vector: change.vector,
      });
    }
    await tx.delete(pendingMemoryChanges).where(eq(pendingMemoryChanges.memory_id, memoryId));
    return row;
  });
}

export async function writeMemory(
  memoryId: string,
  owner: string,
  change: MemoryChange,
  expectedContent?: string,
) {
  const db = getDb();
  const owned = and(eq(agentMemories.id, memoryId), eq(agentMemories.user_id, owner));
  const operationId = await db.transaction(async (tx) => {
    // Stage with a unique operation before taking any external action. Do not
    // lock the memory row here: the worker takes the intent lock first.
    const id = newId();
    const [job] = await tx
      .insert(pendingMemoryChanges)
      .values({
        memory_id: memoryId,
        operation_id: id,
        user_id: owner,
        change,
      })
      .onConflictDoNothing()
      .returning();
    if (!job) {
      const [pending] = await tx
        .select()
        .from(pendingMemoryChanges)
        .where(eq(pendingMemoryChanges.memory_id, memoryId));
      if (pending && pending.user_id !== owner)
        throw new AppError('not_found', 'Memory not found', 404);
      if (pending?.change.kind === 'delete' && change.kind === 'delete')
        return pending.operation_id;
      throw new AppError('conflict', 'A memory change is pending; retry shortly', 409);
    }
    if (change.kind !== 'create') {
      const [existing] = await tx
        .select({ content: agentMemories.content })
        .from(agentMemories)
        .where(owned);
      if (!existing) throw new AppError('not_found', 'Memory not found', 404);
      if (expectedContent !== undefined && existing.content !== expectedContent)
        throw new AppError(
          'conflict',
          'Memory changed while embedding; reload before retrying',
          409,
        );
    }
    return id;
  });
  try {
    const applied = await applyMemoryChange(memoryId, operationId);
    if (applied || change.kind === 'delete') return applied;
    const [row] = await db.select().from(agentMemories).where(owned);
    if (!row) throw new AppError('not_found', 'Memory no longer exists', 404);
    return row;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      change.kind === 'delete' ? 'memory_delete_unavailable' : 'memory_index_unavailable',
      'Memory change pending; indexing will retry',
      503,
      { memory_id: memoryId, operation_id: operationId },
    );
  }
}
