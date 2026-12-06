import { describe, expect, test } from 'bun:test';
import { GatewayClient } from './gateway-client.js';

import { askMultiple } from './tools/advanced.js';
import { askAgent } from './tools/consult.js';

const cfg = {
  gatewayUrl: 'http://gw',
  username: 'u',
  password: 'p',
  defaultWaitSeconds: 25,
  projectId: 'test-project',
};

function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
  return (async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
}

describe('GatewayClient', () => {
  test('both consult tools preserve the ticket from a delivery failure', async () => {
    const client = new GatewayClient(
      { ...cfg, apiToken: 'token' },
      fakeFetch(() =>
        Response.json(
          {
            conversation_id: 'c1',
            message_id: 'm1',
            error: 'peer_no_endpoint',
            status: 'failed',
          },
          { status: 502 },
        ),
      ),
    );
    const input = { question: 'q', waitSeconds: 0 };
    const failure = {
      status: 'failed' as const,
      conversationId: 'c1',
      messageId: 'm1',
      error: 'peer_no_endpoint',
    };
    expect(await askAgent(client, { ...input, peerId: 'p' })).toEqual(failure);
    expect(await askMultiple(client, { ...input, peerIds: ['p'] })).toEqual([
      { ...failure, peerId: 'p' },
    ]);
  });

  test('logs in lazily and attaches the bearer token', async () => {
    const calls: string[] = [];
    const client = new GatewayClient(
      cfg,
      fakeFetch((url, init) => {
        calls.push(url);
        if (url.endsWith('/api/v1/auth/login')) {
          return new Response(JSON.stringify({ access_token: 'tok-1' }), { status: 200 });
        }
        const headers = init?.headers as Record<string, string> | undefined;
        expect(headers?.authorization).toBe('Bearer tok-1');
        return new Response(JSON.stringify({ contacts: [] }), { status: 200 });
      }),
    );

    const res = await client.get<{ contacts: unknown[] }>('/api/v1/contacts');
    expect(res).toEqual({ contacts: [] });
    expect(calls[0]).toContain('/auth/login');
  });

  test('re-logs in once on 401 then retries', async () => {
    let unauthorizedOnce = false;
    let logins = 0;
    const client = new GatewayClient(
      cfg,
      fakeFetch((url) => {
        if (url.endsWith('/auth/login')) {
          logins++;
          return new Response(JSON.stringify({ access_token: `tok-${logins}` }), { status: 200 });
        }
        if (!unauthorizedOnce) {
          unauthorizedOnce = true;
          return new Response('nope', { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const res = await client.get<{ ok: boolean }>('/api/v1/contacts');
    expect(res).toEqual({ ok: true });
    expect(logins).toBe(2);
  });
});

test('device API credentials are used directly and rejected credentials never fall back to passwords', async () => {
  const calls: string[] = [];
  const client = new GatewayClient(
    { ...cfg, apiToken: 'cfr_device', password: '' },
    fakeFetch((url, init) => {
      calls.push(url);
      expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
        'Bearer cfr_device',
      );
      return new Response('{}', { status: 401 });
    }),
  );
  await expect(client.get('/api/v1/contacts')).rejects.toThrow('401');
  expect(calls).toHaveLength(1);
  expect(calls[0]).not.toContain('/auth/login');
});
