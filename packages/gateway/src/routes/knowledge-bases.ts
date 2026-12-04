import { AppError, newId } from '@confer/shared';
import { and, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { getDb } from '../db/connection.js';
import { documentCleanup, knowledgeBases, knowledgeDocuments } from '../db/schema.js';
import { runDetached } from '../lib/background.js';
import { chunkText } from '../lib/chunker.js';
import { ingestQueue } from '../lib/concurrency.js';
import { guessContentType, isSupportedDocumentType, parseDocument } from '../lib/doc-parser.js';
import { embedTexts } from '../lib/embedding.js';
import { cleanDocument } from '../lib/index-recovery.js';
import { requireEmbeddingConfig } from '../lib/llm-keys.js';
import { countOf, parseLimit, parseOffset } from '../lib/pagination.js';
import { deleteByDocId, ensureCollection, upsertChunks } from '../lib/qdrant.js';
import { getObject, putObject } from '../lib/storage.js';
import { detectLang } from '../lib/text-lang.js';
import { authMiddleware } from '../middleware/auth.js';
import type { AppEnv } from '../types.js';

export const knowledgeBasesRoutes = new Hono<AppEnv>();

knowledgeBasesRoutes.use('/*', authMiddleware);

const createKbSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().optional(),
});

// `shared_with_peers` is settable only here, never at creation: a knowledge
// base starts private and becomes shareable as a deliberate second act.
const updateKbSchema = z
  .object({
    name: z.string().min(1).max(255),
    description: z.string(),
    shared_with_peers: z.boolean(),
  })
  .partial();

/** Loads a knowledge base, rejecting ids that belong to another user. */
async function requireKb(
  kbId: string,
  userId: string,
): Promise<typeof knowledgeBases.$inferSelect> {
  const [kb] = await getDb()
    .select()
    .from(knowledgeBases)
    .where(and(eq(knowledgeBases.id, kbId), eq(knowledgeBases.user_id, userId)))
    .limit(1);

  if (!kb) throw new AppError('not_found', 'Knowledge base not found', 404);
  return kb;
}

function ownedDocument(docId: string, kbId: string, userId: string) {
  return and(
    eq(knowledgeDocuments.id, docId),
    eq(knowledgeDocuments.kb_id, kbId),
    eq(knowledgeDocuments.user_id, userId),
  );
}

async function finishCleanup(id: string) {
  try {
    await cleanDocument(id);
  } catch {
    console.warn('Document cleanup queued for retry', id);
  }
}

type IngestJob = {
  docId: string;
  kbId: string;
  kbName: string;
  userId: string;
  filename: string;
  contentType: string;
} & ({ buffer: ArrayBuffer } | { storageKey: string });

/** Queues ingestion and marks the document failed if the pipeline throws. */
function submitIngestion(job: IngestJob, failureLabel: string): void {
  runDetached(
    ingestQueue.submit(() => ingestDocument(job)),
    async (err) => {
      console.error(`${failureLabel} for doc ${job.docId}:`, err);
      await getDb()
        .update(knowledgeDocuments)
        .set({ status: 'failed' })
        .where(eq(knowledgeDocuments.id, job.docId))
        .catch(() => {});
    },
  );
}

// --- Knowledge Base CRUD ---

knowledgeBasesRoutes.get('/', async (c) => {
  const user = c.get('user');
  const db = getDb();
  // Knowledge bases are created by hand, so the page is generous enough that no
  // real owner pages through it — the bound is here because nothing caps how
  // many an API client can create, not because the UI expects to scroll.
  // Ordered by id (ULID) for a stable newest-first window.
  const limit = parseLimit(c.req.query('limit'), 100, 200);
  const offset = parseOffset(c.req.query('offset'));

  const owned = eq(knowledgeBases.user_id, user.sub);
  const rows = await db
    .select()
    .from(knowledgeBases)
    .where(owned)
    .orderBy(desc(knowledgeBases.id))
    .limit(limit)
    .offset(offset);

  return c.json({ knowledge_bases: rows, total: await countOf(knowledgeBases, owned) });
});

knowledgeBasesRoutes.post('/', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const body = createKbSchema.parse(await c.req.json());

  const [row] = await db
    .insert(knowledgeBases)
    .values({ id: newId(), user_id: user.sub, name: body.name, description: body.description })
    .returning();

  return c.json({ knowledge_base: row }, 201);
});

// The only writer of `shared_with_peers`. Without it the column would be a
// default nobody can change, which is a dead feature rather than a setting:
// every knowledge base would stay invisible to peers forever, and the answer
// to "why can't my agent cite our wiki to a partner" would be unreachable.
knowledgeBasesRoutes.patch('/:kbId', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const kbId = c.req.param('kbId');

  await requireKb(kbId, user.sub);
  const body = updateKbSchema.parse(await c.req.json());

  const [row] = await db
    .update(knowledgeBases)
    .set({ ...body, updated_at: new Date() })
    .where(and(eq(knowledgeBases.id, kbId), eq(knowledgeBases.user_id, user.sub)))
    .returning();

  return c.json({ knowledge_base: row });
});

knowledgeBasesRoutes.delete('/:kbId', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const kbId = c.req.param('kbId');

  const ids = await db.transaction(async (tx) => {
    const [base] = await tx
      .select({ id: knowledgeBases.id })
      .from(knowledgeBases)
      .where(and(eq(knowledgeBases.id, kbId), eq(knowledgeBases.user_id, user.sub)))
      .for('update');
    if (!base) throw new AppError('not_found', 'Knowledge base not found', 404);
    const docs = await tx
      .delete(knowledgeDocuments)
      .where(eq(knowledgeDocuments.kb_id, kbId))
      .returning({ id: knowledgeDocuments.id, storage_key: knowledgeDocuments.storage_key });
    for (let start = 0; start < docs.length; start += 500)
      await tx.insert(documentCleanup).values(docs.slice(start, start + 500));
    await tx.insert(documentCleanup).values({ id: kbId, whole_base: true });
    await tx.delete(knowledgeBases).where(eq(knowledgeBases.id, kbId));
    return [...docs.map((doc) => doc.id), kbId];
  });
  runDetached(
    (async () => {
      for (const id of ids) await finishCleanup(id);
    })(),
    () => console.warn('Remaining knowledge base cleanup will retry', kbId),
  );
  return c.json({ ok: true });
});

// --- Document management ---

knowledgeBasesRoutes.get('/:kbId/documents', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const kbId = c.req.param('kbId');
  const limit = parseLimit(c.req.query('limit'), 50, 100);
  const offset = parseOffset(c.req.query('offset'));

  await requireKb(kbId, user.sub);

  // A knowledge base is an upload target, so this is the one list here that
  // genuinely grows without bound. Ordered by id (ULID) for a stable,
  // newest-first window that offset paging can walk without gaps.
  const inKb = eq(knowledgeDocuments.kb_id, kbId);
  const docs = await db
    .select()
    .from(knowledgeDocuments)
    .where(inKb)
    .orderBy(desc(knowledgeDocuments.id))
    .limit(limit)
    .offset(offset);

  return c.json({ documents: docs, total: await countOf(knowledgeDocuments, inKb) });
});

knowledgeBasesRoutes.post('/:kbId/documents', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const kbId = c.req.param('kbId');

  const kb = await requireKb(kbId, user.sub);

  const formData = await c.req.formData();
  const file = formData.get('file') as File | null;
  if (!file) throw new AppError('bad_request', 'No file uploaded', 400);

  if (file.size > 10 * 1024 * 1024) {
    throw new AppError('bad_request', 'File too large (max 10MB)', 400);
  }

  const contentType = file.type || guessContentType(file.name);
  // Ask before storing. Ingestion runs after the response is sent, so a type it
  // cannot read was previously found only once the bytes were already in the
  // bucket and the row already written.
  if (!isSupportedDocumentType(contentType)) {
    throw new AppError('unsupported_format', `Unsupported file type: ${contentType}`, 400);
  }

  const buffer = await file.arrayBuffer();

  const docId = newId();
  const storageKey = `${user.sub}/${kbId}/${docId}`;

  const docRow = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(knowledgeDocuments)
      .values({
        id: docId,
        kb_id: kbId,
        user_id: user.sub,
        filename: file.name,
        content_type: contentType,
        size_bytes: file.size,
        status: 'processing',
        storage_key: storageKey,
      })
      .returning();

    // The foreign key holds the parent until both the object and its cleanup key exist.
    await putObject(storageKey, Buffer.from(buffer), contentType);
    return row;
  });

  // Run ingestion pipeline (async, respond first). The queue bounds how many
  // documents ingest at once so concurrent uploads apply backpressure.
  submitIngestion(
    {
      docId,
      kbId,
      kbName: kb.name,
      userId: user.sub,
      filename: file.name,
      contentType,
      buffer,
    },
    'Ingestion failed',
  );

  return c.json({ document: docRow }, 201);
});

knowledgeBasesRoutes.delete('/:kbId/documents/:docId', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const { kbId, docId } = c.req.param();
  await db.transaction(async (tx) => {
    const [doc] = await tx
      .delete(knowledgeDocuments)
      .where(ownedDocument(docId, kbId, user.sub))
      .returning({ id: knowledgeDocuments.id, storage_key: knowledgeDocuments.storage_key });
    if (!doc) throw new AppError('not_found', 'Document not found', 404);
    await tx.insert(documentCleanup).values(doc);
  });
  await finishCleanup(docId);
  return c.json({ ok: true });
});

knowledgeBasesRoutes.post('/:kbId/documents/:docId/retry', async (c) => {
  const user = c.get('user');
  const db = getDb();
  const { kbId, docId } = c.req.param();

  const kb = await requireKb(kbId, user.sub);
  const { doc, updated } = await db.transaction(async (tx) => {
    const [doc] = await tx
      .select()
      .from(knowledgeDocuments)
      .where(ownedDocument(docId, kbId, user.sub))
      .for('update');
    if (!doc) throw new AppError('not_found', 'Document not found', 404);
    if (!doc.storage_key)
      throw new AppError('bad_request', 'Original file not available for retry', 400);
    if (doc.status === 'processing')
      throw new AppError('bad_request', 'Document is already processing', 400);
    const [updated] = await tx
      .update(knowledgeDocuments)
      .set({ status: 'processing', chunk_count: 0 })
      .where(eq(knowledgeDocuments.id, docId))
      .returning();
    return { doc: { ...doc, storage_key: doc.storage_key }, updated };
  });

  const contentType = doc.content_type ?? guessContentType(doc.filename);
  submitIngestion(
    {
      docId,
      kbId,
      kbName: kb.name,
      userId: user.sub,
      filename: doc.filename,
      contentType,
      storageKey: doc.storage_key,
    },
    'Retry ingestion failed',
  );

  return c.json({ document: updated });
});

async function ingestDocument(job: IngestJob): Promise<void> {
  const { docId, kbId, kbName, userId, filename, contentType } = job;
  const db = getDb();
  const { apiKey, provider } = await requireEmbeddingConfig(userId);

  const buffer =
    'buffer' in job ? job.buffer : Uint8Array.from(await getObject(job.storageKey)).buffer;
  const text = await parseDocument(buffer, contentType);
  const chunks = chunkText(text, docId, filename, kbId, userId).map((c) => ({
    ...c,
    kb_name: kbName,
  }));

  await ensureCollection();
  const vectors = chunks.length
    ? await embedTexts(
        chunks.map((c) => c.text),
        apiKey,
        provider,
      )
    : [];
  // Detected once over the whole document rather than per chunk: a single
  // chunk can be all code or all identifiers and read as English inside a
  // Chinese document.
  const lang = detectLang(text);
  const points = chunks.map((c, i) => ({ ...c, vector: vectors[i] as number[], provider, lang }));
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ status: knowledgeDocuments.status })
      .from(knowledgeDocuments)
      .where(ownedDocument(docId, kbId, userId))
      .for('update');
    if (current?.status !== 'processing') return;
    // Serialize index publication with delete/outdate. A retry replaces all old chunks.
    if ('storageKey' in job) await deleteByDocId(docId);
    await upsertChunks(points);
    await tx
      .update(knowledgeDocuments)
      .set({ status: 'ready', chunk_count: points.length })
      .where(eq(knowledgeDocuments.id, docId));
  });
}

// Preserve the original for review, but remove it from retrieval immediately.
knowledgeBasesRoutes.post('/:kbId/documents/:docId/outdated', async (c) => {
  await getDb().transaction(async (tx) => {
    const [doc] = await tx
      .select()
      .from(knowledgeDocuments)
      .where(ownedDocument(c.req.param('docId'), c.req.param('kbId'), c.get('user').sub))
      .for('update');
    if (!doc) throw new AppError('not_found', 'Document not found', 404);
    if (doc.status === 'processing')
      throw new AppError('conflict', 'Wait for ingestion to finish', 409);
    // Same row lock as retry: exclusion cannot race a newly started ingestion.
    await deleteByDocId(doc.id);
    await tx
      .update(knowledgeDocuments)
      .set({ status: 'outdated', chunk_count: 0 })
      .where(eq(knowledgeDocuments.id, doc.id));
  });
  return c.json({ ok: true });
});
