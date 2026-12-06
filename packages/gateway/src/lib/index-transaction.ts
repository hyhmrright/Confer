import { type Database, getDb } from '../db/connection.js';
import { IngestQueue } from './concurrency.js';

// Index publication needs row locks across Qdrant/object-store calls. Admit
// these transactions (and competing writers) before they enter the SQL pool.
const indexWriters = new IngestQueue(3);

export function indexTransaction<T>(
  work: (tx: Parameters<Parameters<Database['transaction']>[0]>[0]) => Promise<T>,
): Promise<T> {
  return indexWriters.submit(() => getDb().transaction(work));
}
