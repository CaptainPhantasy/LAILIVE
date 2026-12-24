import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { cleanAddress, createClientsHandler } from '../console/lib/clients.js';
import { createHealthHandler, createOpenHandler } from '../console/lib/installs.js';
import { ensureStore } from '../console/lib/store.js';
import { createFlipspeakAccessHandler, hashCode } from '../lib/flipspeak-access.js';
import { checkClient, defaultClient, marksFor, tidyAddress } from '../console/src/model.js';

const ORIGIN = 'https://console.example.com', env = { CONSOLE_ORIGIN: ORIGIN };
const client = (slug, name, over = {}) => ({ ...defaultClient(), slug, company: { name }, ...over });
async function setup({ signedIn = true } = {}) {
  const pg = new PGlite(), db = drizzle(pg), getDb = () => db;
  await ensureStore(db);
  const requireAdministrator = async () => { if (!signedIn) throw Object.assign(new Error('Sign in to the console.'), { status: 401 }); return { hash: 'h' }; };
  const touches = [];
  const confirm = async (body, purpose) => { if (body.confirm !== 'touched') throw Object.assign(new Error('That took too long or was already used. Try again.'), { status: 403 }); touches.push(purpose); };
  const handler = createClientsHandler({ getDb, requireAdministrator, confirm, env });
  const send = async (body, origin = ORIGIN) => { const response = await handler(new Request(`${ORIGIN}/api/clients`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })); return { status: response.status, ...(await response.json()) }; };
  const list = async () => (await (await handler(new Request(`${ORIGIN}/api/clients`))).json()).clients;
  return { pg, db, getDb, requireAdministrator, handler, send, list, touches };
}

test('an address is a plain https site and nothing that points inside a network', () => {
  for (const [given, kept] of [['', ''], ['Example.com', 'https://example.com'], ['https://a.example.com/', 'https://a.example.com']]) assert.equal(cleanAddress(given), kept);
  for (const bad of ['http://example.com', 'https://example.com/owner', 'https://example.com?x=1', 'https://user:pw@example.com', 'https://example.com:8443', 'https://127.0.0.1', 'https://2130706433', 'https://[::1]', 'https://localhost', 'https://printer.local', 'https://db.internal', 'https://box.tail1234.ts.net', 'https://metadata', 'javascript:alert(1)', 'https://exa mple.com']) assert.equal(cleanAddress(bad), null, bad);
  assert.equal(tidyAddress('example.com'), 'https://example.com'); assert.equal(tidyAddress('http://example.com'), null);
});

test('a name puts a company on the waiting list; live needs an address; one address, one client', async () => {
  const t = await setup();
  assert.equal((await t.send({ action: 'create', record: client('maple', 'Maple Drain') })).status, 200);
  assert.deepEqual((await t.list()).map(item => [item.slug, item.status]), [['maple', 'waiting']]);
  const live = await t.send({ action: 'create', record: client('hilltop', 'Hilltop', { status: 'ready' }) });
  assert.equal(live.status, 400); assert.equal(live.issues[0].path, 'address');
  assert.equal((await t.send({ action: 'create', record: client('hilltop', 'Hilltop', { status: 'ready', address: 'hilltop.example.com' }) })).status, 200);
  const twin = await t.send({ action: 'create', record: client('other', 'Other', { address: 'https://hilltop.example.com' }) });
  assert.equal(twin.status, 409); assert.match(twin.error, /Hilltop already uses that address/);
  assert.equal((await t.send({ action: 'create', record: client('maple', 'Maple again') })).status, 409);
  await t.pg.close();
});

test('two windows do not write over each other; archive and restore bring back what was', async () => {
  const t = await setup();
  await t.send({ action: 'create', record: client('hilltop', 'Hilltop', { status: 'provisioning' }) });
  const { version, ...record } = (await t.list())[0];
  assert.equal((await t.send({ action: 'update', slug: 'hilltop', version, record: { ...record, company: { name: 'Hilltop Plumbing' } } })).status, 200);
  assert.equal((await t.send({ action: 'update', slug: 'hilltop', version, record })).status, 409);
  await t.send({ action: 'archive', slug: 'hilltop' }); assert.equal((await t.list())[0].status, 'archived');
  await t.send({ action: 'restore', slug: 'hilltop' }); const back = (await t.list())[0];
  assert.deepEqual([back.status, back.company.name, back.archivedFrom], ['provisioning', 'Hilltop Plumbing', undefined]);
  await t.pg.close();
});

test('two saves at the same moment: one is kept, the other is told; a save never undoes an archive', async () => {
  const t = await setup();
  await t.send({ action: 'create', record: client('hilltop', 'Hilltop') });
  const { version, ...record } = (await t.list())[0];
  const named = name => ({ action: 'update', slug: 'hilltop', version, record: { ...record, company: { name } } });
  const both = await Promise.all([t.send(named('First')), t.send(named('Second'))]);
  assert.deepEqual(both.map(answer => answer.status).sort(), [200, 409]);
  assert.equal((await t.list())[0].company.name, both[0].status === 200 ? 'First' : 'Second');
  const next = (await t.list())[0], { version: now, ...later } = next;
  const pair = await Promise.all([t.send({ action: 'update', slug: 'hilltop', version: now, record: { ...later, company: { name: 'Third' } } }), t.send({ action: 'archive', slug: 'hilltop' })]);
  const after = (await t.list())[0];
  assert.equal(pair.filter(answer => answer.status === 200).length, 1);
  assert.equal(after.status === 'archived', pair[1].status === 200);
  await t.pg.close();
});

test('rename moves the client and its crew code together, until its install has an address', async () => {
  const t = await setup();
  await t.send({ action: 'create', record: client('hiltop', 'Hilltop') });
  await t.pg.query('INSERT INTO flipspeak_access(slug,code_hash,enabled) VALUES ($1,$2,true)', ['hiltop', hashCode('ABCD-EFGH-JKLM')]);
  assert.equal((await t.send({ action: 'rename', from: 'hiltop', to: 'hilltop' })).status, 200);
  assert.deepEqual((await t.pg.query('SELECT slug FROM flipspeak_access')).rows, [{ slug: 'hilltop' }]);
  const { version, ...record } = (await t.list())[0];
  const moved = { action: 'update', slug: 'hilltop', version, record: { ...record, status: 'ready', address: 'https://hilltop.example.com' } };
  assert.equal((await t.send(moved)).status, 403, 'a new address takes the passkey, not only a signed-in browser');
  assert.equal((await t.send({ ...moved, confirm: 'touched' })).status, 200); assert.deepEqual(t.touches, ['address:hilltop']);
  assert.equal((await t.send({ action: 'rename', from: 'hilltop', to: 'hill' })).status, 409);
  // FlipSpeak's own question, answered from the console's list.
  const access = createFlipspeakAccessHandler({ getDb: t.getDb, verifyCaller: async () => ({}) });
  const ask = async () => (await access(new Request(`${ORIGIN}/api/flipspeak/access`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'abcd efgh jklm' }) }))).json();
  assert.deepEqual(await ask(), { account: { slug: 'hilltop', name: 'Hilltop' } });
  await t.send({ action: 'archive', slug: 'hilltop' }); assert.deepEqual(await ask(), { error: 'Not recognized.' });
  await t.pg.close();
});

test('signed out, or from another site, nothing is read or changed', async () => {
  const out = await setup({ signedIn: false });
  assert.equal((await out.handler(new Request(`${ORIGIN}/api/clients`))).status, 401);
  assert.equal((await out.send({ action: 'create', record: client('x1', 'X One') })).status, 401);
  const t = await setup();
  assert.equal((await t.send({ action: 'create', record: client('x1', 'X One') }, 'https://evil.example')).status, 403);
  assert.equal((await t.send({ action: 'constructor' })).status, 400);
  assert.deepEqual(await t.list(), []);
  await out.pg.close(); await t.pg.close();
});

test('opening asks for the passkey first, then for a pass, and refuses an install that answers under another name', async () => {
  const t = await setup();
  await t.send({ action: 'create', record: client('hilltop', 'Hilltop', { status: 'ready', address: 'https://hilltop.example.com' }) });
  const order = [];
  const open = (confirmOk = true, code = 'c'.repeat(43)) => createOpenHandler({ getDb: t.getDb, requireAdministrator: t.requireAdministrator, env, confirm: async (body, purpose) => { order.push(purpose); if (!confirmOk) throw Object.assign(new Error('That passkey was not accepted. Try again.'), { status: 403 }); }, call: async (item, path, init) => { order.push(`${item.slug}${path}`); assert.deepEqual(init.body, { reason: 'why' }); return { code, enter: 'https://evil.example/' }; } })(new Request(`${ORIGIN}/api/open`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'hilltop', reason: 'why' }) }));
  assert.deepEqual(await (await open()).json(), { enter: 'https://hilltop.example.com/api/administrator/enter', code: 'c'.repeat(43) }, 'the address is ours, never the install\'s answer');
  assert.deepEqual(order, ['open:hilltop', 'hilltop/api/administrator/visit']);
  order.length = 0; assert.equal((await open(false)).status, 403); assert.deepEqual(order, ['open:hilltop'], 'no passkey, no question to the install');
  assert.equal((await open(true, '<script>')).status, 502);
  const health = createHealthHandler({ getDb: t.getDb, requireAdministrator: t.requireAdministrator, call: async () => ({ slug: 'someone-else' }) });
  assert.equal((await health(new Request(`${ORIGIN}/api/health?client=hilltop`))).status, 502);
  await t.pg.close();
});

test('the console stores no customer, no key and no money, and a client\'s build has none of the console', async () => {
  const t = await setup();
  const tables = (await t.pg.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).rows.map(row => row.table_name);
  assert.deepEqual(tables, ['console_attempts', 'console_challenges', 'console_events', 'console_passkeys', 'console_recovery_codes', 'console_sessions', 'console_setup_phrases', 'flipspeak_access', 'legacy_tenants']);
  assert.ok((await t.pg.query(`SELECT bool_and(relrowsecurity) AS on FROM pg_class WHERE relname = ANY($1)`, [tables])).rows[0].on);
  assert.equal((await t.send({ action: 'create', record: { ...client('x1', 'X One'), apiKey: 'k' } })).status, 400, 'a field nobody asked for is refused');
  await t.pg.close();
  const build = readFileSync('build-vercel.mjs', 'utf8'); assert.ok(!/console\/(src|public|lib|api)/.test(build));
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(item => item.isDirectory() ? walk(`${dir}/${item.name}`) : [`${dir}/${item.name}`]);
  for (const file of walk('api').filter(name => name.endsWith('.js'))) assert.ok(!/console\/lib/.test(readFileSync(file, 'utf8')), file);
  assert.deepEqual(JSON.parse(readFileSync('console/vercel.json', 'utf8')).crons, undefined, 'the console runs no scheduled jobs');
});

test('the page\'s own checks and marks', () => {
  assert.deepEqual(Object.keys(checkClient(client('hilltop', 'Hilltop'))), []);
  assert.deepEqual(Object.keys(checkClient(client('H!', 'H', { status: 'ready' }), { mobileOk: false })).sort(), ['address', 'company-name', 'contact-mobile', 'slug']);
  const marks = marksFor(client('hilltop', 'Hilltop'), new Map([['hilltop', { hasCode: true, enabled: true, live: false }]]));
  assert.deepEqual([marks.client.note, marks.plan.note, marks.flipspeak.note, marks.setup.note], ['No address yet', 'None on', 'Client not in service', 'Not started']);
});
