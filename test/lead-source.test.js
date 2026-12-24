import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readTouch, firstTouch, FIRST_TOUCH_KEY } from '../dist/lead-source.js';
import { classifyLeadSource, leadSourceInput, recordCallLine, setTrackingNumber, setAdSpend, moneyBySource, sourceReportLines, NOT_TRACED, NOT_RECORDED } from '../lib/lead-source.js';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { visitorInput, noticeVersion } from '../lib/concierge/identifiers.js';
import { ensureJobsSchema, createJobHandler } from '../lib/jobs.js';
import { ensureInvoiceSchema } from '../lib/invoices.js';
import { ensureOwnerDocumentSchema } from '../lib/owner-documents.js';
import { composeDigest, createAssistantHandlers } from '../lib/assistant.js';
import { createValueReport } from '../lib/value-report.js';
import { addDialledLine } from '../lib/receptionist-concierge.js';

// The site sells "The Traffic Tattletale" (see where customers came from) and "Where The
// Money Came From" (connect advertising to booked jobs and revenue). Before this change
// no lead path recorded a source at all.
const GOOGLE = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-gutters', gclid: 'Cj0KCQtest', landing: '/solutions/', at: '2026-11-03T15:00:00.000Z' };
const FACEBOOK = { referrer: 'https://www.facebook.com/', landing: '/', at: '2026-11-04T15:00:00.000Z' };
const DIRECT = { landing: '/intake/', at: '2026-11-05T15:00:00.000Z' };

test('the browser reads the first touch from the address and the referrer, and keeps the first one', () => {
  const touch = readTouch({ href: 'https://legacyai.space/solutions/?utm_source=google&utm_medium=cpc&utm_campaign=spring-gutters&gclid=Cj0KCQtest&x=1#top', referrer: 'https://www.google.com/search?q=gutter+cleaning+nashville+indiana', now: Date.parse('2026-11-03T15:00:00Z') });
  assert.deepEqual(touch, { landing: '/solutions/', at: '2026-11-03T15:00:00.000Z', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-gutters', gclid: 'Cj0KCQtest', referrer: 'https://www.google.com/search' });
  assert.equal(touch.referrer.includes('gutter'), false, 'what the visitor searched for is not kept');
  assert.equal(readTouch({ href: 'https://legacyai.space/deal/', referrer: 'https://legacyai.space/' }).referrer, undefined, 'a move inside the site is not a referrer');
  assert.ok(leadSourceInput.safeParse(touch).success, 'the server accepts exactly what the browser sends');

  const stored = new Map();
  const win = (href, extra = {}) => ({ location: { href }, navigator: {}, localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }, ...extra });
  const first = firstTouch(win('https://legacyai.space/?utm_source=mailer&utm_medium=print'), { referrer: '' });
  assert.equal(first.utm_source, 'mailer');
  const later = firstTouch(win('https://legacyai.space/intake/'), { referrer: 'https://www.google.com/' });
  assert.equal(later.utm_source, 'mailer', 'a later visit does not replace the first touch');
  assert.equal(firstTouch(win('https://legacyai.space/', { navigator: { globalPrivacyControl: true } }), { referrer: '' }), null, 'Global Privacy Control: nothing is read');
  assert.equal(stored.has(FIRST_TOUCH_KEY), false, 'and what was stored is removed');
  stored.set('legacyai_visitor_capture_stopped_v1', 'true');
  assert.equal(firstTouch(win('https://legacyai.space/?gclid=abc'), { referrer: '' }), null, 'a visitor who stopped detail saving is not tracked');
});

test('a first touch gets one plain name', () => {
  const label = touch => classifyLeadSource(touch).label;
  assert.equal(label(GOOGLE), 'Google Ads (spring-gutters)');
  assert.equal(label({ msclkid: 'x', landing: '/' }), 'Microsoft Ads');
  assert.equal(label({ fbclid: 'x', utm_medium: 'paid_social', utm_source: 'facebook', landing: '/' }), 'Facebook or Instagram ads');
  assert.equal(label({ fbclid: 'x', landing: '/' }), 'Facebook or Instagram', 'a click id alone does not prove the post was paid for');
  assert.equal(label({ utm_source: 'yard_sign', utm_medium: 'qr', landing: '/' }), 'Yard Sign (qr)');
  assert.equal(label({ utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'november', landing: '/' }), 'Email: Newsletter (november)');
  assert.equal(label({ referrer: 'https://www.google.com/search', landing: '/' }), 'Google search');
  assert.equal(label(FACEBOOK), 'Facebook');
  assert.equal(label({ referrer: 'https://browncountychamber.example/members', landing: '/' }), 'Link from browncountychamber.example');
  assert.match(label(DIRECT), /^Direct/);
  assert.equal(label({}), NOT_RECORDED);
  assert.equal(leadSourceInput.safeParse({ landing: '/x', extra: 'no' }).success, false, 'unknown fields are refused');
  assert.equal(leadSourceInput.safeParse({ referrer: 'https://a.example/p?q=secret' }).success, false, 'a referrer with a query is refused');
});

async function world(t) {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client);
  await ensureJobsSchema(db); await ensureOwnerDocumentSchema(db); await ensureInvoiceSchema(db);
  const store = createStore(db);
  const inquire = (name, email, source) => store.saveInquiry(inquiryInput.parse({ name, email, message: 'Please quote gutter cleaning for my house.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, ...(source ? { source } : {}) }), randomUUID());
  const invoice = async ({ recipient, cents, paid = true, job = null }) => {
    const id = randomUUID();
    await client.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,'t','invoice','Gutter cleaning','Work',$2,'sent',now())`, [id, recipient]);
    await client.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at,job) VALUES ($1,$2,current_date,$3,$4,$5)`, [id, cents, paid ? 'paid' : 'open', paid ? new Date().toISOString() : null, job]);
    return id;
  };
  return { client, db, store, inquire, invoice };
}
const window30 = () => ({ start: new Date(Date.now() - 30 * 86400000), end: new Date(Date.now() + 3600000) });

test('every site lead keeps where it came from, and the owner sees it with the inquiry', async t => {
  const { client, db, store, inquire } = await world(t);
  const ads = await inquire('Pat Rivera', 'pat@example.test', GOOGLE);
  await inquire('Sam Cole', 'sam@example.test', FACEBOOK);
  await inquire('Lee Park', 'lee@example.test', DIRECT);
  await inquire('No Script', 'none@example.test');
  const listed = await store.listInquiries(30);
  const by = Object.fromEntries(listed.map(inquiry => [inquiry.name, inquiry.source]));
  assert.equal(by['Pat Rivera'].label, 'Google Ads (spring-gutters)');
  assert.equal(by['Pat Rivera'].landing, '/solutions/');
  assert.equal(by['Sam Cole'].label, 'Facebook');
  assert.match(by['Lee Park'].label, /^Direct/);
  assert.equal(by['No Script'], null, 'a lead with no reading says so instead of guessing');
  assert.equal((await store.getInquiry(ads.id)).source.label, 'Google Ads (spring-gutters)');
  assert.deepEqual((await client.query(`SELECT touch->>'gclid' AS gclid, touch->>'utm_campaign' AS campaign FROM legacy_lead_sources WHERE subject=$1`, [ads.id])).rows[0], { gclid: 'Cj0KCQtest', campaign: 'spring-gutters' }, 'the click id and the campaign are kept with the record');

  // Visitor contacts: first touch kept, a later page does not replace it.
  const visitorId = randomUUID();
  const typed = source => visitorInput.parse({ visitorId, page: '/intake/', fieldName: 'cg-email', value: 'visitor@example.test', noticeVersion, signals: { collection: 'notice-shown', inquiryReply: false, marketing: false }, source });
  await store.saveContact(typed({ utm_source: 'yard_sign', utm_medium: 'qr', landing: '/' }), [{ kind: 'email', value: 'visitor@example.test' }], '198.51.100.7');
  await store.saveContact(typed({ referrer: 'https://www.google.com/search', landing: '/deal/' }), [{ kind: 'email', value: 'visitor@example.test' }], '198.51.100.7');
  assert.equal((await store.listContacts(10))[0].source.label, 'Yard Sign (qr)');
});

test('jobs and paid invoices are traced to the lead that started them, and what cannot be traced says so', async t => {
  const { client, db, inquire, invoice } = await world(t);
  const ads = await inquire('Pat Rivera', 'pat@example.test', GOOGLE);
  await inquire('Sam Cole', 'sam@example.test', FACEBOOK);
  await inquire('Lee Park', 'lee@example.test', DIRECT);
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env: { RECEPTIONIST_WEBHOOK_SECRET: 's3cret-for-tests', RECEPTIONIST_SESSION_SECRET: 'x'.repeat(32) } });
  const job = body => jobs(new Request('https://example.test/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 's3cret-for-tests' }, body: JSON.stringify({ action: 'create', ...body }) }));
  assert.equal((await job({ job_id: 'J-1', customer_name: 'Pat Rivera', inquiry_id: ads.id })).status, 200, 'a job can name the inquiry it came from');
  assert.equal((await job({ job_id: 'J-2', customer_name: 'Sam Cole', customer_email: 'Sam@Example.test' })).status, 200, 'or the customer email, which finds their inquiry');
  const signJob = await (await job({ job_id: 'J-3', customer_name: 'Walk In', source: 'Yard sign' })).json();
  assert.equal((await job({ job_id: 'J-4', customer_name: 'Cash Job' })).status, 200);
  assert.equal((await job({ job_id: 'J-5', customer_name: 'Bad', inquiry_id: 'not-an-id' })).status, 400);

  await invoice({ recipient: 'pat@example.test', cents: 45000 });                 // customer's own inquiry, by email
  await invoice({ recipient: 'pat@example.test', cents: 20000, paid: false });    // sent, not paid: not money yet
  await invoice({ recipient: '', cents: 30000, job: signJob.id });               // through its job, as written on the job
  await invoice({ recipient: 'stranger@example.test', cents: 12500 });            // nothing links it

  const report = await moneyBySource(db, window30());
  const by = Object.fromEntries(report.sources.map(row => [row.source, row]));
  assert.deepEqual({ leads: by['Google Ads (spring-gutters)'].leads, jobs: by['Google Ads (spring-gutters)'].jobs, paid: by['Google Ads (spring-gutters)'].paidCents }, { leads: 1, jobs: 1, paid: 45000 });
  assert.deepEqual({ leads: by.Facebook.leads, jobs: by.Facebook.jobs, paid: by.Facebook.paidCents }, { leads: 1, jobs: 1, paid: 0 });
  assert.deepEqual({ jobs: by['Yard sign (as written on the job)'].jobs, paid: by['Yard sign (as written on the job)'].paidCents }, { jobs: 1, paid: 30000 });
  assert.deepEqual({ jobs: by[NOT_TRACED].jobs, paid: by[NOT_TRACED].paidCents, count: by[NOT_TRACED].paidCount }, { jobs: 1, paid: 12500, count: 1 }, 'a cash job nobody traced is shown as not traced, never shared out');
  assert.equal(report.totals.paidCents, 87500, 'every paid cent appears exactly once');
  assert.equal(report.totals.leads, 3);

  assert.ok(sourceReportLines(report).includes('Google Ads (spring-gutters): 1 inquiry, 1 job, $450.00 paid (1 invoice)'));
  assert.ok(sourceReportLines(report).includes(`${NOT_TRACED}: 1 job, $125.00 paid (1 invoice)`));
});

test('a call records the number that was dialled, and a number tied to an ad names it', async t => {
  const { client, db } = await world(t);
  assert.equal((await setTrackingNumber(db, { number: '+18125550142', label: 'Yard signs' })).ok, true);
  assert.equal((await setTrackingNumber(db, { number: '812-555-0142', label: 'x' })).ok, false);
  // The agent's per-call step, given the call the phone provider describes at the start.
  let step; addDialledLine({ addPerCallConfig: fn => { step = fn; } }, { getDb: () => db });
  await step({}, { call: { call_id: 'call-sign', from: '+18125550111', to: '+18125550142' } });
  await step({}, { call: { call_id: 'call-main', from: '+18125550112', to: '+18124123454' } });
  await step({}, { call: { call_id: 'call-odd', from: '+18125550113', to: 'sip:front-desk' } });
  assert.deepEqual((await client.query('SELECT call_id, dialled FROM legacy_call_lines ORDER BY call_id')).rows, [{ call_id: 'call-main', dialled: '+18124123454' }, { call_id: 'call-sign', dialled: '+18125550142' }]);
  const report = await moneyBySource(db, window30());
  assert.equal(report.sources.find(row => row.source === 'Yard signs').calls, 1);
  assert.equal(report.sources.find(row => row.source === 'Phone line +18124123454').calls, 1, 'a line with no ad tied to it is named by its number');
  assert.equal(await recordCallLine(db, { callId: '', dialled: '+18125550142' }), false);
});

test('the digest and the monthly report say where leads and money came from', async t => {
  const { client, db, store, inquire, invoice } = await world(t);
  await inquire('Pat Rivera', 'pat@example.test', GOOGLE);
  await inquire('Sam Cole', 'sam@example.test', FACEBOOK);
  await inquire('Lee Park', 'lee@example.test', DIRECT);
  await invoice({ recipient: 'pat@example.test', cents: 45000 });
  const sent = [];
  const env = { CRON_SECRET: 'cron-secret', TENANT_SLUG: 'legacy-ai' };
  const handlers = createAssistantHandlers({ getDb: () => db, getStore: () => ({ consumeLimits: async () => {} }), mail: async message => { sent.push(message); return true; }, env, fetcher: async () => new Response('{}', { status: 503 }) });
  assert.equal((await (await handlers.digest(new Request('https://example.test/api/owner/digest?force=1&slot=noon', { headers: { authorization: 'Bearer cron-secret' } }))).json()).sent, true);
  const digest = sent[0].body;
  assert.match(digest, /Pat Rivera · pat@example\.test: .* · Came from: Google Ads \(spring-gutters\), landed on \/solutions\//);
  assert.match(digest, /Sam Cole · sam@example\.test: .* · Came from: Facebook, landed on \//);
  assert.match(digest, /Where leads and money came from, this stretch\n- Google Ads \(spring-gutters\): 1 inquiry, \$450\.00 paid \(1 invoice\)/);
  assert.match(composeDigest({ slot: 'noon', since: new Date(), now: new Date(), inquiries: [{ created_at: new Date(), name: 'A', email: 'a@example.test', message: 'Hello there', source: null }] }).body, /Came from: Not recorded/);
  assert.doesNotMatch(composeDigest({ slot: 'noon', since: new Date(), now: new Date() }).body, /Where leads and money came from/, 'a quiet stretch has no empty section');

  // The monthly report covers last month, so move the records there.
  await client.exec(`UPDATE legacy_inquiries SET created_at = date_trunc('month', now()) - interval '10 days'; UPDATE legacy_invoices SET paid_at = date_trunc('month', now()) - interval '9 days'`);
  const report = await createValueReport({ getDb: () => db, mail: async () => true, env }).build();
  assert.match(report.body, /Where your leads and money came from:\n\n- Google Ads \(spring-gutters\): 1 inquiry, \$450\.00 paid \(1 invoice\)\n- /);
  assert.match(report.body, /"Not traced" is real work with no recorded link/);
  assert.equal(report.sources.find(row => row.source === 'Facebook').leads, 1);
});

test('the owner workspace shows the source with each inquiry', () => {
  const js = readFileSync(new URL('../src/owner/app.js', import.meta.url), 'utf8');
  assert.match(js, /Came from: \$\{sourceLine\(inquiry\.source\)\}/);
  assert.match(js, /Came from: \$\{sourceLine\(contact\.source\)\}/);
  assert.match(readFileSync(new URL('../dist/areas/index.html', import.meta.url), 'utf8'), /<script type="module" src="\/lead-source\.js"><\/script>/, 'a town landing page reads the first touch too');
  for (const page of ['concierge-core.js', 'visitor-contact.js']) assert.match(readFileSync(new URL(`../dist/${page}`, import.meta.url), 'utf8'), /firstTouch\(/, `${page} sends the first touch`);
});

// PR 72 review, nine threads.
test('a deployment with no source tables and no jobs still reports its inquiries and payments', async t => {
  const client = new PGlite(); t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client);
  await ensureOwnerDocumentSchema(db); await ensureInvoiceSchema(db);   // invoices in use, jobs never initialised
  await createStore(db).saveInquiry(inquiryInput.parse({ name: 'Old Lead', email: 'old@example.test', message: 'An inquiry from before sources were kept.', serviceIds: [], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } }), randomUUID());
  const id = randomUUID();
  await client.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,'t','invoice','Old work','Work','old@example.test','sent',now())`, [id]);
  await client.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at) VALUES ($1,12500,current_date,'paid',now())`, [id]);
  assert.equal((await client.query(`SELECT to_regclass('legacy_lead_sources') AS a, to_regclass('legacy_jobs') AS b`)).rows[0].a, null);
  const lines = sourceReportLines(await moneyBySource(db, window30()));
  assert.deepEqual(lines.sort(), [`${NOT_RECORDED}: 1 inquiry`, `${NOT_TRACED}: $125.00 paid (1 invoice)`]);
  // A real fault is not swallowed into an empty report.
  await assert.rejects(moneyBySource({ execute: async () => { throw Object.assign(new Error('connection lost'), { code: '08006' }); } }, window30()));
});

test('an inquiry sent later never claims a job or a payment from before it', async t => {
  const { client, db, inquire, invoice } = await world(t);
  await client.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,customer_email,status,created_at) VALUES (gen_random_uuid(),'J-NOV','Pat Rivera','pat@example.test','done','2026-11-12T15:00:00Z')`);
  const paid = await invoice({ recipient: 'pat@example.test', cents: 12500 });
  await client.query(`UPDATE legacy_owner_documents SET created_at='2026-11-12T15:00:00Z' WHERE id=$1`, [paid]);
  await client.query(`UPDATE legacy_invoices SET paid_at='2026-11-12T18:00:00Z' WHERE document=$1`, [paid]);
  const later = await inquire('Pat Rivera', 'pat@example.test', GOOGLE);
  await client.query(`UPDATE legacy_inquiries SET created_at='2026-12-06T15:00:00Z' WHERE id=$1`, [later.id]);
  const november = { start: new Date('2026-11-01T04:00:00Z'), end: new Date('2026-12-01T05:00:00Z') };
  const before = Object.fromEntries((await moneyBySource(db, november)).sources.map(row => [row.source, row]));
  assert.deepEqual(Object.keys(before), [NOT_TRACED], 'November work is not credited to a December campaign');
  assert.deepEqual({ jobs: before[NOT_TRACED].jobs, paid: before[NOT_TRACED].paidCents }, { jobs: 1, paid: 12500 });
  // Work after the inquiry is traced to it, and a job that names its inquiry outright keeps that link.
  await client.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,customer_email,status,created_at) VALUES (gen_random_uuid(),'J-DEC','Pat Rivera','pat@example.test','scheduled','2026-12-08T15:00:00Z')`);
  await client.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,inquiry_id,status,created_at) VALUES (gen_random_uuid(),'J-LINKED','Pat Rivera',$1,'scheduled','2026-12-01T15:00:00Z')`, [later.id]);
  const december = Object.fromEntries((await moneyBySource(db, { start: new Date('2026-12-01T05:00:00Z'), end: new Date('2027-01-01T05:00:00Z') })).sources.map(row => [row.source, row]));
  assert.equal(december['Google Ads (spring-gutters)'].jobs, 2);
});

test('spend is shown for its calendar month only, beside the source it names', async t => {
  const { client, db, inquire } = await world(t);
  const spring = await inquire('A', 'a@example.test', { ...GOOGLE, utm_campaign: 'spring' });
  const fall = await inquire('B', 'b@example.test', { ...GOOGLE, utm_campaign: 'fall' });
  await client.exec(`UPDATE legacy_inquiries SET created_at='2026-11-12T16:30:00Z'`);
  assert.equal((await setAdSpend(db, { source: 'Google Ads (fall)', month: '2026-11', amount: 300 })).ok, true);
  assert.equal((await setAdSpend(db, { source: 'google ads', month: '2026-11', amount: 50 })).ok, true);
  assert.equal((await setAdSpend(db, { source: 'Google Ads (fall)', month: '2026-12', amount: 900 })).ok, true);
  assert.equal((await setAdSpend(db, { source: 'Yard signs', month: '2026-11', amount: 80 })).ok, true);
  assert.equal((await setAdSpend(db, { source: 'x', month: 'November', amount: 1 })).ok, false);
  // The digest's six-hour stretch on November 12: no spend at all.
  const stretch = await moneyBySource(db, { start: new Date('2026-11-12T12:00:00Z'), end: new Date('2026-11-12T18:00:00Z') });
  assert.ok(stretch.sources.every(row => row.spendCents === null));
  assert.ok(sourceReportLines(stretch).every(line => !/spent/.test(line)));
  // November as Indianapolis has it (04:00Z to 05:00Z): November's spend only.
  const november = await moneyBySource(db, { start: new Date('2026-11-01T04:00:00Z'), end: new Date('2026-12-01T05:00:00Z'), spendMonths: ['2026-11'] });
  const by = Object.fromEntries(november.sources.map(row => [row.source, row.spendCents]));
  assert.equal(by['Google Ads (fall)'], 30000, 'the entry that names the fall campaign sits beside it, and December is left out');
  assert.equal(by['Google Ads (spring)'], null, 'not beside the other campaign');
  assert.equal(by['Google Ads (all campaigns)'], 5000, 'a platform-wide entry gets its own line when there are several campaigns');
  assert.equal(by['Yard signs'], 8000, 'spend with no leads is still shown');
  assert.ok(sourceReportLines(november).includes('Google Ads (fall): 1 inquiry, $300.00 spent in November 2026, as you recorded it'));
  // The monthly report asks by its own calendar month in the company's time zone.
  const env = { TENANT_SLUG: 'legacy-ai' };
  const report = await createValueReport({ getDb: () => db, mail: async () => true, env, now: () => Date.parse('2026-12-01T14:05:00Z') }).build();
  assert.match(report.body, /Google Ads \(fall\): 1 inquiry, \$300\.00 spent in November 2026/);
  assert.doesNotMatch(report.body, /\$900|\$1,200/);
});

test('a month whose only activity is a job and recorded spend is not reported as quiet', async t => {
  const { client, db } = await world(t);
  await client.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,source,status,created_at) VALUES (gen_random_uuid(),'J-ONLY','Walk In','Yard sign','done','2026-11-12T15:00:00Z')`);
  await setAdSpend(db, { source: 'Yard sign', month: '2026-11', amount: 80 });
  const report = await createValueReport({ getDb: () => db, mail: async () => true, env: { TENANT_SLUG: 'legacy-ai' }, now: () => Date.parse('2026-12-01T14:05:00Z') }).build();
  assert.doesNotMatch(report.body, /^Nothing was recorded/);
  assert.match(report.body, /- Yard sign \(as written on the job\): 1 job/);
  assert.match(report.body, /spent in November 2026/);
});

test('with browser storage blocked, the first touch stays the same across retries', () => {
  const win = { location: { href: 'https://legacyai.space/?utm_source=mailer' }, navigator: {}, localStorage: { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} } };
  const first = firstTouch(win, { referrer: '' });
  const until = Date.now() + 5; while (Date.now() < until) { /* let the clock move, as it does between a send and its retry */ }
  const again = firstTouch(win, { referrer: '' });
  assert.equal(JSON.stringify(again), JSON.stringify(first), 'the same bytes, so a retried inquiry keeps its idempotency key');
  assert.equal(again.utm_source, 'mailer');
});

test('every public page reads the first touch when it loads', () => {
  const root = new URL('../dist/', import.meta.url);
  const pages = []; const walk = dir => { for (const name of readdirSync(new URL(dir, root))) { const rel = `${dir}${name}`; if (statSync(new URL(rel, root)).isDirectory()) walk(`${rel}/`); else if (name.endsWith('.html')) pages.push(rel); } };
  walk('');
  const publicPages = pages.filter(page => !/^(owner|admin|company)\//.test(page));
  assert.ok(publicPages.includes('reviews/index.html'));
  for (const page of publicPages) assert.match(readFileSync(new URL(page, root), 'utf8'), /src="\/(lead-source|visitor-contact|concierge)\.js"/, `${page} loads the first-touch reader`);
  assert.match(readFileSync(new URL('../lib/testimonials.js', import.meta.url), 'utf8'), /lead-source\.js/, 'the reviews page generator keeps it');
});
