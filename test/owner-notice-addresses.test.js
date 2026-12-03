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
