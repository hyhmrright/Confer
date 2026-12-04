import { eq, gt } from 'drizzle-orm';
import { getDb } from '../db/connection.js';
import { documentCleanup, pendingMemoryChanges } from '../db/schema.js';
import { indexTransaction } from './index-transaction.js';
import { applyMemoryChange } from './memory-writes.js';
import { deleteByDocId, deleteByKbId } from './qdrant.js';
import { HttpError } from './retry.js';
import { removeObject } from './storage.js';

export async function cleanDocument(id: string) {
  await indexTransaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(documentCleanup)
      .where(eq(documentCleanup.id, id))
      .for('update');
    if (!job) return;
    try {
      if (job.whole_base) await deleteByKbId(id);
      else await deleteByDocId(id);
    } catch (error) {
      // An instance without its first indexed document has no collection yet.
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
    if (job.storage_key) await removeObject(job.storage_key);
    await tx.delete(documentCleanup).where(eq(documentCleanup.id, id));
  });
}

export async function retryIndexWork() {
  const db = getDb();
  let after: string | undefined;
  for (;;) {
    const jobs = await db
      .select({ id: pendingMemoryChanges.memory_id, op: pendingMemoryChanges.operation_id })
      .from(pendingMemoryChanges)
      .where(after ? gt(pendingMemoryChanges.memory_id, after) : undefined)
      .orderBy(pendingMemoryChanges.memory_id)
      .limit(50);
    if (!jobs.length) break;
    for (const job of jobs) {
      try {
        await applyMemoryChange(job.id, job.op);
      } catch {
        console.warn('Memory indexing remains pending', job.id);
      }
      after = job.id;
    }
  }
  after = undefined;
  for (;;) {
    const jobs = await db
      .select({ id: documentCleanup.id })
      .from(documentCleanup)
      .where(after ? gt(documentCleanup.id, after) : undefined)
      .orderBy(documentCleanup.id)
      .limit(50);
    if (!jobs.length) break;
    for (const job of jobs) {
      try {
        await cleanDocument(job.id);
      } catch {
        console.warn('Document cleanup remains pending', job.id);
      }
      after = job.id;
    }
  }
}
