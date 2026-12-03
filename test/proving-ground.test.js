import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { apiRoutes, matchApi, headersFor, cronPaths, staticFile } from '../scripts/proving-ground/routes.mjs';
import { createOutside, PUBLIC_ORIGIN, OWNER_WEBHOOK, AI_REFUSAL } from '../scripts/proving-ground/outside.mjs';

const root = path.resolve('.');
const rel = route => route && path.relative(root, route.file).split(path.sep).join('/');

test('routes each request to the function file Vercel would choose', () => {
  const routes = apiRoutes(root);
  assert.equal(rel(matchApi(routes, '/api/owner/login')), 'api/owner/login.js');
  assert.equal(rel(matchApi(routes, '/api/owner/login/')), 'api/owner/login.js');
  assert.equal(rel(matchApi(routes, '/api/receptionist-agent')), 'api/receptionist-agent.js');
  assert.equal(rel(matchApi(routes, '/api/receptionist-agent/swaig/book')), 'api/receptionist-agent/[...path].js');
  assert.equal(rel(matchApi(routes, '/api/concierge')), 'api/concierge.js');
  assert.equal(rel(matchApi(routes, '/api/concierge/catalog')), 'api/concierge/catalog.js');
  assert.equal(matchApi(routes, '/api/owner/nope'), null);
  assert.equal(matchApi(routes, '/api/owner/login/extra'), null);
});

test('applies vercel.json headers and lists its cron paths', () => {
  const config = { headers: [{ source: '/owner/(.*)', headers: [{ key: 'X-Robots-Tag', value: 'noindex' }] }, { source: '/(.*)', headers: [{ key: 'X-Content-Type-Options', value: 'nosniff' }] }], crons: [{ path: '/api/owner/digest' }, { path: '/api/owner/digest' }, { path: '/api/owner/monitor' }] };
  assert.deepEqual(headersFor(config, '/owner/'), { 'x-robots-tag': 'noindex', 'x-content-type-options': 'nosniff' });
  assert.deepEqual(headersFor(config, '/'), { 'x-content-type-options': 'nosniff' });
  assert.deepEqual(cronPaths(config), ['/api/owner/digest', '/api/owner/monitor']);
});

test('serves a folder with or without its trailing slash and never leaves dist', () => {
  const dist = path.join(root, 'dist');
  assert.equal(staticFile(dist, '/owner'), path.join(dist, 'owner', 'index.html'));
  assert.equal(staticFile(dist, '/owner/'), path.join(dist, 'owner', 'index.html'));
  assert.equal(staticFile(dist, '/no-such-page'), null);
  assert.equal(staticFile(dist, '/../package.json'), null);
  assert.equal(staticFile(dist, '/%E0%A4%A'), null);
});

test('captures mail, blocks every other service, and never calls the network', async () => {
  const real = [];
  const outside = createOutside({ localOrigin: 'http://127.0.0.1:1', env: {}, log: () => {}, realFetch: async (url, init) => { real.push(String(url)); return new Response('local'); } });
  const send = (body, key) => outside.fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body) });
  const message = { from: 'Darla <darla@legacyai.space>', to: ['customer@example.test'], subject: 'Quote', text: 'Hello', html: '<p>Hello</p>', attachments: [{ path: `${PUBLIC_ORIGIN}/api/frontdesk/document?token=x`, filename: 'quote.pdf' }] };
  assert.equal((await send(message, 'k1')).status, 200);
  assert.equal((await send(message, 'k1')).status, 200, 'a retry with the same key answers as the first send did');
  assert.equal(outside.mail.length, 1, 'and is not captured twice');
  const reused = await send({ ...message, subject: 'Different' }, 'k1');
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).name, 'invalid_idempotent_request');
  assert.equal(outside.mail[0].attachments[0].filename, 'quote.pdf');
  await outside.fetch(OWNER_WEBHOOK, { method: 'POST', body: JSON.stringify({ to: 'a@example.test, b@example.test', subject: 'Notice', body: 'Text' }) });
  assert.deepEqual(outside.mail[1].to, ['a@example.test', 'b@example.test']);
  for (const [url, name] of [['https://api.stripe.com/v1/checkout/sessions', 'Stripe'], ['https://legacyai.signalwire.com/api/laml', 'SignalWire'], ['https://api.mail.hostinger.com/api/v1/x', 'Hostinger'], ['https://mcp.zapier.com/api/mcp', 'Zapier'], ['https://index.svc.pinecone.io/query', 'Pinecone'], ['https://api.resend.com/domains', 'Resend'], ['https://legacyai.space/', 'legacyai.space']]) {
    const response = await outside.fetch(url, { method: 'POST', body: '{}' });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, `${name} is not connected in proving ground`);
  }
  const ai = await outside.fetch('https://ai-gateway.vercel.sh/v1/ai/language-model', { method: 'POST', body: '{}' });
  assert.equal(ai.status, 503);
  assert.equal((await ai.json()).error.message, AI_REFUSAL);
  assert.deepEqual(real, [], 'nothing reached the network');
  await outside.fetch(`${PUBLIC_ORIGIN}/api/frontdesk/document?token=x`);
  assert.deepEqual(real, ['http://127.0.0.1:1/api/frontdesk/document?token=x'], "the app's own public address is answered by the local server");
});

test('passes AI requests through only when a key is already in the environment', async () => {
  const real = [];
  const outside = createOutside({ localOrigin: 'http://127.0.0.1:1', env: { AI_GATEWAY_API_KEY: 'present' }, log: () => {}, realFetch: async url => { real.push(String(url)); return new Response('{}'); } });
  assert.equal((await outside.fetch('https://ai-gateway.vercel.sh/v1/ai/language-model', { method: 'POST', body: '{}' })).status, 200);
  assert.equal(real.length, 1);
});
