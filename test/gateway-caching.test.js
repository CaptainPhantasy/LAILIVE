import test from 'node:test';
import assert from 'node:assert/strict';
import { createGeneration } from '../lib/concierge/generation.js';
import { createBoardHandler } from '../lib/board-handler.js';
import { gatewayProviderOptions } from '../lib/gateway.js';

// Network-free. The pinned Gateway SDK sends through globalThis.fetch unless a
// transport is supplied, so replacing it captures the exact body each call site
// posts. The stub answers with the Gateway's own 401 body: nothing leaves the
// machine, and no test needs live provider traffic.
function captureModelRequests() {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ error: { message: 'Test transport stopped', type: 'authentication_error' } }, { status: 401 });
  };
  return { requests, restore: () => { globalThis.fetch = original; } };
}

const gatewayOptionsOf = request => request.body?.providerOptions?.gateway;
const stoppedTransport = error => error.name === 'GatewayAuthenticationError';

test('the shared Gateway options add caching without dropping other Gateway keys', () => {
  assert.deepEqual(gatewayProviderOptions(), { gateway: { caching: 'auto' } });
  assert.deepEqual(
    gatewayProviderOptions({ gateway: { models: ['openai/gpt-5.6-terra'] } }),
    { gateway: { caching: 'auto', models: ['openai/gpt-5.6-terra'] } },
  );
});

test('both concierge generation call sites request automatic caching', async t => {
  const { requests, restore } = captureModelRequests();
  t.after(restore);
  const generation = createGeneration({ AI_GATEWAY_API_KEY: 'fixture-gateway-key' });
  const calls = [
    ['identify', () => generation.identify('My name is Ann and I run Acme Roofing.')],
    ['chat', () => generation.chat({ messages: [{ role: 'user', content: 'What do you do?' }], serviceIds: [] })],
  ];
  for (const [site, run] of calls) {
    const before = requests.length;
    await assert.rejects(run(), stoppedTransport);
    assert.equal(requests.length, before + 1, `${site} must send exactly one model request`);
    assert.deepEqual(gatewayOptionsOf(requests.at(-1)), { caching: 'auto' }, `${site} must request automatic caching`);
  }
});

test('the Board sends DeepSeek and automatic caching together', async () => {
  let options;
  const handler = createBoardHandler({
    env: { AI_GATEWAY_API_KEY: 'fixture-gateway-key' },
    streamText: input => { options = input; return { textStream: (async function* () { yield 'Report.' })() }; },
  });
  const response = await handler(new Request('https://legacyai.space/api/board', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'Should we add a second service truck?' }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(options.providerOptions, { gateway: { caching: 'auto', only: ['deepseek'] } });
  assert.equal(options.model, 'deepseek/deepseek-v4.1-flash-1214');
});
