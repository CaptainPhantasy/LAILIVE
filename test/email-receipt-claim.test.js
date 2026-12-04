import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { createAdminTenantsHandler } from '../lib/platform-admin.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Production, 2026-12-04 00:01Z: a scheduled sweep logged "Failed query: INSERT INTO
// legacy_owner_email_receipts ..." after 17 seconds. These tests pin what a database
// that cannot be reached for a moment may and may not do to an owner's email.
const base = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const source = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=s1;\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: Owner <${from}>\r\nSubject: x\r\n\r\nbody`;
const message = (uid, from, text) => ({ uid, from: { address: from }, subject: 'quote for pat', messageId: `<rc${uid}@g>`, date: new Date().toISOString(), source: source(from), text });
function mailbox(messages) {
  return async url => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source: raw, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const found = messages.find(item => item.uid === Number(match?.[1]));
    if (!found) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(found.source);
    if (match[2] === '/text') return Response.json({ data: { text: found.text, html: '' } });
    return Response.json({ data: found });
  };
}
const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
const reading = { kind: 'quote', title: 'Mowing', content: 'Weekly mowing for the season.', items: [{ description: 'Weekly mowing', qty: 1, unit_price: 45 }], fields: { client: { name: 'Pat Rivera' } } };
const TEXT = 'quote Pat Rivera for weekly mowing 45';
// A database on which statements fail the way node-postgres reports a connection it
// could not get. match limits the failure to statements containing that text, skip lets
// the first matching statements through, and hits counts the statements that failed.
function flaky(db) {
  const state = { on: false, next: 0, match: null, skip: 0, hits: 0, code: 'ETIMEDOUT', reason: 'timeout exceeded when trying to connect' };
  const getDb = () => new Proxy(db, { get: (target, key) => key === 'execute' ? async query => {
    const text = JSON.stringify(query);
    if ((!state.match || state.match.test(text)) && (state.on || state.next > 0)) {
      if (state.skip > 0) state.skip--;
      else { if (state.next > 0) state.next--; state.hits++; throw Object.assign(new Error(`Failed query: ${(state.match?.source || 'statement').replace(/\\/g, '')}`), { cause: Object.assign(new Error(state.reason), { code: state.code }) }); }
    }
    return target.execute(query);
  } : Reflect.get(target, key) });
  return { state, getDb };
}
async function world(t, { slug, ownerAddress, messages }) {
  const pg = new PGlite(); t.after(() => pg.close());
  const db = drizzle(pg), env = { ...base, ...(slug ? { TENANT_SLUG: slug } : {}) }, sent = [], logs = [];
  if (slug) {
    const tenants = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({}), env });
    const record = { slug, status: 'ready', company: { name: 'Brown County Lawn Care', domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: ownerAddress, notificationEmails: [ownerAddress], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, services: { enabled: ['receptionist'] }, readiness: { record: true, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } };
    const saved = await tenants(new Request('https://x/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record }) }));
    assert.equal(saved.status < 300, true, await saved.clone().text());
  }
  const { state, getDb } = flaky(db);
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb, env, mail });
  const intake = createOwnerEmailIntake({ getDb, documents, mail, env, fetchImpl: mailbox(messages), extract: async () => reading, log: entry => logs.push(entry) });
  const receipts = async () => (await pg.query('SELECT uid, outcome FROM legacy_owner_email_receipts ORDER BY uid')).rows;
  return { pg, state, sent, logs, intake, receipts };
}

const OWNER = 'greg@lawncare.example.test';
const reviewTo = w => w.sent.filter(m => m.subject.startsWith('Draft for approval')).flatMap(m => [].concat(m.to));

test('a company record that cannot be read for a moment never closes its owner\'s email as "not from the owner"', async t => {
  const messages = [];
  const w = await world(t, { slug: 'brown-county-lawn', ownerAddress: OWNER, messages });
  assert.equal((await w.intake(sweep())).status, 200, 'a first run with nothing new, so the instance is warm');
  messages.push(message(31, OWNER, TEXT));
  // The forgiving lookup and the read behind it both fail: who the owner is cannot be known.
  w.state.match = /legacy_tenants/; w.state.next = 2;
  const response = await w.intake(sweep());
  assert.equal(response.status, 502, 'the run stops instead of guessing who the owner is');
  assert.equal(w.state.hits, 2);
  assert.deepEqual(await w.receipts(), [], 'his email is not claimed, so nothing has closed it');
  assert.equal(w.sent.length, 0);
  assert.match(w.logs.at(-1).error, /company record could not be read/);
  assert.equal(w.logs.at(-1).cause, 'timeout exceeded when trying to connect');
  // The next sweep reads the record and acts on his email.
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  assert.deepEqual(await w.receipts(), [{ uid: 31, outcome: 'drafted' }]);
  assert.deepEqual(reviewTo(w), [OWNER]);
});

test('one failed statement in the forgiving lookup does not stop the run: the record is read again and used', async t => {
  const messages = [message(32, OWNER, TEXT)];
  const w = await world(t, { slug: 'brown-county-lawn', ownerAddress: OWNER, messages });
  w.state.match = /legacy_tenants/; w.state.next = 1;
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted'], 'not ignored-sender, and not a failed run');
  assert.deepEqual(reviewTo(w), [OWNER]);
});

test('a role that may read the company record but not alter its table still gets its record', async t => {
  const messages = [message(33, OWNER, TEXT)];
  const w = await world(t, { slug: 'brown-county-lawn', ownerAddress: OWNER, messages });
  // Every ALTER on the tenants table is refused, on every run, as for a role that does not own it.
  Object.assign(w.state, { match: /ALTER TABLE legacy_tenants/, on: true, code: '42501', reason: 'must be owner of table legacy_tenants' });
  const response = await w.intake(sweep());
  assert.equal(response.status, 200, 'the sweep is not blocked');
  assert.deepEqual((await response.json()).outcomes, ['drafted']);
  assert.ok(w.state.hits >= 1, 'the ALTER was refused');
  assert.deepEqual(reviewTo(w), [OWNER], 'and the notice went to the company\'s own owner');
  assert.equal((await w.intake(sweep())).status, 200, 'and the next sweep is not blocked either');
});

test('the draft review email goes to the owner the run resolved, even when a later lookup fails', async t => {
  const messages = [message(34, OWNER, TEXT)];
  const w = await world(t, { slug: 'brown-county-lawn', ownerAddress: OWNER, messages });
  // The run's own lookup (two statements) succeeds; every later read of the tenants table times out.
  Object.assign(w.state, { match: /legacy_tenants/, on: true, skip: 2 });
  const response = await w.intake(sweep());
  assert.deepEqual((await response.json()).outcomes, ['drafted']);
  assert.ok(w.state.hits >= 1, 'a later lookup did fail');
  assert.deepEqual(reviewTo(w), [OWNER], 'the review email with the quote and its link went to the company\'s owner');
  assert.equal(w.sent.filter(m => [].concat(m.to).some(to => OWNER_ADDRESSES.includes(to))).length, 0, 'nothing went to the built-in Legacy AI addresses');
});

test('a database that cannot be reached when a message is claimed loses nothing, and the log says why', async t => {
  const BUILT_IN = OWNER_ADDRESSES[0];
  const messages = [message(41, BUILT_IN, TEXT)];
  const w = await world(t, { messages });
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  // The production case: nothing new, and only the routine claim of an already finished message fails.
  Object.assign(w.state, { match: /INSERT INTO legacy_owner_email_receipts/, on: true });
  assert.equal((await w.intake(sweep())).status, 502);
  assert.equal(w.state.hits, 1, 'the sweep reached the receipt claim, and that is the statement that failed');
  const logged = w.logs.at(-1);
  assert.equal(logged.event, 'owner_email_intake_error');
  assert.match(logged.error, /^Failed query: INSERT INTO legacy_owner_email_receipts/);
  assert.equal(logged.cause, 'timeout exceeded when trying to connect', 'the driver\'s reason is in the log, not only the statement');
  assert.equal(logged.code, 'ETIMEDOUT');
  w.state.on = false;
  assert.deepEqual(await w.receipts(), [{ uid: 41, outcome: 'drafted' }], 'the finished receipt is untouched');
  // A new email whose claim fails is not written, and the next sweep takes it.
  messages.push(message(42, BUILT_IN, 'quote Pat Rivera for weekly mowing 45, second property'));
  Object.assign(w.state, { on: true, hits: 0 });
  assert.equal((await w.intake(sweep())).status, 502);
  assert.ok(w.state.hits >= 1);
  w.state.on = false;
  assert.deepEqual((await w.receipts()).map(row => row.uid), [41], 'the new email was not claimed');
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  assert.deepEqual(await w.receipts(), [{ uid: 41, outcome: 'drafted' }, { uid: 42, outcome: 'drafted' }]);
});

test('a deployment with no company record still acts on the built-in owner\'s email', async t => {
  const w = await world(t, { messages: [message(51, OWNER_ADDRESSES[1], TEXT), message(52, 'stranger@example.test', TEXT)] });
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted', 'ignored-sender']);
});
