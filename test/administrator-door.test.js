import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { PASS_MS, VISIT_MS, audienceFor, createConsoleVerifier, createEnterHandler, createInstallStatusHandler, createVisitHandler, createVisitsHandler } from '../lib/administrator-door.js';
import { doorSettings, endVisit, readLink, visitIsOpen } from '../lib/administrator-visits.js';
import { createOwnerAuth } from '../lib/concierge/auth.js';
import { createOwnerDocumentsListHandler } from '../lib/owner-documents-list.js';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createCompanyDetailsHandler } from '../lib/company-details.js';
import { OWNER_COOKIE, createOwnerLogin } from '../lib/owner-login.js';
import { createInstallCaller, createOpenHandler, cleanStatus } from '../console/lib/installs.js';

const ISSUER = 'https://oidc.vercel.com/easy-street', PROJECT = 'prj_TheConsole0001', KID = 'test';
const keys = await generateKeyPair('RS256', { extractable: true });
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: KID, alg: 'RS256' }] });
const token = (audience, claims = {}, { issuer = ISSUER, key = keys.privateKey, at = Date.now() } = {}) => new SignJWT({ project_id: PROJECT, environment: 'production', ...claims }).setProtectedHeader({ alg: 'RS256', kid: KID }).setIssuer(issuer).setAudience(audience).setIssuedAt(Math.floor(at / 1000)).setExpirationTime(Math.floor(at / 1000) + 3600).sign(key);

function install(slug, host, env = {}) {
  const pg = new PGlite(), real = drizzle(pg);
  const state = { down: false };
  const db = new Proxy(real, { get: (target, name) => name === 'execute' ? query => { if (state.down) throw new Error('database unreachable'); return target.execute(query); } : target[name] });
  const settings = { TENANT_SLUG: slug, FRONTDESK_PUBLIC_ORIGIN: `https://${host}`, RECEPTIONIST_SESSION_SECRET: `made-up-session-secret-for-${slug}-only`, CONSOLE_PROJECT_ID: PROJECT, CONSOLE_ISSUER: ISSUER, ...env };
  const clock = { at: Date.now() }, now = () => clock.at, getDb = () => db;
  const verifyConsole = createConsoleVerifier({ env: settings, jwks });
  const requireOwner = createOwnerAuth({ env: settings, visitOpen: async (session, env) => doorSettings(env).open && visitIsOpen(db, session.visit, now()) });
  const visit = createVisitHandler({ getDb, verifyConsole, now }), enter = createEnterHandler({ getDb, env: settings, now });
  const address = `https://${host}`;
  return {
    pg, db, state, clock, settings, address, requireOwner,
    ask: async (bearer, body = { reason: 'Fix the greeting' }) => visit(new Request(`${address}/api/administrator/visit`, { method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) })),
    enter: code => enter(new Request(`${address}/api/administrator/enter`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }) })),
    visits: createVisitsHandler({ getDb, requireOwner, env: settings, now }),
    details: createCompanyDetailsHandler({ getDb, requireOwner, env: settings }),
    status: createInstallStatusHandler({ getDb, verifyConsole, env: settings, now }),
    mine: audienceFor(slug, host),
  };
}
const cookieOf = response => response.headers.get('set-cookie').split(';')[0];
const get = (url, cookie) => new Request(url, { headers: { cookie } });
const post = (url, cookie, body) => new Request(url, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('a visit is written down first, opens once within a minute, lasts an hour, and the owner reads it', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const pass = await (await one.ask(await token(one.mine))).json();
  assert.match(pass.code, /^[A-Za-z0-9_-]{43}$/);
  const row = (await one.pg.query('SELECT * FROM legacy_administrator_visits')).rows[0];
  assert.equal(row.reason, 'Fix the greeting'); assert.equal(row.entered_at, null); assert.ok(!JSON.stringify(row).includes(pass.code), 'only a fingerprint is kept');

  const entered = await one.enter(pass.code);
  assert.equal(entered.status, 303); assert.equal(entered.headers.get('location'), '/owner/');
  assert.match(entered.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict; Max-Age=3600$/);
  const cookie = cookieOf(entered);
  const who = await one.requireOwner(get(`${one.address}/api/company/visits`, cookie));
  assert.equal(who.subject, 'administrator');
  assert.equal((await one.enter(pass.code)).status, 403, 'the same pass again');

  const list = await (await one.visits(get(`${one.address}/api/company/visits`, cookie))).json();
  assert.deepEqual([list.viewer, list.visits.length, list.visits[0].state, list.visits[0].reason], ['administrator', 1, 'open', 'Fix the greeting']);
  one.clock.at += VISIT_MS + 1000;
  await assert.rejects(one.requireOwner(get(one.address, cookie)), { status: 401 });
  await one.pg.close();
});

test('a late pass, a made-up pass and a pass in the address open nothing', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const pass = await (await one.ask(await token(one.mine))).json();
  one.clock.at += PASS_MS + 1;
  assert.equal((await one.enter(pass.code)).status, 403);
  assert.equal((await one.enter('A'.repeat(43))).status, 403);
  assert.equal((await createEnterHandler({ getDb: () => one.db, env: one.settings })(new Request(`${one.address}/api/administrator/enter?code=${pass.code}`))).status, 405);
  await one.pg.close();
});

test('no record, no pass: a database that cannot write opens nothing', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  await one.ask(await token(one.mine));
  one.state.down = true;
  const refused = await one.ask(await token(one.mine));
  assert.equal(refused.status, 503); assert.equal((await refused.json()).code, undefined);
  await one.pg.close();
});

test('what is made out to one client is refused by every other', async () => {
  const one = install('hilltop', 'hilltop.example.com'), two = install('maple', 'maple.example.com');
  const forOne = await token(one.mine);
  assert.equal((await one.ask(forOne)).status, 200);
  assert.equal((await two.ask(forOne)).status, 401, 'the identity token');
  const pass = await (await one.ask(await token(one.mine))).json();
  await two.ask(await token(two.mine));
  assert.equal((await two.enter(pass.code)).status, 403, 'the one-time pass');
  const cookie = cookieOf(await one.enter(pass.code));
  await assert.rejects(two.requireOwner(get(two.address, cookie)), { status: 401 }, 'the session');
  assert.equal((await one.ask(await token(audienceFor('hilltop', 'look-alike.example.com')))).status, 401, 'right name, wrong address');
  assert.equal((await one.ask(await token([one.mine, two.mine]))).status, 401, 'made out to two');
  await one.pg.close(); await two.pg.close();
});

test('only the console\'s own live deployment is let in', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const stranger = await generateKeyPair('RS256');
  for (const [what, bearer] of Object.entries({
    'no token': '', 'another project': await token(one.mine, { project_id: 'prj_SomethingElse1' }), 'a preview of the console': await token(one.mine, { environment: 'preview' }),
    'another team': await token(one.mine, {}, { issuer: 'https://oidc.vercel.com/someone-else' }), 'signed by someone else': await token(one.mine, {}, { key: stranger.privateKey }), 'old': await token(one.mine, {}, { at: Date.now() - 2 * 3600_000 }),
  })) assert.equal((await one.ask(bearer)).status, 401, what);
  await one.pg.close();
});

test('an install that names no console has a closed door, and clearing the setting ends a visit under way', async () => {
  const closed = install('hilltop', 'hilltop.example.com', { CONSOLE_PROJECT_ID: '' });
  assert.equal((await closed.ask(await token(closed.mine))).status, 404);
  assert.equal((await closed.enter('A'.repeat(43))).status, 404);
  assert.equal((await closed.status(new Request(`${closed.address}/api/administrator/status`))).status, 404);
  const open = install('maple', 'maple.example.com');
  const cookie = cookieOf(await open.enter((await (await open.ask(await token(open.mine))).json()).code));
  await open.requireOwner(get(open.address, cookie));
  open.settings.CONSOLE_PROJECT_ID = '';
  await assert.rejects(open.requireOwner(get(open.address, cookie)), { status: 401 });
  await closed.pg.close(); await open.pg.close();
});

test('the owner ends a visit and it is over at once; the administrator can only end their own', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const cookies = []; for (let i = 0; i < 2; i++) cookies.push(cookieOf(await one.enter((await (await one.ask(await token(one.mine))).json()).code)));
  const url = `${one.address}/api/company/visits`;
  const { visits } = await (await one.visits(get(url, cookies[0]))).json();
  const mine = JSON.parse(Buffer.from(decodeURIComponent(cookies[0].split('=')[1]).split('.')[0], 'base64url')).visit;
  const other = visits.find(visit => visit.id !== mine).id;
  assert.equal((await one.visits(post(url, cookies[0], { action: 'end', id: other }))).status, 403);
  const asOwner = createVisitsHandler({ getDb: () => one.db, requireOwner: async () => ({ subject: 'owner' }), env: one.settings, now: () => one.clock.at });
  assert.equal((await asOwner(post(url, '', { action: 'end', id: mine }))).status, 200);
  await assert.rejects(one.requireOwner(get(url, cookies[0])), { status: 401 });
  await one.requireOwner(get(url, cookies[1]));
  assert.equal((await asOwner(post(url, '', { action: 'end', id: mine }))).status, 409);
  assert.equal((await (await asOwner(get(url, ''))).json()).visits.find(visit => visit.id === mine).endedBy, 'owner');
  await one.pg.close();
});

test('an administrator cannot reach the next hour by editing the cookie, and a visit that cannot be checked is not let through', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const cookie = cookieOf(await one.enter((await (await one.ask(await token(one.mine))).json()).code));
  const [name, value] = cookie.split('=');
  assert.equal(name, OWNER_COOKIE);
  const [body, signature] = decodeURIComponent(value).split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), subject: 'owner', exp: Date.now() + 1e10 })).toString('base64url');
  await assert.rejects(one.requireOwner(get(one.address, `${name}=${encodeURIComponent(`${forged}.${signature}`)}`)), { status: 401 });
  one.state.down = true;
  await assert.rejects(one.requireOwner(get(one.address, cookie)), { status: 503 });
  await one.pg.close();
});

test('a link handed out during a visit stops with the visit; the owner\'s own links do not', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const cookie = cookieOf(await one.enter((await (await one.ask(await token(one.mine))).json()).code));
  const list = createOwnerDocumentsListHandler({ getDb: () => one.db, requireOwner: one.requireOwner, env: one.settings, now: () => one.clock.at });
  await list(get(`${one.address}/api/owner/documents`, cookie));
  await one.pg.query("INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,status) VALUES (gen_random_uuid(),'c1','quote','A quote','Words','draft')");
  const linkFrom = async handler => new URL((await (await handler(get(`${one.address}/api/owner/documents`, cookie))).json()).documents[0].reviewUrl).searchParams.get('token');
  const his = await linkFrom(list);
  const owners = await linkFrom(createOwnerDocumentsListHandler({ getDb: () => one.db, requireOwner: async () => ({ subject: 'owner' }), env: one.settings, now: () => one.clock.at }));
  const read = value => readLink(value, { getDb: () => one.db, env: one.settings, now: () => one.clock.at });
  assert.equal((await read(his)).scope, 'review'); assert.equal((await read(owners)).scope, 'review');
  const { visits } = await (await one.visits(get(one.address, cookie))).json();
  await endVisit(one.db, visits[0].id, 'owner', one.clock.at);
  assert.equal(await read(his), null); assert.equal((await read(owners)).scope, 'review');
  for (const file of ['owner-documents', 'invoices', 'signoffs', 'jobs']) assert.ok(!/readOwnerToken\((url\.searchParams|form)\.get\('token'\)/.test(readFileSync(`lib/${file}.js`, 'utf8')), `lib/${file}.js reads its links through readLink`);
  await one.pg.close();
});

test('a draft written during a visit opens for the visit only; the link the owner is mailed is the owner\'s own', async () => {
  const one = install('hilltop', 'hilltop.example.com'), mailed = [];
  const cookie = cookieOf(await one.enter((await (await one.ask(await token(one.mine))).json()).code));
  const filled = await one.details(post(`${one.address}/api/company/details`, cookie, { version: '', details: { company: { name: 'Hilltop Plumbing', domain: '', logoUrl: '', brandColor: '#112233', timezone: 'America/Indiana/Indianapolis' }, owner: { signInEmail: 'rosa@example.com', notificationEmails: [], mobile: '' }, receptionist: { name: 'June', enabled: true, greeting: '', hours: '' } } }));
  assert.equal(filled.status, 200, await filled.clone().text());
  const papers = createOwnerDocumentHandler({ getDb: () => one.db, env: one.settings, now: () => one.clock.at, requireOwner: one.requireOwner, mail: async message => { mailed.push(message); return { id: 'm1' }; } });
  const made = await papers.create(new Request(`${one.address}/api/owner/new-document`, { method: 'POST', headers: { cookie, origin: one.address, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ kind: 'quote', title: 'Kitchen drain', content: 'Clear the kitchen drain.', recipient: 'pat@example.com' }) }));
  assert.equal(made.status, 303, await made.clone().text());
  const his = made.headers.get('location'), owners = mailed.map(message => /https:\S+document\?token=\S+/.exec(message.body)?.[0]).find(Boolean);
  assert.ok(owners, 'the owner is mailed a link');
  const status = async url => (await papers.document(new Request(url))).status;
  assert.deepEqual([await status(his), await status(owners)], [200, 200]);
  const { visits } = await (await one.visits(get(one.address, cookie))).json();
  await endVisit(one.db, visits[0].id, 'owner', one.clock.at);
  assert.deepEqual([await status(his), await status(owners)], [401, 200]);
  await one.pg.close();
});

test('an install that names no sign-in service of its own accepts no outside token', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const auth = createOwnerAuth({ baseURL: '', env: one.settings });
  await assert.rejects(auth(new Request(one.address, { headers: { authorization: 'Bearer a.b.c' } })), { status: 401, message: 'Sign in to the owner workspace.' });
  await one.pg.close();
});

test('signing out writes down that the administrator left', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  const cookie = cookieOf(await one.enter((await (await one.ask(await token(one.mine))).json()).code));
  const login = createOwnerLogin({ getDb: () => one.db, env: one.settings, now: () => one.clock.at });
  const left = await login(new Request(`${one.address}/api/owner/login`, { method: 'DELETE', headers: { cookie, origin: one.address } }));
  assert.equal(left.status, 200);
  assert.equal((await one.pg.query('SELECT ended_by FROM legacy_administrator_visits')).rows[0].ended_by, 'administrator');
  assert.equal(await endVisit(one.db, 'not an id', 'owner'), false);
  await one.pg.close();
});

test('the status answer says version and checks, and nothing about customers', async () => {
  const one = install('hilltop', 'hilltop.example.com');
  await one.pg.query('CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb, status text, platform jsonb, updated_at timestamptz DEFAULT now())');
  const answer = await one.status(new Request(`${one.address}/api/administrator/status`, { headers: { authorization: `Bearer ${await token(one.mine)}` } }));
  assert.equal(answer.status, 200);
  const data = await answer.json();
  assert.deepEqual(Object.keys(data).sort(), ['checks', 'companyDetails', 'failing', 'incidents', 'lastRun', 'running', 'slug']);
  assert.equal(data.slug, 'hilltop'); assert.equal(data.companyDetails, 'not saved');
  // Whatever else an install sends, the console passes on only the fields it knows.
  const cleaned = cleanStatus({ ...data, customers: ['x'], checks: [{ kind: 'page', target: '/', ok: 1, detail: 'd'.repeat(999), secret: 's' }], running: { version: '1', html: '<b>' } });
  assert.deepEqual(Object.keys(cleaned).sort(), ['checks', 'companyDetails', 'failing', 'incidents', 'lastRun', 'running']);
  assert.deepEqual(cleaned.checks[0], { kind: 'page', target: '/', ok: false, detail: 'd'.repeat(300), at: null });
  assert.deepEqual(cleaned.running, { version: '1', commit: '', environment: '' });
  await one.pg.close();
});

test('the console asks for the token of the client it is calling, follows no redirect, and says plainly what went wrong', async () => {
  const seen = [];
  const client = { slug: 'hilltop', address: 'https://hilltop.example.com', company: { name: 'Hilltop' } };
  const answers = { ok: () => Response.json({ fine: true }), 404: () => Response.json({}, { status: 404 }), 401: () => Response.json({}, { status: 401 }), page: () => new Response('<html>'), down: () => { throw new Error('no answer'); }, huge: () => new Response('x'.repeat(300_000)) };
  const caller = kind => createInstallCaller({ identityToken: async audience => { seen.push(audience); return 'T'; }, fetcher: async (url, init) => { assert.equal(init.redirect, 'error'); assert.equal(url, 'https://hilltop.example.com/x'); return answers[kind](); } });
  assert.deepEqual(await caller('ok')(client, '/x'), { fine: true });
  assert.deepEqual(seen, ['easy-street:hilltop:hilltop.example.com']);
  await assert.rejects(caller('404')(client, '/x'), /does not let this console in yet/);
  await assert.rejects(caller('401')(client, '/x'), /refused this console/);
  await assert.rejects(caller('down')(client, '/x'), /did not answer/);
  await assert.rejects(caller('page')(client, '/x'), /could not do that/);
  await assert.rejects(caller('huge')(client, '/x'), /could not do that/);
  await assert.rejects(caller('ok')({ ...client, address: '' }, '/x'), /no install yet/);
  assert.equal(typeof createOpenHandler, 'function');
});
