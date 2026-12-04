import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  clearDIDCache,
  exportPrivateKey,
  generateEd25519KeyPair,
  publicKeyToMultibase,
  signRequest,
} from '@confer/identity';
import { encrypt, newId } from '@confer/shared';
import { eq } from 'drizzle-orm';
import { app } from '../app.js';
import { getDb } from '../db/connection.js';
import { agents, keypairs, messages, peerAgents, peerContacts } from '../db/schema.js';
import { getEnv } from '../env.js';
import { get, post, resetDb, type SeededUser, seedUser } from '../test/helpers.js';

const CONSULT = '/api/v1/consult';
const PEER_DID = 'did:web:peer.example';
const PEER_KEY_ID = 'did:web:peer.example#key-1';

let user: SeededUser;
let myAgentDid: string;

beforeEach(async () => {
  await resetDb();
  user = await seedUser();
});

// Seed the user's own agent and signing key in exactly the shape registration
// writes them (auth.ts): the agent DID is the owner's with an `:agent` suffix,
// and the single keypair belongs to the OWNER — that is the key published at
// `/agents/<username>/did.json`, so it is the only one a peer can verify
// against. This fixture used to invent an `owner_type: 'agent'` row keyed by
// the agent id, which no code path has ever written; it made these tests pass
// while every real consult failed with `no_signing_key`.
async function seedOwnAgent(): Promise<void> {
  const db = getDb();
  const agentId = newId();
  myAgentDid = `${user.did}:agent`;
  await db
    .insert(agents)
    .values({ id: agentId, user_id: user.id, did: myAgentDid, policies_json: {} });

  const kp = await generateEd25519KeyPair();
  const privJwk = await exportPrivateKey(kp.privateKey);
  const enc = await encrypt(JSON.stringify(privJwk), getEnv().ENCRYPTION_KEY);
  if (!enc.ok) throw new Error('failed to encrypt test key');

  await db.insert(keypairs).values({
    id: newId(),
    owner_type: 'user',
    owner_id: user.id,
    key_id: `${user.did}#key-1`,
    public_key_multibase: await publicKeyToMultibase(kp.publicKey),
    private_key_jwk_encrypted: enc.value,
    is_active: true,
  });
}

// Seed a connected peer contact. Returns the peer row id.
async function seedPeerContact(): Promise<string> {
  const db = getDb();
  const peerId = newId();
  await db.insert(peerAgents).values({
    id: peerId,
    did: PEER_DID,
    endpoint: 'https://peer.example/a2a/v1',
    public_key_json: {},
    agent_facts_json: {},
  });
  await db
    .insert(peerContacts)
    .values({ id: newId(), user_id: user.id, peer_id: peerId, added_via: 'manual' });
  return peerId;
}

// A fetch mock that acks outbound consult delivery and (when a peer signing key
// is registered) serves that key's DID document for inbound verification.
let restoreFetch: (() => void) | undefined;
function mockOutbound(opts: { didDocument?: unknown } = {}): void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // Match any DID-document URL: bare-domain signers resolve to
    // `/.well-known/did.json`, sub-identifier signers (e.g. peerb below) to
    // `/agents/<slug>/did.json`. Both end in `/did.json`.
    if (opts.didDocument && url.endsWith('/did.json')) {
      return Promise.resolve(Response.json(opts.didDocument));
    }
    if (url.includes('api.anthropic.com'))
      return Promise.resolve(new Response('{}', { status: 401 }));
    if (url.includes('peer.example')) {
      return Promise.resolve(
        Response.json({ message_id: 'remote-1', thread_id: 't', stream_url: '/s' }),
      );
    }
    return realFetch(input, init);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = realFetch;
  };
}

afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
  clearDIDCache();
});

describe('consult', () => {
  test('requires authentication', async () => {
    expect((await get(`${CONSULT}/x`)).status).toBe(401);
  });

  test('rejects consulting a non-contact peer (403)', async () => {
    await seedOwnAgent();
    const res = await post(`${CONSULT}/${newId()}`, {
      token: user.token,
      body: { question: 'hi' },
    });
    expect(res.status).toBe(403);
  });

  // Peer rows are global by DID, so a peer someone else connected to is a real,
  // resolvable peer_id. Consulting it must still be refused — otherwise one user
  // could spend a peer relationship they never established.
  test('rejects consulting a peer that belongs to another user (403)', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    // Hand the contact row to a different owner; the peer_agents row stays.
    const other = await seedUser();
    await getDb()
      .update(peerContacts)
      .set({ user_id: other.id })
      .where(eq(peerContacts.peer_id, peerId));

    const res = await post(`${CONSULT}/${peerId}`, {
      token: user.token,
      body: { question: 'hi' },
    });
    expect(res.status).toBe(403);
  });

  test('initiates a consult, signs+delivers, stores message as sent', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    mockOutbound();

    const res = await post(`${CONSULT}/${peerId}`, {
      token: user.token,
      body: { question: 'How do I rotate keys?' },
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('sent');

    const [stored] = await getDb()
      .select()
      .from(messages)
      .where(eq(messages.id, body.message_id))
      .limit(1);
    expect(stored?.delivery_status).toBe('sent');
    expect(stored?.sender_type).toBe('user');
  });

  test('records delivery failure as failed (502)', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    // No mock: outbound fetch to peer.example fails -> deliverConsult returns err.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(new Response('boom', { status: 500 }))) as unknown as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = realFetch;
    };

    const res = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'x' } });
    expect(res.status).toBe(502);
    expect((await res.json()).status).toBe('failed');
  });

  test('reply long-poll returns pending when no answer yet', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    mockOutbound();
    const sent = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'q' } });
    const { conversation_id, message_id } = await sent.json();

    const res = await get(`${CONSULT}/${conversation_id}/reply?after=${message_id}&wait=1`, {
      token: user.token,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('pending');
  });

  // The cursor used to lead on created_at, and the driver hands that back as a
  // millisecond JS Date after the column stored microseconds — so a reply from
  // the same millisecond as the question read as "later than" it whichever
  // order they were actually written in. The reply here is timestamped after
  // the question but minted before it, which is what that truncation looks
  // like from the query's side.
  test('a peer reply that predates the question is not returned as its answer', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    mockOutbound();
    const sent = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'q' } });
    const { conversation_id, message_id } = await sent.json();

    const [question] = await getDb()
      .select({ created_at: messages.created_at })
      .from(messages)
      .where(eq(messages.id, message_id))
      .limit(1);

    await getDb()
      .insert(messages)
      .values({
        // Sorts before the question's id, so it was minted before it.
        id: `0${'0'.repeat(25)}`,
        conversation_id,
        sender_type: 'peer_agent',
        sender_id: peerId,
        content: 'answer to something else',
        created_at: new Date((question?.created_at.getTime() ?? 0) + 500),
      });

    const res = await get(`${CONSULT}/${conversation_id}/reply?after=${message_id}&wait=1`, {
      token: user.token,
    });
    expect((await res.json()).status).toBe('pending');
  });

  test('peer answer via inbound /a2a/v1/messages is correlated and retrievable', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();

    // The peer's signing key, served via its mocked DID document.
    const peerKp = await generateEd25519KeyPair();
    const didDocument = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: PEER_DID,
      verificationMethod: [
        {
          id: PEER_KEY_ID,
          type: 'Ed25519VerificationKey2020',
          controller: PEER_DID,
          publicKeyMultibase: await publicKeyToMultibase(peerKp.publicKey),
        },
      ],
    };
    mockOutbound({ didDocument });

    const sent = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'q' } });
    const { conversation_id, message_id } = await sent.json();

    async function answer(content: string, questionId?: string) {
      // Peer's signed async answer carrying thread_id = conversation_id.
      const signed = await signRequest(
        new Request('http://localhost/a2a/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            from: PEER_DID,
            to: myAgentDid,
            thread_id: conversation_id,
            message: { type: 'answer', content, context: { question_id: questionId } },
          }),
        }),
        peerKp.privateKey,
        PEER_KEY_ID,
      );
      const inboundRes = await app.request(signed);
      expect(inboundRes.status).toBe(201);
    }
    const poll = async (id: string) =>
      (
        await get(`${CONSULT}/${conversation_id}/reply?after=${id}&wait=0`, { token: user.token })
      ).json();
    await answer('legacy sequential answer');
    expect((await poll(message_id)).message.content).toBe('legacy sequential answer');
    const ask = async (question: string) =>
      (await (await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question } })).json())
        .message_id as string;
    const first = await ask('first');
    const second = await ask('second');
    await answer('second answer', second);
    expect((await poll(first)).status).toBe('pending');
    await answer('first answer', first);
    expect((await poll(first)).message.content).toBe('first answer');
    expect((await poll(second)).message.content).toBe('second answer');
    const third = await ask('third');
    const fourth = await ask('fourth');
    await answer('unattributed legacy answer');
    expect((await poll(third)).status).toBe('pending');
    expect((await poll(fourth)).status).toBe('pending');
  });

  test('non-numeric wait does not hang (returns pending promptly)', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    mockOutbound();
    const sent = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'q' } });
    const { conversation_id, message_id } = await sent.json();

    const started = Date.now();
    const res = await get(`${CONSULT}/${conversation_id}/reply?after=${message_id}&wait=abc`, {
      token: user.token,
    });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('pending');
    // A garbage value must not loop forever (the NaN-deadline bug); it returns
    // immediately rather than polling.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test('unknown after cursor is rejected (400) rather than returning a stale reply', async () => {
    await seedOwnAgent();
    const peerId = await seedPeerContact();
    mockOutbound();
    const sent = await post(`${CONSULT}/${peerId}`, { token: user.token, body: { question: 'q' } });
    const { conversation_id } = await sent.json();

    const res = await get(
      `${CONSULT}/${conversation_id}/reply?after=01HZZZZZZZZZZZZZZZZZZZZZZZ&wait=1`,
      { token: user.token },
    );
    expect(res.status).toBe(400);
  });

  test('a connected peer cannot inject an answer into another peer thread', async () => {
    await seedOwnAgent();
    const peerAId = await seedPeerContact(); // consult target (did:web:peer.example)

    // Peer B: a different connected peer with its own signing key.
    const bDid = 'did:web:peerb.example:agents:peerb';
    const bKeyId = `${bDid}#key-1`;
    const db = getDb();
    const bPeerId = newId();
    await db.insert(peerAgents).values({
      id: bPeerId,
      did: bDid,
      endpoint: 'https://peerb.example/a2a/v1',
      public_key_json: {},
      agent_facts_json: {},
    });
    await db
      .insert(peerContacts)
      .values({ id: newId(), user_id: user.id, peer_id: bPeerId, added_via: 'manual' });

    const bKp = await generateEd25519KeyPair();
    // B's sub-identifier DID resolves to https://peerb.example/agents/peerb/did.json
    // (not the instance root); mockOutbound serves any */did.json, so B's doc is
    // returned when the resolver fetches it for signature verification.
    const bDoc = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: bDid,
      verificationMethod: [
        {
          id: bKeyId,
          type: 'Ed25519VerificationKey2020',
          controller: bDid,
          publicKeyMultibase: await publicKeyToMultibase(bKp.publicKey),
        },
      ],
    };
    mockOutbound({ didDocument: bDoc });

    // Start a consult with peer A -> conv1 (B is NOT a participant).
    const sent = await post(`${CONSULT}/${peerAId}`, {
      token: user.token,
      body: { question: 'q' },
    });
    const { conversation_id, message_id } = await sent.json();

    // B signs an answer targeting conv1.
    const signed = await signRequest(
      new Request('http://localhost/a2a/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          from: bDid,
          to: myAgentDid,
          thread_id: conversation_id,
          message: { type: 'answer', content: 'INJECTED by peer B' },
        }),
      }),
      bKp.privateKey,
      bKeyId,
    );
    const inbound = await app.request(signed);
    expect(inbound.status).toBe(201); // accepted, but routed to a fresh thread

    // conv1 must NOT surface B's message as the answer.
    const res = await get(`${CONSULT}/${conversation_id}/reply?after=${message_id}&wait=1`, {
      token: user.token,
    });
    expect((await res.json()).status).toBe('pending');
  });
});
