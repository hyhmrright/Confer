import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { newId } from '@confer/shared';
import { getDb } from '../db/connection.js';
import { agentMemories, pendingMemoryChanges } from '../db/schema.js';
import { settleDetached } from '../lib/background.js';
import { VECTOR_SIZE } from '../lib/embedding.js';
import { retryIndexWork } from '../lib/index-recovery.js';
import {
  ensureMemoryCollection,
  searchLiveMemories,
  searchMemories,
  upsertMemory,
} from '../lib/memory-store.js';
import { applyMemoryChange } from '../lib/memory-writes.js';
import {
  del,
  get,
  mockFetch,
  patch,
  post,
  put,
  resetDb,
  type SeededUser,
  seedUser,
} from '../test/helpers.js';

const BASE = '/api/v1/memories';
let user: SeededUser;

// A vector whose direction encodes `text`, so two different memories are not
// each other's nearest neighbour and a stale index is visible as a miss.
function vectorFor(text: string): number[] {
  const v = new Array(VECTOR_SIZE).fill(0);
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) % VECTOR_SIZE;
  v[hash] = 1;
  return v;
}

beforeEach(async () => {
  await resetDb();
  user = await seedUser();
});

describe('memories', () => {
  test('requires authentication', async () => {
    expect((await get(BASE)).status).toBe(401);
  });

  test('refuses to store a memory it cannot index', async () => {
    // No embedding key configured. Storing the row anyway is what produced
    // memories that were listed in the UI and invisible to recall forever.
    const res = await post(BASE, { token: user.token, body: { title: 'N', content: 'Body' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('embedding_unavailable');

    const rows = await getDb().select().from(agentMemories);
    expect(rows).toHaveLength(0);
  });

  test('rejects an empty title with 400', async () => {
    const res = await post(BASE, { token: user.token, body: { title: '', content: 'x' } });
    expect(res.status).toBe(400);
  });

  test('returns 404 updating or deleting an unknown id', async () => {
    expect(
      (
        await patch(`${BASE}/01HZZZZZZZZZZZZZZZZZZZZZZZ`, {
          token: user.token,
          body: { pinned: true },
        })
      ).status,
    ).toBe(404);
    expect((await del(`${BASE}/01HZZZZZZZZZZZZZZZZZZZZZZZ`, { token: user.token })).status).toBe(
      404,
    );
  });

  test('deleting a memory also removes its Qdrant vector', async () => {
    await ensureMemoryCollection();
    // Seed a row + matching vector, as the auto-extraction path would.
    const id = newId();
    const vector = vectorFor('Fact');
    await getDb()
      .insert(agentMemories)
      .values({ id, user_id: user.id, title: 'Fact', content: 'Fact', source: 'auto' });
    await upsertMemory({
      memoryId: id,
      userId: user.id,
      text: 'Fact',
      vector,
      provider: 'openai',
      source: 'auto',
    });
    expect(await searchMemories(vector, user.id, 5, 0.3)).toHaveLength(1);

    const restore = mockFetch((url) =>
      url.includes('/points/delete') ? new Response('', { status: 503 }) : undefined,
    );
    try {
      expect((await del(`${BASE}/${id}`, { token: user.token })).status).toBe(503);
      expect(
        (await (await get(BASE, { token: user.token })).json()).memories.map(
          (m: { id: string }) => m.id,
        ),
      ).toContain(id);
    } finally {
      restore();
    }

    const removed = await del(`${BASE}/${id}`, { token: user.token });
    expect(removed.status).toBe(200);

    expect(await searchMemories(vector, user.id, 5, 0.3)).toHaveLength(0);
    // A historical orphan must also be invisible to recall.
    await upsertMemory({
      memoryId: id,
      userId: user.id,
      text: 'Fact',
      vector,
      provider: 'openai',
      source: 'auto',
    });
    expect(await searchLiveMemories(vector, user.id)).toEqual([]);
  });
});

describe('memories (real Qdrant, mocked embeddings)', () => {
  let restoreFetch: () => void;

  beforeEach(async () => {
    await ensureMemoryCollection();
    // Mock only the embedding HTTP API; Qdrant calls pass through.
    restoreFetch = mockFetch((url, init) => {
      if (!url.includes('/embeddings')) return undefined;
      const texts = (JSON.parse(String(init?.body)) as { input: string[] }).input;
      return Response.json({
        data: texts.map((text, index) => ({ index, embedding: vectorFor(text) })),
      });
    });
    await put('/api/v1/agents/me/llm-keys', {
      token: user.token,
      body: { provider: 'openai', api_key: 'sk-test-embedding' },
    });
  });

  afterEach(() => restoreFetch());

  test('creates, lists, updates and deletes a memory', async () => {
    const created = await post(BASE, {
      token: user.token,
      body: { title: 'Note', content: 'Body text', tags: ['a'] },
    });
    expect(created.status).toBe(201);
    const { memory } = await created.json();
    expect(memory).toMatchObject({ title: 'Note', content: 'Body text', user_id: user.id });

    const listed = await get(BASE, { token: user.token });
    expect((await listed.json()).memories).toHaveLength(1);

    const updated = await patch(`${BASE}/${memory.id}`, {
      token: user.token,
      body: { pinned: true },
    });
    expect(updated.status).toBe(200);
    expect((await updated.json()).memory.pinned).toBe(true);

    const removed = await del(`${BASE}/${memory.id}`, { token: user.token });
    expect(removed.status).toBe(200);

    const after = await get(BASE, { token: user.token });
    expect((await after.json()).memories).toHaveLength(0);
  });

  test('scopes memories to their owner', async () => {
    await post(BASE, { token: user.token, body: { title: 'Mine', content: 'x' } });
    const other = await seedUser();
    const res = await get(BASE, { token: other.token });
    expect((await res.json()).memories).toHaveLength(0);
  });

  test('a memory written through the API is recallable', async () => {
    // The whole point of the feature: recall reads Qdrant, never this table, so
    // a row without a vector is a memory the agent can never see. This route
    // wrote the row and nothing else.
    const created = await post(BASE, {
      token: user.token,
      body: { title: 'Supplier', content: 'Hengxin ships in three days' },
    });
    expect(created.status).toBe(201);

    const hits = await searchMemories(vectorFor('Hengxin ships in three days'), user.id, 5, 0.3);
    expect(hits.map((h) => h.text)).toEqual(['Hengxin ships in three days']);
  });

  test('editing the text re-indexes it, so recall stops answering from the old wording', async () => {
    const created = await post(BASE, {
      token: user.token,
      body: { title: 'Supplier', content: 'Hengxin ships in three days' },
    });
    const { memory } = await created.json();

    const updated = await patch(`${BASE}/${memory.id}`, {
      token: user.token,
      body: { content: 'Hengxin ships in three weeks' },
    });
    expect(updated.status).toBe(200);

    expect(await searchMemories(vectorFor('Hengxin ships in three days'), user.id, 5, 0.9)).toEqual(
      [],
    );
    const hits = await searchMemories(vectorFor('Hengxin ships in three weeks'), user.id, 5, 0.3);
    expect(hits.map((h) => h.text)).toEqual(['Hengxin ships in three weeks']);
  });

  test('concurrent content edits can all reach embedding while the provider is paused', async () => {
    const docs = Array.from({ length: 12 }, () => ({
      id: newId(),
      user_id: user.id,
      title: 'note',
      content: 'before',
    }));
    await getDb().insert(agentMemories).values(docs);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let waiting = 0;
    const restore = mockFetch((url) => {
      if (!url.includes('/embeddings')) return undefined;
      if (++waiting === docs.length) entered.resolve();
      return gate.promise.then(() =>
        Response.json({ data: [{ index: 0, embedding: vectorFor('after') }] }),
      );
    });
    const requests = Promise.all(
      docs.map((doc) =>
        patch(`${BASE}/${doc.id}`, { token: user.token, body: { content: 'after' } }),
      ),
    );
    const timer = setTimeout(
      () => entered.reject(new Error('Edits held the SQL pool while embedding')),
      2500,
    );
    try {
      await entered.promise;
      expect(await getDb().select().from(agentMemories)).toHaveLength(12);
    } finally {
      clearTimeout(timer);
      gate.resolve();
      restore();
      await requests;
    }
    expect((await requests).every((response) => response.status === 200)).toBe(true);
  });

  test('slow vector publication leaves database connections for ordinary reads', async () => {
    const jobs = Array.from({ length: 12 }, () => ({
      memory_id: newId(),
      operation_id: newId(),
      user_id: user.id,
      change: {
        kind: 'create' as const,
        source: 'manual' as const,
        title: 'note',
        content: 'note',
        provider: 'openai' as const,
        vector: vectorFor('note'),
      },
    }));
    await getDb().insert(pendingMemoryChanges).values(jobs);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let waiting = 0;
    let peak = 0;
    const restore = mockFetch((url, init) => {
      if (init?.method !== 'PUT' || !url.includes('/points?')) return undefined;
      peak = Math.max(peak, ++waiting);
      if (waiting === 3) entered.resolve();
      return gate.promise.then(() => {
        waiting--;
        return Response.json({ status: 'ok' });
      });
    });
    const writes = Promise.all(
      jobs.map((job) => applyMemoryChange(job.memory_id, job.operation_id)),
    );
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error('Index writes blocked the SQL pool')),
      2500,
    );
    try {
      await Promise.race([entered.promise, timeout.promise]);
      const rows = await Promise.race([
        getDb().select().from(pendingMemoryChanges),
        timeout.promise,
      ]);
      expect(rows).toHaveLength(jobs.length);
    } finally {
      clearTimeout(timer);
      gate.resolve();
      try {
        await writes;
      } finally {
        restore();
      }
    }
    expect(peak).toBe(3);
  });

  test('replays a vector write whose response was lost before the SQL transaction committed', async () => {
    const { memory } = await (
      await post(BASE, { token: user.token, body: { title: 'Note', content: 'first' } })
    ).json();
    const forward = globalThis.fetch;
    const restore = mockFetch((url, init, input) => {
      if (init?.method !== 'PUT' || !url.includes('/points?')) return undefined;
      return (async () => {
        const written = await forward(input ?? url, init);
        expect(written.ok).toBe(true);
        throw new Error('Connection lost after vector write');
      })();
    });
    try {
      const failed = await patch(`${BASE}/${memory.id}`, {
        token: user.token,
        body: { content: 'second', title: 'queued title' },
      });
      expect(failed.status).toBe(503);
      expect((await getDb().select().from(agentMemories))[0]?.content).toBe('first');
      expect(await getDb().select().from(pendingMemoryChanges)).toHaveLength(1);
      const conflict = await patch(`${BASE}/${memory.id}`, {
        token: user.token,
        body: { title: 'new title' },
      });
      expect(conflict.status).toBe(409);
    } finally {
      restore();
    }
    await retryIndexWork();
    await retryIndexWork();
    expect(await getDb().select().from(pendingMemoryChanges)).toHaveLength(0);
    expect((await getDb().select().from(agentMemories))[0]?.title).toBe('queued title');
    const retry = await patch(`${BASE}/${memory.id}`, {
      token: user.token,
      body: { title: 'new title' },
    });
    expect(retry.status).toBe(200);
    expect((await retry.json()).memory.title).toBe('new title');
    expect((await searchLiveMemories(vectorFor('second'), user.id)).map((h) => h.text)).toEqual([
      'second',
    ]);
  });

  test('a full page of orphan vectors cannot hide the next live duplicate', async () => {
    const query = vectorFor('match');
    for (let i = 0; i < 9; i++) {
      await upsertMemory({
        memoryId: newId(),
        userId: user.id,
        text: 'orphan',
        vector: query,
        provider: 'openai',
        source: 'auto',
      });
    }
    const id = newId();
    const vector = [...query];
    vector[(query.indexOf(1) + 1) % VECTOR_SIZE] = 0.1;
    await getDb()
      .insert(agentMemories)
      .values({ id, user_id: user.id, title: 'live', content: 'live' });
    await upsertMemory({
      memoryId: id,
      userId: user.id,
      text: 'live',
      vector,
      provider: 'openai',
      source: 'manual',
    });
    expect((await searchLiveMemories(query, user.id, 1, 0.85)).map((h) => h.memoryId)).toEqual([
      id,
    ]);
    await settleDetached();
    expect((await searchMemories(query, user.id, 12)).map((h) => h.memoryId)).toEqual([id]);
  });

  test('an edit that touches no text leaves the index alone', async () => {
    const created = await post(BASE, {
      token: user.token,
      body: { title: 'Supplier', content: 'Hengxin ships in three days' },
    });
    const { memory } = await created.json();

    await patch(`${BASE}/${memory.id}`, { token: user.token, body: { pinned: true } });

    const hits = await searchMemories(vectorFor('Hengxin ships in three days'), user.id, 5, 0.3);
    expect(hits.map((h) => h.text)).toEqual(['Hengxin ships in three days']);
  });
});
