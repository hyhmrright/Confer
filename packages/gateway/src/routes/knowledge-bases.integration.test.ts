import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { newId } from '@confer/shared';
import { getDb } from '../db/connection.js';
import { documentCleanup, knowledgeDocuments } from '../db/schema.js';
import { settleDetached } from '../lib/background.js';
import { VECTOR_SIZE } from '../lib/embedding.js';
import { retryIndexWork } from '../lib/index-recovery.js';
import { searchChunks } from '../lib/qdrant.js';
import { getObject, putObject, removeObject } from '../lib/storage.js';
import {
  apiRequest,
  del,
  get,
  mockFetch,
  post,
  put,
  resetDb,
  type SeededUser,
  seedUser,
} from '../test/helpers.js';
import { searchKnowledgeBase } from '../tools/knowledge-base.js';

const BASE = '/api/v1/knowledge-bases';
let user: SeededUser;

beforeEach(async () => {
  await resetDb();
  user = await seedUser();
});

async function createKb(name = 'Docs'): Promise<string> {
  const res = await post(BASE, { token: user.token, body: { name } });
  expect(res.status).toBe(201);
  return (await res.json()).knowledge_base.id;
}

describe('knowledge base CRUD', () => {
  test('requires authentication', async () => {
    expect((await get(BASE)).status).toBe(401);
  });

  test('creates, lists and deletes a knowledge base', async () => {
    const id = await createKb('My KB');

    const listed = await get(BASE, { token: user.token });
    expect((await listed.json()).knowledge_bases).toHaveLength(1);

    expect((await del(`${BASE}/${id}`, { token: user.token })).status).toBe(200);
    expect((await del(`${BASE}/${id}`, { token: user.token })).status).toBe(404);
  });

  // The list used to select every row the owner had. Nothing caps how many an
  // API client can create, so the response size was unbounded even though the
  // UI never pages through it.
  test('bounds the knowledge base list and reports the full count', async () => {
    for (const name of ['One', 'Two', 'Three']) await createKb(name);

    const page = await (await get(`${BASE}?limit=2`, { token: user.token })).json();
    expect(page.knowledge_bases).toHaveLength(2);
    expect(page.total).toBe(3);

    const rest = await (await get(`${BASE}?limit=2&offset=2`, { token: user.token })).json();
    expect(rest.knowledge_bases).toHaveLength(1);
    // Newest-first by ULID, so the window walks without repeating a row.
    const ids = [...page.knowledge_bases, ...rest.knowledge_bases].map(
      (kb: { id: string }) => kb.id,
    );
    expect(new Set(ids).size).toBe(3);
  });

  test('rejects an empty name with 400', async () => {
    expect((await post(BASE, { token: user.token, body: { name: '' } })).status).toBe(400);
  });

  test('404s listing documents of an unknown kb', async () => {
    expect(
      (await get(`${BASE}/01HZZZZZZZZZZZZZZZZZZZZZZZ/documents`, { token: user.token })).status,
    ).toBe(404);
  });

  test('pages documents and reports the full count', async () => {
    const kbId = await createKb('Big KB');
    // A knowledge base is an upload target, so this is the list that actually
    // grows. Seeded directly — ingestion is irrelevant to the paging contract.
    for (let i = 0; i < 3; i++) {
      await getDb()
        .insert(knowledgeDocuments)
        .values({
          id: newId(),
          kb_id: kbId,
          user_id: user.id,
          filename: `doc-${i}.txt`,
          content_type: 'text/plain',
          status: 'ready',
        });
    }

    const first = await (
      await get(`${BASE}/${kbId}/documents?limit=2`, { token: user.token })
    ).json();
    expect(first.documents).toHaveLength(2);
    expect(first.total).toBe(3);

    const second = await (
      await get(`${BASE}/${kbId}/documents?limit=2&offset=2`, { token: user.token })
    ).json();
    expect(second.documents).toHaveLength(1);

    const ids = [...first.documents, ...second.documents].map((d: { id: string }) => d.id);
    expect(new Set(ids).size).toBe(3);
  });

  test('only the owner may delete a document (outsider gets 404)', async () => {
    const kbId = await createKb('Owner KB');

    // Seed a document owned by `user` directly (no ingestion needed for this
    // authorization check).
    const docId = newId();
    await getDb().insert(knowledgeDocuments).values({
      id: docId,
      kb_id: kbId,
      user_id: user.id,
      filename: 'secret.txt',
      content_type: 'text/plain',
      status: 'ready',
    });

    // A different user must not be able to delete it: the handler scopes the
    // lookup to user_id, so the row is invisible and the delete reads as 404.
    const otherKb = await createKb('Same owner, other KB');
    const wrongParent = `${BASE}/${otherKb}/documents/${docId}`;
    expect((await del(wrongParent, { token: user.token })).status).toBe(404);
    expect((await post(`${wrongParent}/retry`, { token: user.token })).status).toBe(404);
    const outsider = await seedUser('outsider');
    expect(
      (await del(`${BASE}/${kbId}/documents/${docId}`, { token: outsider.token })).status,
    ).toBe(404);

    // The document is still there for its owner, who can delete it.
    const ownerList = await (await get(`${BASE}/${kbId}/documents`, { token: user.token })).json();
    expect(ownerList.documents).toHaveLength(1);
    expect((await del(`${BASE}/${kbId}/documents/${docId}`, { token: user.token })).status).toBe(
      200,
    );
  });
});

describe('document ingestion (real MinIO + Qdrant, mocked embeddings)', () => {
  let restoreFetch: () => void;

  beforeEach(async () => {
    // Mock only the embedding HTTP API; Qdrant/MinIO calls pass through.
    restoreFetch = mockFetch((url, init) => {
      if (!url.includes('/embeddings')) return undefined;
      const texts = (JSON.parse(String(init?.body)) as { input: string[] }).input;
      return Response.json({
        data: texts.map((_, index) => ({ index, embedding: new Array(VECTOR_SIZE).fill(0.01) })),
      });
    });

    // A configured embedding key is required for ingestion to run.
    await put('/api/v1/agents/me/llm-keys', {
      token: user.token,
      body: { provider: 'openai', api_key: 'sk-test-embedding' },
    });
  });

  afterEach(() => restoreFetch());

  async function uploadText(kbId: string, name: string, content: string): Promise<Response> {
    const form = new FormData();
    form.append('file', new File([content], name, { type: 'text/plain' }));
    return apiRequest(`${BASE}/${kbId}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.token}`, 'x-forwarded-for': 'kb-upload' },
      body: form,
    });
  }

  test('uploads a document and runs it through the ingestion pipeline', async () => {
    const kbId = await createKb();

    const res = await uploadText(
      kbId,
      'notes.txt',
      'Confer is an A2A protocol platform for AI agents.',
    );
    expect(res.status).toBe(201);
    const { document } = await res.json();
    expect(document.status).toBe('processing');

    // Ingestion runs asynchronously after the response; wait for a terminal state.
    let status = 'processing';
    let chunkCount = 0;
    for (let i = 0; i < 50 && status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const docs = await (await get(`${BASE}/${kbId}/documents`, { token: user.token })).json();
      status = docs.documents[0]?.status;
      chunkCount = docs.documents[0]?.chunk_count ?? 0;
    }

    expect(status).toBe('ready');
    expect(chunkCount).toBeGreaterThan(0);
  });

  // The unit tests cover the extractor; this covers the wiring around it —
  // upload admission, MinIO, the ingest queue and the chunker all have to agree
  // that .docx is a real format, and the type is negotiated in three places
  // (the browser's `file.type`, `guessContentType`, `isSupportedDocumentType`).
  test('ingests a .docx end to end', async () => {
    const kbId = await createKb();

    const fixture = await Bun.file(
      new URL('../test/fixtures/sample.docx', import.meta.url),
    ).arrayBuffer();
    const form = new FormData();
    form.append(
      'file',
      new File([fixture], 'report.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    );
    const res = await apiRequest(`${BASE}/${kbId}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.token}`, 'x-forwarded-for': 'kb-upload' },
      body: form,
    });
    expect(res.status).toBe(201);

    let status = 'processing';
    let chunkCount = 0;
    for (let i = 0; i < 50 && status === 'processing'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const docs = await (await get(`${BASE}/${kbId}/documents`, { token: user.token })).json();
      status = docs.documents[0]?.status;
      chunkCount = docs.documents[0]?.chunk_count ?? 0;
    }

    expect(status).toBe('ready');
    expect(chunkCount).toBeGreaterThan(0);
  });

  // The parser rejected these, but only from inside the async ingestion that
  // starts after the response — by which point the bytes were in MinIO and the
  // row was written. Any account could park 10 MB of anything per request that
  // way, leaving nothing behind but a document stuck at `failed`.
  test('refuses a file type it cannot read, before storing it', async () => {
    const kbId = await createKb();

    const form = new FormData();
    form.append('file', new File(['<script>alert(1)</script>'], 'x.html', { type: 'text/html' }));
    const res = await apiRequest(`${BASE}/${kbId}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.token}`, 'x-forwarded-for': 'kb-upload' },
      body: form,
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('unsupported_format');

    // No row, which is also the only observable proof that nothing was stored:
    // the storage key is derived from the document id this never minted.
    const docs = await (await get(`${BASE}/${kbId}/documents`, { token: user.token })).json();
    expect(docs.documents).toHaveLength(0);
  });
});

describe('document retry (real MinIO + Qdrant, mocked embeddings)', () => {
  let restoreFetch: () => void;
  let embeddingInputs: string[][];

  beforeEach(async () => {
    embeddingInputs = [];
    restoreFetch = mockFetch((url, init) => {
      if (!url.includes('/embeddings')) return undefined;
      const texts = (JSON.parse(String(init?.body)) as { input: string[] }).input;
      embeddingInputs.push(texts);
      return Response.json({
        data: texts.map((_, index) => ({ index, embedding: new Array(VECTOR_SIZE).fill(0.01) })),
      });
    });

    await put('/api/v1/agents/me/llm-keys', {
      token: user.token,
      body: { provider: 'openai', api_key: 'sk-test-embedding' },
    });
  });

  afterEach(() => restoreFetch());

  async function uploadText(kbId: string, name: string, content: string): Promise<Response> {
    const form = new FormData();
    form.append('file', new File([content], name, { type: 'text/plain' }));
    return apiRequest(`${BASE}/${kbId}/documents`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.token}`, 'x-forwarded-for': 'kb-retry' },
      body: form,
    });
  }

  async function waitForReady(kbId: string): Promise<string> {
    let status = 'processing';
    for (let i = 0; i < 50 && status !== 'ready'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const docs = await (await get(`${BASE}/${kbId}/documents`, { token: user.token })).json();
      status = docs.documents[0]?.status ?? status;
    }
    return status;
  }

  test('a late ingestion cannot recreate chunks after document deletion', async () => {
    const kb = await createKb();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const restore = mockFetch((url) => {
      if (!url.includes('/embeddings')) return undefined;
      entered.resolve();
      return resume.promise.then(() =>
        Response.json({ data: [{ index: 0, embedding: new Array(VECTOR_SIZE).fill(0.01) }] }),
      );
    });
    try {
      const { document } = await (await uploadText(kb, 'race.txt', 'synthetic passage')).json();
      await entered.promise;
      expect(
        (await del(`${BASE}/${kb}/documents/${document.id}`, { token: user.token })).status,
      ).toBe(200);
    } finally {
      resume.resolve();
      restore();
    }
    await settleDetached();
    expect(await searchChunks(new Array(VECTOR_SIZE).fill(0.01), user.id, [kb])).toEqual([]);
  });

  test('a withdrawn document is excluded while physical cleanup awaits recovery', async () => {
    const kb = await createKb();
    const { document } = await (await uploadText(kb, 'cleanup.txt', 'synthetic passage')).json();
    await settleDetached();
    await apiRequest(`${BASE}/${kb}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shared_with_peers: true }),
    });
    const search = () => searchKnowledgeBase('synthetic', user.id, 'test', 'peer', [kb]);
    expect((await search()).citations).toHaveLength(1);
    const restore = mockFetch((url) =>
      url.includes('/points/delete') ? new Response('', { status: 400 }) : undefined,
    );
    try {
      expect((await del(`${BASE}/${kb}`, { token: user.token })).status).toBe(200);
      await settleDetached();
      expect(await getDb().select().from(documentCleanup)).toHaveLength(2);
      expect((await search()).citations).toEqual([]);
    } finally {
      restore();
    }
    await retryIndexWork();
    expect(await getDb().select().from(documentCleanup)).toHaveLength(0);
    expect(await searchChunks(new Array(VECTOR_SIZE).fill(0.01), user.id, [kb])).toEqual([]);
    await expect(getObject(document.storage_key)).rejects.toThrow();
  });

  test('missing source bytes fail the attempt and allow a later retry', async () => {
    const kb = await createKb();
    const { document } = await (await uploadText(kb, 'source.txt', 'body')).json();
    await settleDetached();
    await removeObject(document.storage_key);
    const retry = () => post(`${BASE}/${kb}/documents/${document.id}/retry`, { token: user.token });
    expect((await retry()).status).toBe(200);
    await settleDetached();
    expect((await getDb().select().from(knowledgeDocuments))[0]?.status).toBe('failed');
    await putObject(document.storage_key, Buffer.from('body'), 'text/plain');
    expect((await retry()).status).toBe(200);
    await settleDetached();
    expect((await getDb().select().from(knowledgeDocuments))[0]?.status).toBe('ready');
  });

  test('retry re-ingests the exact stored bytes (no buffer-pool corruption)', async () => {
    const kbId = await createKb();
    // A short (<4KB) body is the danger case: Buffer.concat returns a view into
    // the shared pool, so the underlying ArrayBuffer is larger than the file.
    const content = 'Confer retry buffer regression — 你好, A2A protocol.';

    const upload = await uploadText(kbId, 'retry.txt', content);
    expect(upload.status).toBe(201);
    const docId = (await upload.json()).document.id;
    expect(await waitForReady(kbId)).toBe('ready');

    const uploadInputs = embeddingInputs.at(-1) ?? [];
    expect(uploadInputs.join('')).toContain(content);
    embeddingInputs = [];

    const retry = await post(`${BASE}/${kbId}/documents/${docId}/retry`, { token: user.token });
    expect(retry.status).toBe(200);
    expect(await waitForReady(kbId)).toBe('ready');

    // Bytes fetched back from MinIO must decode to the same text the upload
    // embedded — the old code passed the whole pooled ArrayBuffer and corrupted it.
    const retryInputs = embeddingInputs.at(-1) ?? [];
    expect(retryInputs).toEqual(uploadInputs);
  });
});
