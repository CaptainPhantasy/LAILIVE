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
import { recordCallLine, moneyBySource } from '../lib/lead-source.js';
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
  assert.match(asks('812-555-0199 is the number'), /^Which ad is \+18125550199 printed on\?/);
  assert.match(asks('555-0199 is the google number'), /area code/);
  assert.match(asks('spent 250 on chamber dues this month'), /did not recognise "Chamber Dues" as an ad\. If it is one, send: ad spend 250 on chamber dues this month/);
  // Not for this reader: these go on to Darla's usual reading untouched.
  for (const text of ['invoice Tom Becker at Becker Roofing, gutter page 400, his email tom@example.org', 'What did I spend on ads last month?', 'make it 450 not 400', 'the gutter job was 400 this month', 'spent 3 hours on the Becker job this month', 'google ads was 300', 'call me at 812-555-0199', 'my number is 812-555-0199', 'write a letter to Carol thanking her for 5 years', 'spent 300 on google ads in november\nand send Tom his invoice']) assert.equal(facts(text), null, text);
  // A source the system already knows counts as an ad even without an ad word.
  assert.equal(readAdFacts('chamber dues were 250 this month', { ...DEC, knownSources: ['Chamber Dues'] }).facts[0].source, 'Chamber Dues');
});

// The intake, end to end, with a fake mailbox and no model.
const OWNER = OWNER_ADDRESSES[1];
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret', TENANT_SLUG: 'legacy-ai' }; // steward:allow
const signed = (from, domain = from.split('@')[1]) => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${domain} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${domain}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;
async function world(t, { nowMs = Date.parse('2026-12-04T01:00:00Z') } = {}) {
  const pg = new PGlite(); t.after(() => pg.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await pg.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(pg), sent = [], messages = [], read = [];
  const mail = async value => { sent.push(value); return true; };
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
  const intake = createOwnerEmailIntake({ getDb: () => db, documents: createOwnerDocumentHandler({ getDb: () => db, env, mail }), mail, env, fetchImpl, extract, answer: async () => 'An answer.', now: () => nowMs, log: () => {} });
  let uid = 100;
  const email = async (text, { from = OWNER, domain, subject = 'ads' } = {}) => {
    messages.push({ uid: ++uid, from: { address: from }, subject, messageId: `<m${uid}@mail.example>`, date: new Date(nowMs).toISOString(), source: signed(from, domain), text });
    const before = sent.length;
    const result = await (await intake(new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) }))).json();
    return { outcome: result.outcomes.at(-1), mail: sent.slice(before) };
  };
  return { pg, db, sent, read, email };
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

  const report = await createValueReport({ getDb: () => db, mail: async () => true, env, now: () => Date.parse('2026-12-04T01:00:00Z') }).build();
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
