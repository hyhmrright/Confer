// Live round-trip against a running gateway: register a throwaway user, then
// drive the real GatewayClient + tools to prove the MCP HTTP/auth path and that
// the consult route logic executes. Requires gateway reachable at CONFER_GATEWAY_BASE.
import assert from 'node:assert/strict';
import { GatewayClient, GatewayHttpError } from '../src/gateway-client.js';
import { askAgent } from '../src/tools/consult.js';
import { listAgents } from '../src/tools/discovery.js';
import { whoami } from '../src/tools/ops.js';

const base = (process.env.CONFER_GATEWAY_BASE ?? 'http://localhost').replace(/\/$/, '');
const username = `mcpsmoke_${Date.now().toString(36)}`;
const password = 'Smoke-Pass-123456';

async function main(): Promise<void> {
  const reg = await fetch(`${base}/api/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password, device_id: 'mcp-smoke' }),
  });
  if (!reg.ok) throw new Error(`register failed: ${reg.status} ${await reg.text()}`);

  const client = new GatewayClient({
    gatewayUrl: base,
    username,
    password,
    defaultWaitSeconds: 1,
  });

  assert.equal(
    (await whoami(client)).acting_as,
    username,
    'whoami must return the registered user',
  );

  const agents = await listAgents(client);
  assert.equal(agents.length, 0, 'new account must have no contacts');

  // Consulting a non-contact peer must be rejected by the live route (403 ->
  // gateway-client throws). Proves the consult endpoint logic runs end-to-end.
  await assert.rejects(
    askAgent(client, {
      peerId: '01HZZZZZZZZZZZZZZZZZZZZZZZ',
      question: 'ping',
      waitSeconds: 0,
    }),
    (error) => error instanceof GatewayHttpError && error.status === 403,
    'consulting a non-contact must return HTTP 403',
  );

  console.log('LIVE SMOKE PASS');
}

main().catch((e) => {
  console.error('LIVE SMOKE ERROR:', e instanceof Error ? e.message : e);
  process.exit(1);
});
