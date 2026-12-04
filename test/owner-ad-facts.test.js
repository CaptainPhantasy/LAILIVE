import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readAdFacts, readMonth, adSourceName } from '../lib/owner-ad-facts.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { createValueReport } from '../lib/value-report.js';
import { recordCallLine, moneyBySource, setAdSpend, classifyLeadSource, sourceReportLines } from '../lib/lead-source.js';
import { createAdminTenantsHandler } from '../lib/platform-admin.js';
import { ensureJobsSchema } from '../lib/jobs.js';
import { ensureInvoiceSchema } from '../lib/invoices.js';
import { ensureOwnerDocumentSchema } from '../lib/owner-documents.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// PR 72's final review: the owner could not record his ad spend or his per-ad phone numbers
// himself; only a front desk action could. He runs the business by email to Darla.
const DEC = { today: new Date('2026-12-04T01:00:00Z') };   // December 3, evening, in Indianapolis
const facts = text => readAdFacts(text, DEC);

test('ad spend is read from a plain line, by rule', () => {
  assert.deepEqual(facts('spent 300 on google ads in november').facts, [{ kind: 'spend', source: 'Google Ads', month: '2026-11', amountCents: 30000 }]);
  assert.deepEqual(facts('facebook was 120 this month').facts, [{ kind: 'spend', source: 'Facebook or Instagram ads', month: '2026-12', amountCents: 12000 }]);
  assert.deepEqual(facts('Hi Darla, Spent $1,250.50 on Facebook ads last month.').facts, [{ kind: 'spend', source: 'Facebook or Instagram ads', month: '2026-11', amountCents: 125050 }]);
  assert.deepEqual(facts('yard signs cost 80 in nov 2026').facts[0], { kind: 'spend', source: 'Yard Signs', month: '2026-11', amountCents: 8000 });
  assert.deepEqual(facts('ad spend 300 on parts for the Becker job in november').facts[0].source, 'Parts For The Becker Job', 'saying "ad spend" settles what it is');
  // Several lines, with a sign-off.
  assert.equal(facts('spent 300 on google ads in november\nfacebook was 120 this month\n\nThanks\nDouglas').facts.length, 2);
  // A month named without a year is the latest one that has already come.
  assert.equal(readMonth('in december', DEC), '2026-12');
  assert.equal(readMonth('in january', DEC), '2026-01');
  assert.equal(readMonth('in jan 2027', DEC), '2027-01');
  assert.equal(readMonth('last month', { today: new Date('2027-01-10T15:00:00Z') }), '2026-12');
  assert.equal(readMonth('this month', { today: new Date('2026-12-01T03:00:00Z') }), '2026-11', 'his month, not UTC: 10 pm on November 30 in Indianapolis');
  assert.equal(adSourceName('the fb ads'), 'Facebook or Instagram ads');
  assert.equal(adSourceName('adwords'), 'Google Ads');
});

test('a phone number is tied to the ad it is printed on', () => {
  assert.deepEqual(facts('812-555-0199 is the google ads number').facts, [{ kind: 'number', number: '+18125550199', source: 'Google Ads' }]);
  assert.deepEqual(facts('the yard sign number is (812) 555-0142').facts, [{ kind: 'number', number: '+18125550142', source: 'Yard Sign' }]);
  assert.deepEqual(facts('calls to 8125550142 are from the mailer').facts, [{ kind: 'number', number: '+18125550142', source: 'Mailer' }]);
});

test('what is unclear is asked about, and what is not about ads is left alone', () => {
  const asks = text => { const read = facts(text); assert.ok(read, text); assert.deepEqual(read.facts, [], text); return read.questions[0]; };
  assert.match(asks('spent 300 on google ads'), /^Which month was the \$300\.00 on Google Ads for\?/);
  assert.match(asks('ad spend was 300'), /^Which ad was the \$300\.00 for\?/);
  assert.match(asks('spent 300 and 200 on google ads in november'), /more than one amount/);
  assert.match(asks('812-555-0199 is the tracking number'), /^Which ad is \+18125550199 printed on\?/);
  assert.match(asks('555-0199 is the google ads number'), /area code, ten digits/);
  assert.match(asks('spent 250 on chamber dues this month'), /did not recognise "Chamber Dues" as an ad\. If it is one, send: ad spend 250 on chamber dues this month/);
  // Not for this reader: these go on to Darla's usual reading untouched.
  for (const text of ['invoice Tom Becker at Becker Roofing, gutter page 400, his email tom@example.org', 'What did I spend on ads last month?', 'make it 450 not 400', 'the gutter job was 400 this month', 'spent 3 hours on the Becker job this month', 'google ads was 300', 'call me at 812-555-0199', 'my number is 812-555-0199', '812-555-0199 is the number', 'write a letter to Carol thanking her for 5 years']) assert.equal(facts(text), null, text);
  // A source the system already knows counts as an ad even without an ad word.
  assert.equal(readAdFacts('chamber dues were 250 this month', { ...DEC, knownSources: ['Chamber Dues'] }).facts[0].source, 'Chamber Dues');
});

// The intake, end to end, with a fake mailbox and no model.
const OWNER = OWNER_ADDRESSES[1];
const baseEnv = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret', TENANT_SLUG: 'legacy-ai' }; // steward:allow
const signed = (from, domain = from.split('@')[1]) => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${domain} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${domain}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;
async function world(t, { nowMs = Date.parse('2026-12-04T01:00:00Z'), owner = OWNER, envExtra = {} } = {}) {
  let clock = nowMs, failNext = 0; const env = { ...baseEnv, ...envExtra };
  const pg = new PGlite(); t.after(() => pg.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await pg.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(pg), sent = [], messages = [], read = [];
  const mail = async value => { if (failNext > 0) { failNext--; throw new Error('mail service down'); } sent.push(value); return true; };
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(m => m.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
  const extract = async text => { read.push(text); return { kind: 'question', title: 'A question', content: 'What is the weather', research: false }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents: createOwnerDocumentHandler({ getDb: () => db, env, mail }), mail, env, fetchImpl, extract, answer: async () => 'An answer.', now: () => clock, log: () => {} });
  const sweep = async () => (await (await intake(new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) }))).json()).outcomes;
  let uid = 100;
  const email = async (text, { from = owner, domain, subject = 'ads', date = new Date(clock).toISOString() } = {}) => {
    messages.push({ uid: ++uid, from: { address: from }, subject, messageId: `<m${uid}@mail.example>`, date, source: signed(from, domain), text });
    const before = sent.length;
    const result = await (await intake(new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) }))).json();
    return { outcome: result.outcomes.at(-1), mail: sent.slice(before) };
  };
  return { pg, db, sent, read, email, sweep, env, setNow: value => { clock = value; }, failMail: n => { failNext = n; } };
}

test('the owner emails Darla his spend and it shows beside its source in the monthly report', async t => {
  const { pg, db, read, email } = await world(t);
  // A lead that came from a Google ad in November.
  const lead = await createStore(db).saveInquiry(inquiryInput.parse({ name: 'Pat Rivera', email: 'pat@example.test', message: 'Please quote gutter cleaning.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, source: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-gutters', gclid: 'x', landing: '/' } }), randomUUID());
  await pg.query(`UPDATE legacy_inquiries SET created_at='2026-11-12T16:00:00Z' WHERE id=$1`, [lead.id]);

  const first = await email('spent 300 on google ads in november');
  assert.equal(first.outcome, 'ad-facts');
  assert.equal(first.mail.length, 1, 'one answer, to him');
  assert.deepEqual([].concat(first.mail[0].to), [].concat(first.mail[0].to).filter(address => OWNER_ADDRESSES.includes(address)));
  assert.equal(first.mail[0].body.split('\n')[0], 'Recorded: $300.00 spent on Google Ads in November 2026. It will show beside Google Ads in your November 2026 report.');
  assert.deepEqual(read, [], 'no model read the email');
  assert.deepEqual((await pg.query('SELECT source, month, amount_cents FROM legacy_ad_spend')).rows, [{ source: 'Google Ads', month: '2026-11', amount_cents: 30000 }]);

  // He corrects it; the answer says what it replaced, and there is still one entry.
  const corrected = await email('Spent 340 on Google Ads in November.');
  assert.match(corrected.mail[0].body, /^Recorded: \$340\.00 spent on Google Ads in November 2026 \(this replaces the \$300\.00 recorded before\)\./);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_ad_spend')).rows[0].n, 1);

  const report = await createValueReport({ getDb: () => db, mail: async () => true, env: baseEnv, now: () => Date.parse('2026-12-04T01:00:00Z') }).build();
  assert.match(report.body, /- Google Ads \(spring-gutters\): 1 inquiry, \$340\.00 spent in November 2026, as you recorded it/);
});

test('a number he emails names the ad on the next call to it', async t => {
  const { pg, db, email } = await world(t);
  const told = await email('812-555-0199 is the google ads number\nthe yard sign number is 812-555-0142');
  assert.equal(told.outcome, 'ad-facts');
  assert.deepEqual(told.mail[0].body.split('\n').slice(0, 2), ['Recorded: calls to +18125550199 count as Google Ads. This takes effect for calls that ring through to Darla on that number.', 'Recorded: calls to +18125550142 count as Yard Sign. This takes effect for calls that ring through to Darla on that number.']);
  await recordCallLine(db, { callId: 'call-1', dialled: '+18125550142' });
  const now = Date.now();
  assert.equal((await moneyBySource(db, { start: new Date(now - 86400000), end: new Date(now + 3600000) })).sources.find(row => row.source === 'Yard Sign').calls, 1);
  const moved = await email('812-555-0142 is the mailer number');
  assert.match(moved.mail[0].body, /^Recorded: calls to \+18125550142 count as Mailer \(it was Yard Sign before\)\./);
});

test('an unclear line records nothing and asks; other email and other senders are untouched', async t => {
  const { pg, read, email } = await world(t);
  const asked = await email('spent 300 on google ads');
  assert.equal(asked.outcome, 'ad-question');
  assert.match(asked.mail[0].subject, /^Darla needs one more thing: /);
  assert.match(asked.mail[0].body, /^Not recorded: Which month was the \$300\.00 on Google Ads for\?/);
  // One clear line and one unclear line: the clear one is kept, the other is asked about.
  const mixed = await email('facebook was 120 this month\nad spend was 80');
  assert.equal(mixed.outcome, 'ad-facts');
  assert.match(mixed.mail[0].body, /^Recorded: \$120\.00 spent on Facebook or Instagram ads in December 2026\./);
  assert.match(mixed.mail[0].body, /\nNot recorded: Which ad was the \$80\.00 for\?/);
  assert.deepEqual((await pg.query('SELECT source FROM legacy_ad_spend')).rows, [{ source: 'Facebook or Instagram ads' }]);
  // An ordinary question still goes to Darla's usual reading.
  assert.equal(read.length, 0);
  const question = await email('What did I spend on ads last month?');
  assert.equal(read.length, 1);
  assert.notEqual(question.outcome, 'ad-facts');
  // Somebody else, or a forged owner address, records nothing.
  assert.equal((await email('spent 9000 on google ads in november', { from: 'stranger@example.test' })).outcome, 'ignored-sender');
  assert.equal((await email('spent 9000 on google ads in november', { domain: 'evil.example' })).outcome, 'unverified');
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_ad_spend')).rows[0].n, 1);
});

// PR 77 review, twelve threads.
test('a note about somebody\'s number never relabels a tracking line', async t => {
  assert.equal(facts("the electrician's number is 812-555-0199"), null);
  assert.equal(facts('812-555-0199 is Bob the plumber\'s number'), null);
  assert.deepEqual(facts('812-555-0142 is the tracking number for the chamber').facts, [{ kind: 'number', number: '+18125550142', source: 'Chamber' }], 'saying "tracking number" is how an unusual ad is named');
  const { pg, read, email } = await world(t);
  assert.equal((await email('812-555-0199 is the google ads number')).outcome, 'ad-facts');
  const note = await email("the electrician's number is 812-555-0199");
  assert.notEqual(note.outcome, 'ad-facts');
  assert.equal(read.length, 1, 'the note went to Darla\'s usual reading');
  assert.deepEqual((await pg.query('SELECT number, label FROM legacy_tracking_numbers')).rows, [{ number: '+18125550199', label: 'Google Ads' }], 'the line still belongs to Google Ads');
});

test('a phone number is used whole or not at all', async t => {
  for (const text of ['81255550199 is the google ads number', '+442079460958 is the google ads number', '555-0199 is the google ads number']) {
    const read = facts(text);
    assert.deepEqual(read.facts, [], text);
    assert.match(read.questions[0], /is not a number I can use/, text);
  }
  assert.deepEqual(facts('1-812-555-0199 is the google ads number').facts[0].number, '+18125550199');
  assert.deepEqual(facts('+1 (812) 555-0199 is the google ads number').facts[0].number, '+18125550199');
  const { pg, email } = await world(t);
  assert.equal((await email('81255550199 is the google ads number')).outcome, 'ad-question');
  assert.equal((await pg.query(`SELECT to_regclass('legacy_tracking_numbers') IS NULL OR NOT EXISTS (SELECT 1 FROM legacy_tracking_numbers) AS none`)).rows[0].none, true, 'no shortened number was saved');
});

test('only advertising is recorded as ad spend, one month at a time, and never from a question', async t => {
  const workspace = facts('spent 300 on Google Workspace this month');
  assert.deepEqual(workspace.facts, []);
  assert.match(workspace.questions[0], /did not recognise "Google Workspace" as an ad/);
  assert.equal(facts('google workspace was 300 this month'), null, 'with no "spent" it is not even asked about');
  const twoMonths = facts('spent 300 on Google Ads in October and November');
  assert.deepEqual(twoMonths.facts, []);
  assert.match(twoMonths.questions[0], /names more than one month\. Was the \$300\.00 for one of them, or how does it split\? Send one line for each month/);
  for (const text of ['spent 300 on google ads in november, can you check?', 'spent 300 on google ads in november?', 'I think I spent 300 on google ads in november', 'spent about 300 on google ads in november', 'spent 300 on google ads in november and send Tom his invoice']) assert.equal(facts(text), null, text);
  const { pg, email } = await world(t);
  assert.equal((await email('spent 300 on Google Workspace this month')).outcome, 'ad-question');
  assert.equal((await email('spent 300 on Google Ads in October and November')).outcome, 'ad-question');
  assert.notEqual((await email('spent 300 on google ads in november, can you check?')).outcome, 'ad-facts');
  assert.equal((await pg.query(`SELECT to_regclass('legacy_ad_spend') IS NULL OR NOT EXISTS (SELECT 1 FROM legacy_ad_spend) AS none`)).rows[0].none, true, 'none of the three recorded any money');
});

test('"this month" is the month he wrote the email in, in the company\'s own time zone', async t => {
  // Written 11:55 pm on November 30 in Indianapolis; the sweep reads it at 12:05 am on December 1.
  const late = await world(t, { nowMs: Date.parse('2026-12-01T05:05:00Z') });
  const told = await late.email('facebook was 120 this month', { date: '2026-12-01T04:55:00Z' });
  assert.match(told.mail[0].body, /^Recorded: \$120\.00 spent on Facebook or Instagram ads in November 2026\./);
  assert.deepEqual((await late.pg.query('SELECT month FROM legacy_ad_spend')).rows, [{ month: '2026-11' }]);
  // A company in Los Angeles: at 05:30 UTC on December 1 it is still November 30 there.
  const west = await world(t, { nowMs: Date.parse('2026-12-01T05:30:00Z'), owner: 'owner@westcoast.example.test', envExtra: { TENANT_SLUG: 'west-coast' } });
  const tenants = createAdminTenantsHandler({ getDb: () => west.db, requireAdmin: async () => ({}), env: west.env });
  const made = await tenants(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record: { slug: 'west-coast', status: 'ready', company: { name: 'West Coast Lawn', domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Los_Angeles' }, owner: { signInEmail: 'owner@westcoast.example.test', notificationEmails: ['owner@westcoast.example.test'], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, services: { enabled: ['receptionist'] }, readiness: { record: true, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } } }) }));
  assert.ok(made.status < 300, await made.clone().text());
  const western = await west.email('facebook was 120 this month');
  assert.equal(western.outcome, 'ad-facts');
  assert.match(western.mail[0].body, /in November 2026\./, 'his November, the same month his report will use');
});

test('an answer that could not be sent is sent again without undoing a later correction', async t => {
  const { pg, sent, email, sweep, setNow, failMail } = await world(t);
  failMail(1);
  const first = await email('spent 300 on google ads in november');
  assert.equal(first.outcome, 'retry', 'the answer did not go out, so the email waits to be tried again');
  assert.deepEqual((await pg.query('SELECT amount_cents FROM legacy_ad_spend')).rows, [{ amount_cents: 30000 }], 'what it said was recorded once');
  const corrected = await email('spent 340 on google ads in november');
  assert.equal(corrected.outcome, 'ad-facts');
  assert.match(corrected.mail[0].body, /replaces the \$300\.00 recorded before/);
  // Seven minutes later the first email is tried again.
  setNow(Date.parse('2026-12-04T01:07:30Z'));
  await pg.query(`UPDATE legacy_owner_email_receipts SET claimed_at = '2026-12-01T00:00:00Z' WHERE outcome='retry'`);
  const before = sent.length;
  await sweep();
  assert.deepEqual((await pg.query('SELECT amount_cents FROM legacy_ad_spend')).rows, [{ amount_cents: 34000 }], 'the correction stands');
  assert.equal(sent.length, before + 1, 'and the first email finally gets its answer');
  assert.match(sent.at(-1).body, /^Recorded: \$300\.00 spent on Google Ads in November 2026\./, 'saying what that email recorded when it was read');
  assert.equal((await pg.query(`SELECT count(*)::int AS n FROM legacy_owner_email_receipts WHERE outcome='retry'`)).rows[0].n, 0);
});

test('a correction in different capitals replaces the entry, and a left-out amount is not zero', async t => {
  const { pg, db, email } = await world(t);
  await email('spent 80 on yard signs in november');
  const again = await email('spent 90 on YARD SIGNS in november');
  assert.match(again.mail[0].body, /replaces the \$80\.00 recorded before/);
  assert.deepEqual((await pg.query('SELECT source, amount_cents FROM legacy_ad_spend')).rows, [{ source: 'YARD SIGNS', amount_cents: 9000 }], 'one entry, $90');
  const report = await moneyBySource(db, { start: new Date('2026-11-01T04:00:00Z'), end: new Date('2026-12-01T05:00:00Z'), spendMonths: ['2026-11'] });
  assert.equal(report.sources.reduce((sum, row) => sum + (row.spendCents || 0), 0), 9000);
  // The front desk action: an amount that was left out must not wipe what was recorded.
  for (const amount of [undefined, '', '   ', null, 'lots', '-5']) assert.equal((await setAdSpend(db, { source: 'Yard Signs', month: '2026-11', amount })).ok, false, JSON.stringify(amount));
  assert.equal((await pg.query('SELECT amount_cents FROM legacy_ad_spend')).rows[0].amount_cents, 9000);
  assert.equal((await setAdSpend(db, { source: 'Yard Signs', month: '2026-11', amount: 0 })).ok, true, 'a written zero is accepted');
  assert.equal((await setAdSpend(db, { source: 'Yard Signs', month: '2026-11', amount: '$1,250.50' })).amount_cents, 125050);
});

test('a paid campaign tag and the owner\'s own words name a platform the same way', async t => {
  assert.equal(classifyLeadSource({ utm_source: 'facebook', utm_medium: 'paid_social', landing: '/' }).label, 'Facebook or Instagram ads');
  assert.equal(classifyLeadSource({ utm_source: 'bing', utm_medium: 'cpc', utm_campaign: 'fall', landing: '/' }).label, 'Microsoft Ads (fall)');
  assert.equal(classifyLeadSource({ utm_source: 'google', utm_medium: 'cpc', landing: '/' }).label, 'Google Ads');
  assert.equal(classifyLeadSource({ utm_source: 'yard_sign', utm_medium: 'cpc', landing: '/' }).label, 'Yard Sign ads', 'anything else keeps its own name');
  const { pg, db, email } = await world(t);
  const lead = await createStore(db).saveInquiry(inquiryInput.parse({ name: 'Sam Cole', email: 'sam@example.test', message: 'Please quote mowing for my yard.', serviceIds: [], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, source: { utm_source: 'facebook', utm_medium: 'paid_social', landing: '/' } }), randomUUID());
  await pg.query(`UPDATE legacy_inquiries SET created_at='2026-11-12T16:00:00Z' WHERE id=$1`, [lead.id]);
  await email('facebook was 120 last month');
  const lines = sourceReportLines(await moneyBySource(db, { start: new Date('2026-11-01T04:00:00Z'), end: new Date('2026-12-01T05:00:00Z'), spendMonths: ['2026-11'] }));
  assert.deepEqual(lines, ['Facebook or Instagram ads: 1 inquiry, $120.00 spent in November 2026, as you recorded it'], 'one line, leads and spend together');
});

test('a paid invoice follows the job it is registered to before it follows the customer\'s email', async t => {
  const { pg, db } = await world(t);
  await ensureJobsSchema(db); await ensureOwnerDocumentSchema(db); await ensureInvoiceSchema(db);
  const store = createStore(db);
  const inquire = source => store.saveInquiry(inquiryInput.parse({ name: 'Pat Rivera', email: 'pat@example.test', message: 'Please quote gutter cleaning.', serviceIds: [], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, source }), randomUUID());
  const first = await inquire({ utm_source: 'google', utm_medium: 'cpc', gclid: 'x', landing: '/' });
  const second = await inquire({ utm_source: 'mailer', utm_medium: 'print', landing: '/' });
  await pg.query(`UPDATE legacy_inquiries SET created_at = now() - interval '20 days' WHERE id=$1`, [first.id]);
  await pg.query(`UPDATE legacy_inquiries SET created_at = now() - interval '5 days' WHERE id=$1`, [second.id]);
  // The job names the mailer inquiry; its invoice is registered to that job.
  await pg.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,inquiry_id,status) VALUES ('22222222-2222-4222-8222-222222222222','J-MAILER','Pat Rivera',$1,'done')`, [second.id]);
  const doc = randomUUID();
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,'t','invoice','Gutter cleaning','Work','pat@example.test','sent',now())`, [doc]);
  await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at,job) VALUES ($1,45000,current_date,'paid',now(),'22222222-2222-4222-8222-222222222222')`, [doc]);
  // A second invoice to the same customer with no job still follows the email, to the first inquiry.
  const loose = randomUUID();
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,'t2','invoice','Follow-up visit','Work','pat@example.test','sent',now())`, [loose]);
  await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at) VALUES ($1,10000,current_date,'paid',now())`, [loose]);
  const by = Object.fromEntries((await moneyBySource(db, { start: new Date(Date.now() - 30 * 86400000), end: new Date(Date.now() + 3600000) })).sources.map(row => [row.source, row]));
  assert.deepEqual({ jobs: by['Mailer (print)'].jobs, paid: by['Mailer (print)'].paidCents }, { jobs: 1, paid: 45000 }, 'the job and its $450 are on the same line');
  assert.equal(by['Google Ads'].paidCents, 10000);
});

// PR 77 final review: the ordinary shape of an email, and the ordinary ways of saying money was spent.
test('a greeting or sign-off on its own line is skipped, and one unreadable line does not stop the clear ones', async t => {
  const one = [{ kind: 'spend', source: 'Google Ads', month: '2026-10', amountCents: 15000 }];
  for (const text of ['Hi Darla,\nspent 150 on google ads in october\nThanks', 'Darla,\nspent 150 on google ads in october\n- Doug', 'Good morning Darla!\n\nspent 150 on google ads in october\n\nThanks again,\nDouglas', 'Hello,\nHi Darla, spent 150 on google ads in october']) assert.deepEqual(facts(text), { facts: one, questions: [], unread: [] }, text);
  assert.equal(facts('Hi Darla,\nThanks'), null, 'a greeting alone is not an ad email');
  // One line that cannot be read is said back, and the clear line is still recorded.
  assert.deepEqual(facts('Hi Darla,\nspent 150 on google ads in october\nhope the weekend was good'), { facts: one, questions: [], unread: ['hope the weekend was good'] });
  assert.deepEqual(facts('spent 300 on google ads in november\nand send Tom his invoice').unread, ['and send Tom his invoice']);
  // An email that is mostly something else still goes to the usual reading.
  assert.equal(facts('Hi Darla,\nplease write a letter to Tom\nspent 150 on google ads in october\nand tell him thanks'), null);
  const { pg, read, email } = await world(t);
  const greeted = await email('Hi Darla,\nspent 150 on google ads in october\nThanks');
  assert.equal(greeted.outcome, 'ad-facts');
  assert.match(greeted.mail[0].body, /^Recorded: \$150\.00 spent on Google Ads in October 2026\./);
  const mixed = await email('Hi Darla,\nyard signs cost me 80 in november\nand send Tom his invoice\nThanks');
  assert.equal(mixed.outcome, 'ad-facts');
  assert.match(mixed.mail[0].body, /^Recorded: \$80\.00 spent on Yard Signs in November 2026\./);
  assert.match(mixed.mail[0].body, /Not read: "and send Tom his invoice"\. I did not act on that line\. If it is a separate request, send it in its own email\./);
  assert.equal(read.length, 0, 'neither email went to the usual reading');
  assert.deepEqual((await pg.query('SELECT source, month, amount_cents FROM legacy_ad_spend ORDER BY month')).rows, [{ source: 'Google Ads', month: '2026-10', amount_cents: 15000 }, { source: 'Yard Signs', month: '2026-11', amount_cents: 8000 }]);
});

test('the ordinary ways a person says money was spent are all read', async t => {
  const spend = (text, source, month, cents) => assert.deepEqual(facts(text)?.facts, [{ kind: 'spend', source, month, amountCents: cents }], text);
  spend('Google ads cost me $450 in November', 'Google Ads', '2026-11', 45000);
  spend('google ads cost us 450 in november', 'Google Ads', '2026-11', 45000);
  spend('yard signs ran me 80 last month', 'Yard Signs', '2026-11', 8000);
  spend('google ads ran 300 in november', 'Google Ads', '2026-11', 30000);
  spend('google ads set me back 300 in november', 'Google Ads', '2026-11', 30000);
  spend('the facebook budget was 120 this month', 'Facebook or Instagram ads', '2026-12', 12000);
  spend('google ads budget was $300 for november', 'Google Ads', '2026-11', 30000);
  spend('I paid 80 for yard signs in november', 'Yard Signs', '2026-11', 8000);
  spend('paid google 300 in november', 'Google Ads', '2026-11', 30000);
  spend('we put 200 into the mailer in october', 'Mailer', '2026-10', 20000);
  spend('put $200 toward facebook ads last month', 'Facebook or Instagram ads', '2026-11', 20000);
  spend("I've spent 300 on google ads this month", 'Google Ads', '2026-12', 30000);
  spend('we have spent 300 on google ads this month', 'Google Ads', '2026-12', 30000);
  spend('dropped 60 on flyers last month', 'Flyers', '2026-11', 6000);
  spend('$300 went to google ads in november', 'Google Ads', '2026-11', 30000);
  // The same words about something that is not an ad are still left alone.
  for (const text of ['paid Tom 300 last month', 'the gutter job cost me 400 this month', 'the truck set me back 900 in november', '300 went to the Becker job in november']) assert.equal(facts(text), null, text);
  const { pg, email } = await world(t);
  const told = await email('Google ads cost me $450 in November');
  assert.equal(told.outcome, 'ad-facts');
  assert.match(told.mail[0].body, /^Recorded: \$450\.00 spent on Google Ads in November 2026\./);
  assert.deepEqual((await pg.query('SELECT source, month, amount_cents FROM legacy_ad_spend')).rows, [{ source: 'Google Ads', month: '2026-11', amount_cents: 45000 }]);
});
