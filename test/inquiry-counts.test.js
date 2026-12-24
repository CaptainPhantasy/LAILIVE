import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { ensureQuoteInquiryRecord } from '../lib/document-records.js';
import { createAssistantHandlers, createAssistantStore } from '../lib/assistant.js';
import { createHandlers } from '../lib/concierge/handlers.js';
import { createQuotePhotoHandler } from '../lib/quote-photo.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { readPlatformHealth } from '../lib/platform-health.js';
import { createValueReport } from '../lib/value-report.js';

// Found by dogfooding on 2026-12-03. Saving a quote keeps a contact-and-inquiry
// record for the customer (follow-ups hang off it). Those records were then listed
// under "Inquiries to review", in the digest as "New inquiries from the site", in the
// console's 30-day line and in the monthly report: three visitors had written in and
// the owner was told five. Only an inquiry a person submitted is counted as one.
test('a quote the owner writes is not counted or listed as an inquiry from a visitor', async t => {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client);
  const store = createStore(db);
  const submitted = await store.saveInquiry(inquiryInput.parse({ name: 'Marian Okafor', email: 'marian@example.test', company: 'Okafor Family Dental', message: 'We miss calls at the front desk every lunch hour.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } }), randomUUID());
  // The owner then writes two quotes: one for that same person, one for someone new.
  await ensureQuoteInquiryRecord(db, { sourceId: randomUUID(), email: 'marian@example.test', name: 'Marian Okafor', message: 'After-hours answering. Darla answers every call.' });
  const quoted = await ensureQuoteInquiryRecord(db, { sourceId: randomUUID(), email: 'curtis@example.test', name: 'Curtis Hale', message: 'Quote and invoice drafting.' });
  assert.equal((await client.query('SELECT count(*)::int AS n FROM legacy_inquiries')).rows[0].n, 3, 'all three records are kept');

  const listed = await store.listInquiries(30);
  assert.deepEqual(listed.map(row => row.id), [submitted.id], 'the workspace lists the one a visitor submitted');
  assert.equal((await store.getInsights(30)).inquiries, 1);
  assert.equal((await createAssistantStore(db).inquiriesSince(new Date(Date.now() - 3600000))).length, 1, 'the digest reports one new inquiry');
  assert.equal((await readPlatformHealth(db)).activity30d.inquiries, 1, 'the console counts one');
  // The monthly report covers the calendar month before its run date, on the owner's
  // clock (Indianapolis), not the database's. Both are pinned here: the records sit in
  // the middle of October 2026 and the report is run for a date in November, so the
  // count cannot move when the suite runs near a month boundary.
  await client.exec(`UPDATE legacy_inquiries SET created_at = '2026-10-15T16:00:00Z'`);
  const monthly = createValueReport({ getDb: () => db, mail: async () => true, env: { TENANT_SLUG: 'legacy-ai' } });
  const report = await monthly.build(new Date('2026-11-10T16:00:00Z'));
  assert.equal(report.metrics.inquiries, 1, 'and so does the monthly report');
  // 2026-12-01 01:00 UTC is still 30 November in Indianapolis, so that run also
  // reports October; a run later that day reports November, which has none.
  assert.equal((await monthly.build(new Date('2026-12-01T01:00:00Z'))).metrics.inquiries, 1, 'the report follows the owner\'s clock at the month boundary');
  assert.equal((await monthly.build(new Date('2026-12-01T12:00:00Z'))).metrics.inquiries, 0);

  // The quote's own record is still there for follow-ups to attach to.
  assert.ok(await store.getInquiry(quoted.inquiryId));
});

const migrate = async client => { for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8')); };
const visitorInquiry = () => inquiryInput.parse({ name: 'Marian Okafor', email: 'marian@example.test', company: 'Okafor Family Dental', message: 'We miss calls at the front desk every lunch hour.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } });

// The owner prices and sends a photo quote the way the product does it: upload,
// save a price, send. Returns the mail captured along the way.
async function sendPhotoQuote(db, email) {
  const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', QUOTE_SECRET: 'quote-secret' };
  const sent = [];
  const handler = createQuotePhotoHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, describe: async () => { throw new Error('no vision model in the test'); } });
  const url = 'https://legacyai.space/api/frontdesk/quote-photo';
  const created = await (await handler(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'quote-secret' }, body: JSON.stringify({ mime: 'image/png', data: Buffer.alloc(200, 7).toString('base64'), filename: 'sink.png', note: 'Water under the sink.' }) }))).json();
  const token = signOwnerToken({ id: created.id, scope: 'quote-photo', exp: Date.now() + 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
  const form = fields => new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, ...fields }) });
  assert.equal((await handler(form({ action: 'save', quote: 'Replace the trap and dry the shelf.', price: '300.00' }))).status, 200);
  assert.equal((await handler(form({ action: 'send', customer_email: email }))).status, 200);
  assert.ok(sent.some(message => message.to === email), 'the customer was sent the quote');
  return created.id;
}

// Review of PR #66: once quote records left the inquiry list, nothing in the
// workspace opened one, so the owner lost the way to prepare (and reopen) a
// follow-up for a quote. Photo quotes have no row under Documents either.
test('a quote the owner sent can still be opened from the workspace for a follow-up', async t => {
  const client = new PGlite();
  t.after(() => client.close());
  await migrate(client);
  const db = drizzle(client);
  const store = createStore(db);
  const submitted = await store.saveInquiry(visitorInquiry(), randomUUID());
  await sendPhotoQuote(db, 'curtis@example.test');
  const handlers = createHandlers({
    getStore: () => store,
    requireOwner: async () => ({ subject: 'owner-test-subject', email: 'owner@example.test' }),
    generation: { followUp: async inquiry => ({ draft: { subject: 'Checking in on your quote', body: `Hello, following up on: ${inquiry.message}` }, model: 'test-model' }) },
  });
  const get = path => handlers.ownerInquiries(new Request(`https://legacyai.space${path}`));

  const lists = await (await get('/api/owner/inquiries')).json();
  assert.deepEqual(lists.inquiries.map(row => row.id), [submitted.id], 'the visitor list holds only what a visitor submitted');
  assert.equal(lists.quotes.length, 1, 'and the quote is listed on its own');
  const [quote] = lists.quotes;
  assert.equal(quote.email, 'curtis@example.test');
  assert.match(quote.message, /^Photo quote sink\.png: Replace the trap/);
  assert.deepEqual(quote.consent, [], 'no consent is made up for a quote');

  // Opening it, preparing a draft and reopening it all work from that row.
  const opened = (await (await get(`/api/owner/inquiries?id=${quote.id}`)).json()).inquiry;
  assert.deepEqual(opened.drafts, []);
  const drafted = await handlers.ownerFollowUp(new Request('https://legacyai.space/api/owner/follow-up', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inquiryId: quote.id, instructions: '' }) }));
  assert.equal(drafted.status, 200);
  assert.equal((await drafted.json()).sent, false);
  const reopened = (await (await get(`/api/owner/inquiries?id=${quote.id}`)).json()).inquiry;
  assert.deepEqual(reopened.drafts.map(draft => draft.subject), ['Checking in on your quote'], 'the saved draft is there when the quote is reopened');

  // The workspace page has the section and the button that opens that view.
  const html = await readFile(new URL('../dist/owner/index.html', import.meta.url), 'utf8');
  const app = await readFile(new URL('../src/owner/app.js', import.meta.url), 'utf8');
  assert.match(html, /<h2>Quotes you sent<\/h2>.*<div id="quote-records"><\/div>/);
  assert.match(app, /data\.inquiries\.quotes/);
  // Each open quote is listed with its follow-up button and its choices (test/owner-marks.test.js).
  assert.match(app, /buttons\.append\(action\('Open quote follow-up',\(\)=>detail\(quote\.id\)\),\.\.\.controls\('quote',quote,quote\.id\)\);[^\n]*\$\('quote-records'\)\.append\(a\)/);
});

// Review of PR #66: a photo quote sent during the digest window used to appear
// (wrongly) under "New inquiries from the site"; with that fixed it was in no
// section at all. It is reported as a quote the owner sent, and never counted
// with the items that need a look.
test('the daily update reports a sent photo quote as a quote, not as an inquiry', async t => {
  const client = new PGlite();
  t.after(() => client.close());
  await migrate(client);
  const db = drizzle(client);
  await createStore(db).saveInquiry(visitorInquiry(), randomUUID());
  await sendPhotoQuote(db, 'curtis@example.test');
  const mailed = [];
  const handlers = createAssistantHandlers({ getDb: () => db, getStore: () => createStore(db), mail: async message => { mailed.push(message); return true; }, env: { CRON_SECRET: 'cron-secret' }, fetcher: async () => { throw new Error('no network in the test'); } });
  const result = await (await handlers.digest(new Request('https://legacyai.space/api/owner/digest?force=1&slot=evening', { headers: { authorization: 'Bearer cron-secret' } }))).json();
  assert.equal(result.sent, true);
  const [digest] = mailed;
  assert.match(digest.body, /New inquiries from the site \(1\)\n- .*marian@example\.test/);
  assert.match(digest.body, /Quotes you sent \(1\)\n- .*curtis@example\.test: Photo quote sink\.png: Replace the trap and dry the shelf\./);
  assert.doesNotMatch(digest.body.split('Quotes you sent')[0], /curtis@example\.test/, 'the quote is not among the inquiries');
  assert.match(digest.subject, /^6 pm update: 1 item need a look/, 'only the visitor\'s inquiry needs a look');
  assert.doesNotMatch(digest.body, /Quiet stretch/);
});
