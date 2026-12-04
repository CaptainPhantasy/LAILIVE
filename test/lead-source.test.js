import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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

  // Spend is what the owner says he spent; the platform cannot see an ad account.
  const month = new Date().toISOString().slice(0, 7);
  assert.equal((await setAdSpend(db, { source: 'google ads', month, amount: '$300' })).ok, true);
  assert.equal((await setAdSpend(db, { source: 'google ads', month: 'November', amount: 300 })).ok, false);
  const withSpend = await moneyBySource(db, window30());
  assert.equal(withSpend.sources.find(row => row.source === 'Google Ads (spring-gutters)').spendCents, 30000);
  const lines = sourceReportLines(withSpend);
  assert.ok(lines.includes('Google Ads (spring-gutters): 1 inquiry, 1 job, $450.00 paid (1 invoice), $300.00 spent, as you recorded it'), lines.join(' | '));
  assert.ok(lines.includes(`${NOT_TRACED}: 1 job, $125.00 paid (1 invoice)`), lines.join(' | '));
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
