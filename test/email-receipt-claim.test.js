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
// A database on which statements fail the way node-postgres reports a connection it could not get.
function flaky(db) {
  const state = { on: false, next: 0 };
  const getDb = () => new Proxy(db, { get: (target, key) => key === 'execute' ? async query => {
    if (state.on || state.next > 0) { if (state.next > 0) state.next--; throw Object.assign(new Error('Failed query: (statement)'), { cause: Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'ETIMEDOUT' }) }); }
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

test('a company record that cannot be read for a moment never closes its owner\'s email as "not from the owner"', async t => {
  const OWNER = 'greg@lawncare.example.test';
  const messages = [];
  const w = await world(t, { slug: 'brown-county-lawn', ownerAddress: OWNER, messages });
  assert.equal((await w.intake(sweep())).status, 200, 'a first run with nothing new, so the instance is warm');
  messages.push(message(31, OWNER, TEXT));
  // Only the first statement of the run fails: the company record lookup. The database answers again right after.
  w.state.next = 1;
  const response = await w.intake(sweep());
  assert.equal(response.status, 502, 'the run stops instead of guessing who the owner is');
  assert.deepEqual(await w.receipts(), [], 'his email is not claimed, so nothing has closed it');
  assert.equal(w.sent.length, 0);
  assert.match(w.logs.at(-1).error, /company record could not be read/);
  // The next sweep reads the record and acts on his email.
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  assert.deepEqual(await w.receipts(), [{ uid: 31, outcome: 'drafted' }]);
  assert.ok(w.sent.some(m => m.subject.startsWith('Draft for approval') && [].concat(m.to).includes(OWNER)));
});

test('a database that cannot be reached when a message is claimed loses nothing, and the log says why', async t => {
  const OWNER = OWNER_ADDRESSES[0];
  const messages = [message(41, OWNER, TEXT)];
  const w = await world(t, { messages });
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  // The production case: nothing new, the routine claim of an already finished message fails.
  w.state.on = true;
  assert.equal((await w.intake(sweep())).status, 502);
  const logged = w.logs.at(-1);
  assert.equal(logged.event, 'owner_email_intake_error');
  assert.equal(logged.cause, 'timeout exceeded when trying to connect', 'the driver\'s reason is in the log, not only the statement');
  assert.equal(logged.code, 'ETIMEDOUT');
  w.state.on = false;
  assert.deepEqual(await w.receipts(), [{ uid: 41, outcome: 'drafted' }], 'the finished receipt is untouched');
  // A new email waiting during the outage is taken by the next sweep.
  messages.push(message(42, OWNER, 'quote Pat Rivera for weekly mowing 45, second property'));
  w.state.on = true;
  assert.equal((await w.intake(sweep())).status, 502);
  w.state.on = false;
  assert.deepEqual((await w.receipts()).map(row => row.uid), [41], 'the new email was not claimed during the outage');
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted']);
  assert.deepEqual(await w.receipts(), [{ uid: 41, outcome: 'drafted' }, { uid: 42, outcome: 'drafted' }]);
});

test('a deployment with no company record still acts on the built-in owner\'s email', async t => {
  const w = await world(t, { messages: [message(51, OWNER_ADDRESSES[1], TEXT), message(52, 'stranger@example.test', TEXT)] });
  assert.deepEqual((await (await w.intake(sweep())).json()).outcomes, ['drafted', 'ignored-sender']);
});
