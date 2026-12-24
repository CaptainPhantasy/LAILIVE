import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createAdminTenantsHandler } from '../lib/platform-admin.js';
import { ownerNoticeAddresses } from '../lib/company-record.js';
import { OWNER_ADDRESSES } from '../lib/owner-defaults.js';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { createJobHandler } from '../lib/jobs.js';
import { createReviewRequestHandler } from '../lib/review-requests.js';
import { createReviewLadder } from '../lib/review-ladder.js';
import { createFollowupHandler } from '../lib/followups.js';
import { createMonitor } from '../lib/monitoring.js';
import { createAssistantHandlers } from '../lib/assistant.js';

// Found by dogfooding on 2026-12-03 (ISSUE-006): a company whose record named its own
// notification address still had its job, review, follow-up, monitoring and digest
// notices sent to the two Legacy AI addresses written into the code.
const SECRET = 'front-desk-secret-for-tests';
const baseEnv = { RECEPTIONIST_WEBHOOK_SECRET: SECRET, RECEPTIONIST_SESSION_SECRET: 'session-secret-for-tests-0123456789', CRON_SECRET: 'cron-secret', FRONTDESK_PUBLIC_ORIGIN: 'https://example.test' };
const LAWN = ['greg@lawncare.example.test', 'office@lawncare.example.test'];

async function world(t, { slug, record }) {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client), getDb = () => db, env = { ...baseEnv, TENANT_SLUG: slug }, sent = [];
  const mail = async message => { sent.push(message); return true; };
  if (record) {
    const tenants = createAdminTenantsHandler({ getDb, requireAdmin: async () => ({}), env });
    const response = await tenants(new Request('https://example.test/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record }) }));
    assert.equal(response.status < 300, true, await response.clone().text());
  }
  const post = (path, body) => new Request(`https://example.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': SECRET }, body: JSON.stringify(body) });
  // One of each kind of notice the dogfood run saw go to the wrong place.
  async function everyNotice() {
    assert.equal((await createJobHandler({ getDb, mail, env })(post('/api/frontdesk/jobs', { action: 'create', job_id: 'JOB-1', customer_name: 'Pat Rivera', service: 'Mowing' }))).status, 200);
    const reviews = createReviewRequestHandler({ getDb, mail, env });
    const review = await (await reviews(post('/api/frontdesk/review', { customer_name: 'Pat Rivera', customer_email: 'pat@example.test', job_id: 'JOB-1' }))).json();
    await client.query(`UPDATE legacy_review_requests SET status='approved', updated_at=now() - interval '9 days' WHERE id=$1`, [review.id]);
    assert.equal((await createReviewLadder({ getDb, mail, env })()).nudged, 1);
    const inquiry = await createStore(db).saveInquiry(inquiryInput.parse({ name: 'Pat Rivera', email: 'pat@example.test', message: 'Please quote weekly mowing.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } }), randomUUID());
    assert.equal((await createFollowupHandler({ getDb, mail, env })(post('/api/frontdesk/followups', { action: 'schedule', inquiry_id: inquiry.id, steps: [{ subject: 'Checking in', body: 'Hello Pat, checking in about the mowing quote we sent.', delay_days: 1 }] }))).status, 200);
    const monitor = createMonitor({ getDb, mail, env, fetcher: async () => new Response('down', { status: 500 }), tlsDays: async () => 45, services: async () => [] });
    assert.equal((await monitor.daily({ full: false })).alerts.failed, 0);
    const digest = createAssistantHandlers({ getDb, getStore: () => ({ consumeLimits: async () => {} }), mail, env, fetcher: async () => new Response('{}', { status: 503 }) });
    assert.equal((await (await digest.digest(new Request('https://example.test/api/owner/digest?force=1&slot=noon', { headers: { authorization: 'Bearer cron-secret' } }))).json()).sent, true);
    return sent.map(message => ({ subject: message.subject, to: [].concat(message.to ?? '(mailer default)') }));
  }
  return { getDb, env, everyNotice };
}
const company = (slug, name, notificationEmails) => ({ slug, status: 'ready', company: { name, domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'owner@' + slug + '.example.test', notificationEmails, mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, services: { enabled: ['receptionist'] }, readiness: { record: true, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } });

test('a second company gets its own notices, every kind, and none reach Legacy AI', async t => {
  const lawn = await world(t, { slug: 'brown-county-lawn', record: company('brown-county-lawn', 'Brown County Lawn Care', LAWN) });
  assert.deepEqual(await ownerNoticeAddresses(lawn), LAWN);
  const notices = await lawn.everyNotice();
  const kinds = ['Job created', 'Review request for', 'review request waiting', 'Follow-up plan', 'Monitoring alert', 'Noon update'];
  for (const kind of kinds) assert.ok(notices.some(notice => notice.subject.includes(kind)), `sent: ${kind}`);
  for (const notice of notices) {
    assert.ok(notice.to.every(address => LAWN.includes(address)), `${notice.subject} went to ${notice.to}`);
    assert.ok(!notice.to.some(address => OWNER_ADDRESSES.includes(address)), `${notice.subject} reached Legacy AI`);
  }
  for (const address of LAWN) assert.ok(notices.filter(notice => notice.to.includes(address)).length >= kinds.length, `${address} heard about every kind`);
});

test('Legacy AI on its own record gets its own notices', async t => {
  const own = ['douglas.test@example.test'];
  const legacy = await world(t, { slug: 'legacy-ai', record: company('legacy-ai', 'Legacy AI', own) });
  for (const notice of await legacy.everyNotice()) assert.deepEqual([...new Set(notice.to)], own, notice.subject);
});

test('a deployment with no company record behaves as before', async t => {
  const bare = await world(t, { slug: 'legacy-ai' });
  assert.deepEqual(await ownerNoticeAddresses(bare), OWNER_ADDRESSES);
  const notices = await bare.everyNotice();
  for (const notice of notices.filter(notice => !notice.subject.includes('Noon update'))) assert.ok(notice.to.every(address => OWNER_ADDRESSES.includes(address)), `${notice.subject} went to ${notice.to}`);
  assert.deepEqual(notices.find(notice => notice.subject.includes('Noon update')).to, ['(mailer default)'], 'the digest keeps the mailer\'s own default recipient');
});

test('no module mails the built-in addresses directly', () => {
  const allowed = new Set(['owner-defaults.js', 'company-record.js', 'frontdesk.js', 'value-report.js']);
  for (const file of readdirSync(new URL('../lib/', import.meta.url)).filter(name => name.endsWith('.js') && !allowed.has(name))) {
    assert.doesNotMatch(readFileSync(new URL(`../lib/${file}`, import.meta.url), 'utf8'), /OWNER_ADDRESSES/, `lib/${file} should ask ownerNoticeAddresses`);
  }
  assert.doesNotMatch(readFileSync(new URL('../lib/frontdesk.js', import.meta.url), 'utf8'), /OWNER_ADDRESSES\.(map|filter|length)/);
});

// Review round 1.
import { loadCompanyRecord, activeSlug } from '../lib/company-record.js';
import { currentSlug } from '../lib/platform-admin.js';
import { createOwnerMailer } from '../lib/assistant.js';

async function provisioned(t, record, envSlug = record.slug) {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client), getDb = () => db, sent = [];
  const tenants = createAdminTenantsHandler({ getDb, requireAdmin: async () => ({}), env: { ...baseEnv, TENANT_SLUG: record.slug } });
  const saved = await tenants(new Request('https://example.test/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record }) }));
  assert.equal(saved.status < 300, true, await saved.clone().text());
  const env = { ...baseEnv, TENANT_SLUG: envSlug };
  const mail = async message => { sent.push(message); return true; };
  const jobList = getDbFor => createJobHandler({ getDb: getDbFor, mail, env })(new Request('https://example.test/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': SECRET }, body: JSON.stringify({ action: 'list' }) }));
  return { db, getDb, env, sent, mail, jobList };
}
// A database handle on which statements matching `pattern` fail.
const failing = (db, pattern, message) => () => new Proxy(db, { get: (target, key) => key === 'execute' ? async query => { if (pattern.test(JSON.stringify(query))) throw Object.assign(new Error(message), { code: '42501' }); return target.execute(query); } : Reflect.get(target, key) });

test('a company whose record cannot be read has its notices held, never sent to Legacy AI', async t => {
  const lawn = await provisioned(t, company('brown-county-lawn', 'Brown County Lawn Care', LAWN));
  // A role that may read the row but not alter the table still gets its record.
  const readOnly = failing(lawn.db, /ALTER TABLE legacy_tenants/, 'permission denied for table legacy_tenants');
  assert.deepEqual(await ownerNoticeAddresses({ getDb: readOnly, env: lawn.env }), LAWN);
  assert.equal((await lawn.jobList(readOnly)).status, 200);
  assert.deepEqual(lawn.sent.map(message => message.to).sort(), [...LAWN].sort(), 'the job list link went to the company, and only to it');
  // The lookup itself failing is not "no record": nothing is sent on a guess.
  lawn.sent.length = 0;
  const broken = failing(lawn.db, /FROM legacy_tenants/, 'permission denied for table legacy_tenants');
  assert.equal((await loadCompanyRecord({ getDb: broken, env: lawn.env })).source, 'unverified');
  await assert.rejects(ownerNoticeAddresses({ getDb: broken, env: lawn.env }), /could not be read/);
  await lawn.jobList(broken).catch(() => {});
  assert.deepEqual(lawn.sent, [], 'no notice went anywhere, least of all to Legacy AI');
  const quiet = console.error; console.error = () => {};
  try {
    const assistant = createAssistantHandlers({ getDb: broken, getStore: () => ({ consumeLimits: async () => {} }), mail: lawn.mail, env: lawn.env, fetcher: async () => new Response('{}', { status: 503 }) });
    assert.equal((await assistant.digest(new Request('https://example.test/api/owner/digest?force=1&slot=noon', { headers: { authorization: 'Bearer cron-secret' } }))).status, 503, 'the digest run fails so the schedule tries again');
  } finally { console.error = quiet; }
  assert.deepEqual(lawn.sent, []);
  // Legacy AI's own deployment keeps its built-in addresses through a database failure.
  assert.deepEqual(await ownerNoticeAddresses({ getDb: () => ({ execute: async () => { throw new Error('connection refused'); } }), env: { ...baseEnv, TENANT_SLUG: 'legacy-ai' } }), OWNER_ADDRESSES);
});

test('the notice lookup and the admin console agree on which company is active', async t => {
  const env = { TENANT_SLUG: ' Brown-County-Lawn ' };
  assert.equal(activeSlug(env), 'brown-county-lawn'); assert.equal(currentSlug(env), activeSlug(env));
  assert.equal(activeSlug({ TENANT_SLUG: 'not a slug!' }), 'legacy-ai'); assert.equal(activeSlug({}), 'legacy-ai');
  const lawn = await provisioned(t, company('brown-county-lawn', 'Brown County Lawn Care', LAWN), ' Brown-County-Lawn ');
  assert.deepEqual(await ownerNoticeAddresses(lawn), LAWN);
  assert.equal((await lawn.jobList(lawn.getDb)).status, 200);
  assert.deepEqual(lawn.sent.map(message => message.to).sort(), [...LAWN].sort());
});

test('an address saved twice is told once', async t => {
  const twice = await provisioned(t, company('twice-co', 'Twice Co', ['office@twice.example.test', 'office@twice.example.test']));
  assert.deepEqual(await ownerNoticeAddresses(twice), ['office@twice.example.test']);
  assert.equal((await twice.jobList(twice.getDb)).status, 200);
  assert.equal(twice.sent.length, 1, 'one job list email, not two');
});

test('a carrier text gateway on the list never blocks the ordinary mailboxes', async t => {
  const calls = [];
  const fetcher = fail => async (url, init) => { const payload = JSON.parse(init.body); calls.push(payload); return fail?.(payload) ? new Response('{"name":"validation_error"}', { status: 422 }) : Response.json({ id: 'x' }); };
  // A client sends from its own address; with none set nothing goes out (test/client-brand.test.js).
  const mailerEnv = { RESEND_API_KEY: 'test-capture-only', RESEND_FROM: 'office@mixed.example.test', TENANT_SLUG: 'mixed-co' };
  const to = ['office@mixed.example.test', '5550100000@vtext.com', 'owner@mixed.example.test'];
  assert.equal(await createOwnerMailer({ env: mailerEnv, fetcher: fetcher() })({ to, subject: 'Noon update', body: 'Two calls.', html: '<p>Two calls.</p>' }), true);
  assert.deepEqual(calls.map(call => call.to), [['office@mixed.example.test', 'owner@mixed.example.test'], ['5550100000@vtext.com']], 'the mailboxes share one email; the gateway gets its own');
  assert.ok(calls[0].html); assert.equal(calls[1].html, undefined, 'the gateway copy is plain text');
  // The gateway refusing its copy does not undo the mailboxes' delivery.
  calls.length = 0;
  const quiet = console.warn; console.warn = () => {};
  try {
    assert.equal(await createOwnerMailer({ env: mailerEnv, fetcher: fetcher(payload => payload.to[0].endsWith('@vtext.com')) })({ to, subject: 'Noon update', body: 'Two calls.' }), true);
    await assert.rejects(createOwnerMailer({ env: mailerEnv, fetcher: fetcher(() => true) })({ to, subject: 'Noon update', body: 'Two calls.' }), /Resend returned 422/, 'nothing delivered at all is still a failure');
    // A message with files (the books package, PR 79) is not delivered by the gateway's text copy alone.
    const files = { to, subject: 'November books', body: 'Ledger attached.', attachments: [{ filename: 'ledger.csv', content: 'YQ==' }], idempotencyKey: 'books-nov' };
    await assert.rejects(createOwnerMailer({ env: mailerEnv, fetcher: fetcher(payload => !payload.to[0].endsWith('@vtext.com')) })(files), /Resend returned 422/, 'the mailboxes missing the files is a failure to retry');
    assert.equal(await createOwnerMailer({ env: mailerEnv, fetcher: fetcher(payload => payload.to[0].endsWith('@vtext.com')) })(files), true, 'the gateway alone failing still counts as delivered');
  } finally { console.warn = quiet; }
  // End to end: the forced digest for a record with a mailbox and a gateway is sent.
  const mixed = await provisioned(t, company('mixed-co', 'Mixed Co', ['office@mixed.example.test', '5550100000@vtext.com']));
  calls.length = 0;
  const assistant = createAssistantHandlers({ getDb: mixed.getDb, getStore: () => ({ consumeLimits: async () => {} }), mail: createOwnerMailer({ env: { ...mixed.env, RESEND_API_KEY: 'test-capture-only', RESEND_FROM: 'office@mixed.example.test' }, fetcher: fetcher() }), env: mixed.env, fetcher: async () => new Response('{}', { status: 503 }) });
  const digest = await assistant.digest(new Request('https://example.test/api/owner/digest?force=1&slot=noon', { headers: { authorization: 'Bearer cron-secret' } }));
  assert.equal(digest.status, 200); assert.equal((await digest.json()).sent, true);
  assert.deepEqual(calls.map(call => call.to), [['office@mixed.example.test'], ['5550100000@vtext.com']]);
});
