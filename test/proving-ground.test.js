import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import vm from 'node:vm';
import { lookup as promisedLookup } from 'node:dns/promises';
import { provingPage, mailFrame } from '../scripts/proving-ground/page.mjs';
import { seedTestData } from '../scripts/proving-ground/seed.mjs';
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

test('refuses native sockets and DNS lookups for anything but this machine, and logs them', async () => {
  const outside = createOutside({ localOrigin: 'http://127.0.0.1:1', env: {}, log: () => {}, realFetch: async () => new Response('local') });
  const connect = net.Socket.prototype.connect;
  const local = http.createServer((req, res) => res.end('here'));
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  const restore = outside.guard();
  try {
    const refused = socket => new Promise(resolve => { socket.on('error', resolve); socket.on('secureConnect', () => resolve(null)); socket.on('connect', () => resolve(null)); socket.on('response', () => resolve(null)); });
    // The monitor's certificate check (node:tls) and competitor research (node:https, node:dns/promises).
    const certificate = await refused(tls.connect({ host: 'legacyai.space', port: 443, servername: 'legacyai.space' }));
    assert.equal(certificate?.message, 'legacyai.space is not connected in proving ground');
    const page = https.request({ hostname: 'competitor.example', path: '/', lookup: (host, options, callback) => callback(null, [{ address: '203.0.113.7', family: 4 }]) });
    page.end();
    assert.equal((await refused(page))?.message, 'competitor.example is not connected in proving ground');
    assert.equal((await refused(net.connect(443, '203.0.113.7')))?.code, 'ECONNREFUSED', 'a bare public address is refused too');
    await assert.rejects(promisedLookup('competitor.example', { all: true }), { code: 'ENOTFOUND', message: 'competitor.example is not connected in proving ground' });
    assert.equal((await new Promise(resolve => dns.lookup('api.stripe.com', error => resolve(error))))?.message, 'Stripe is not connected in proving ground');
    await assert.rejects(dns.promises.resolveTxt('legacyai.space'), { code: 'ENOTFOUND' });
    // This machine still answers: the proving ground's own server and its database need it.
    assert.equal(await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: local.address().port }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject)), 200);
    assert.equal((await promisedLookup('127.0.0.1')).address, '127.0.0.1');
    assert.deepEqual(outside.calls.map(call => `${call.method} ${call.url}`), ['CONNECT tcp://legacyai.space:443', 'CONNECT tcp://competitor.example:443', 'CONNECT tcp://203.0.113.7:443', 'DNS dns://competitor.example', 'DNS dns://api.stripe.com', 'DNS dns://legacyai.space']);
    assert.ok(outside.calls.every(call => /^blocked: .+ is not connected in proving ground$/.test(call.outcome)));
  } finally { restore(); await new Promise(resolve => local.close(resolve)); }
  assert.equal(net.Socket.prototype.connect, connect, 'the guard is removed when the proving ground closes');
});

test('captured HTML mail opens its links in a new tab, because the pages they lead to refuse to be framed', () => {
  assert.equal(mailFrame('<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><a href="/x">Approve this quote</a></body></html>'), '<!doctype html><html lang="en"><head><base target="_blank"><meta charset="utf-8"></head><body><a href="/x">Approve this quote</a></body></html>');
  assert.equal(mailFrame('<pre>plain</pre>'), '<base target="_blank"><pre>plain</pre>');
});

// The captured-mail page's own script, run against the few page objects it touches.
function openConsole({ hash, wide }) {
  const message = { id: 2, at: new Date().toISOString(), via: 'Resend', from: 'a@example.test', to: ['b@example.test'], subject: 'Quote', text: 'Hello', html: '<p>Hello</p>', replyTo: '', attachments: [] };
  const html = provingPage({ mail: [{ ...message, id: 1 }, message], calls: [], crons: ['/api/owner/digest'], cronRuns: [], toLocal: value => value, ai: false });
  const script = html.match(/<script>([\s\S]*?)<\/script><\/body>/)[1];
  const element = (extra = {}) => ({ hidden: false, dataset: {}, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }, querySelector: () => null, scrollIntoView() {}, ...extra });
  const letters = [2, 1].map(id => element({ id: `mail-${id}`, hidden: true }));
  const rows = [2, 1].map(id => element({ dataset: { mail: String(id) } }));
  const byId = { pick: element(), back: element(), reader: element(), ...Object.fromEntries(letters.map(letter => [letter.id, letter])) };
  const reading = new Set();
  const address = { hash };
  const context = { location: address, scrollTo() {}, matchMedia: query => ({ matches: query.includes('max-width') ? !wide : wide }), history: { replaceState: (state, title, url) => { address.hash = url === '#' ? '' : url; } },
    document: { body: { classList: { add: name => reading.add(name), remove: name => reading.delete(name) } }, getElementById: id => byId[id] || null, querySelectorAll: selector => selector === '.letter' ? letters : selector === '.row' ? rows : [], querySelector: selector => selector === '.row' ? rows[0] : null } };
  vm.runInNewContext(script, context);
  return { hash: address.hash, address, shown: letters.filter(letter => !letter.hidden).map(letter => letter.id), reading: reading.has('reading'), rows };
}

test('a link to a section of the captured-mail page keeps its section', () => {
  for (const hash of ['#outside', '#scheduled', '']) {
    const desktop = openConsole({ hash, wide: true });
    assert.equal(desktop.hash, hash, `desktop keeps ${hash || 'a bare address'}`);
    assert.deepEqual(desktop.shown, ['mail-2'], 'and still shows the newest message beside the list');
    const phone = openConsole({ hash, wide: false });
    assert.equal(phone.hash, hash);
    assert.deepEqual(phone.shown, [], 'a phone shows the list until a message is chosen');
  }
  for (const wide of [true, false]) assert.deepEqual(openConsole({ hash: '#mail-1', wide }).shown, ['mail-1'], 'a link to one message opens that message');
  const chosen = openConsole({ hash: '#outside', wide: true });
  chosen.rows[1].onclick();
  assert.equal(chosen.address.hash, '#mail-1', 'choosing a message is what changes the address');
});

test('creating the test data never calls the scheduled digest, at any hour', async () => {
  // In a digest hour (noon and 6 pm in Indianapolis) one call to the digest route sends the
  // scheduled digest and uses up that hour's only slot, so the seed must not make one.
  const targets = [], statements = [];
  const dispatch = async ({ target }) => { targets.push(target); return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'session=test; Path=/' } }); };
  const pglite = { exec: async statement => { statements.push(statement); }, query: async () => ({ rows: [{}] }) };
  await seedTestData({ dispatch, withSecret: () => ({}), pglite, log: () => {}, password: 'test' });
  assert.ok(targets.length > 10, 'the seed went through the application routes');
  assert.deepEqual(targets.filter(target => target.startsWith('/api/owner/digest')), []);
  assert.ok(statements.some(statement => statement.startsWith('CREATE TABLE IF NOT EXISTS legacy_assistant_events (id uuid PRIMARY KEY') && statement.endsWith('created_at timestamptz NOT NULL DEFAULT now())')), "the events table comes from the application's own statement in lib/assistant.js");
});
