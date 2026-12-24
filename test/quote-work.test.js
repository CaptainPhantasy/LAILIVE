import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createBooks } from '../lib/books.js';
import { createFollowupHandler } from '../lib/followups.js';
import { createOwnerMarksHandler } from '../lib/owner-marks.js';
import { ensureRecordSchema, quoteInquiryId as quoteInquiryIdFor } from '../lib/document-records.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { createQuoteWork, newerAcceptedRevision, quoteMoney, quoteMoneyLine, acceptedTaxCents, splitTax, parseBilling, billingSentence, selectLines, planInvoices, writeBilling, BILLING_DEFAULT } from '../lib/quote-work.js';

const salt = '0123456789abcdef0123456789abcdef';
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', FRONTDESK_OWNER_PIN_HASH: `${salt}:${scryptSync('123456', salt, 32).toString('hex')}`, INVOICE_SECRET: 'invoice-secret' };
const CUSTOMER = 'pat@example.test';
const NOW = Date.parse('2026-12-20T17:00:00Z');

const SEWER = [
  { description: 'Camera inspection', qty: '1', unit_price: '250' },
  { description: 'Spot repair', qty: '1', unit_price: '1200', choice: 'Option A' },
  { description: 'Full liner', qty: '1', unit_price: '4800', choice: 'Option B' },
  { description: 'Cleanout install', qty: '1', unit_price: '350', optional: true },
];

test('a quote\'s tax carries into the acceptance and its invoices, in proportion to what was chosen', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-tax', { fields: { tax: '145.00' } });
  // The PDF prices the included lines and Option A ($1,450), so the tax is 10% of what is accepted.
  const doc = (await w.docs('quote'))[0];
  assert.equal(acceptedTaxCents(doc, 145000), 14500); assert.equal(acceptedTaxCents(doc, 540000), 54000);
  assert.deepEqual(splitTax(1001, [{ items: [{ qty: '1', unit_price: '1' }] }, { items: [{ qty: '1', unit_price: '1' }] }]), [500, 501], 'the parts add up');
  const accepted = await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe', selection: { choice: 'Option B', optional: [3] } });
  assert.equal(Number(accepted.acceptance.total_cents), 594000);
  const [invoice] = await w.docs('invoice');
  assert.equal(invoice.fields.tax, '540.00');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  assert.equal((await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [invoice.id])).rows[0].amount_cents, 594000);
});

test('several revisions after a sent invoice bill only what is still different, and extra work stays on a draft', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-revs', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  const revise = async (from, price, by = 'owner') => {
    const next = await w.work.changeOrder(from);
    await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [next.id, JSON.stringify([{ description: 'Panel upgrade', qty: '1', unit_price: String(price) }])]);
    assert.equal(await w.documents.deliverDraft(next.id, 1), null);
    const result = await w.work.accept(next.id, { by, via: 'workspace' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return { id: next.id, result };
  };
  const r2 = await revise(quote, 1400);
  assert.match(r2.result.text, /a \$400\.00 invoice for the difference is drafted/);
  // Revision 3 at $1,500 changes the same draft to $500 rather than adding another $500.
  const r3 = await revise(r2.id, 1500);
  assert.match(r3.result.text, /the draft invoice for the difference now asks for \$500\.00/);
  const drafts = (await w.docs('invoice')).filter(doc => doc.status === 'draft');
  assert.equal(drafts.length, 1); assert.equal(drafts[0].items[0].unit_price, '500.00');
  assert.equal((await w.work.send(drafts[0].id)).ok, true);
  // Revision 4 at $1,200, after $1,500 was billed: a $300 credit, and nothing more to bill.
  const r4 = await revise(r3.id, 1200);
  assert.match(r4.result.text, /already sent for \$300\.00 more than the revision; give the customer a \$300\.00 credit/);
  assert.deepEqual((await w.work.list())[0].credits, [{ document: invoice.id, cents: 30000 }]);
  await w.work.recordPayment({ document: invoice.id, cents: 30000, method: 'credit' });
  assert.deepEqual((await w.work.list())[0].credits, []);
  // Revision 5 back at $1,200 bills nothing and offers no new credit: the credit is counted.
  const r5 = await revise(r4.id, 1200);
  assert.doesNotMatch(r5.result.text, /credit|difference/);
  assert.equal((await w.docs('invoice')).filter(doc => doc.status === 'draft').length, 0);
});

test('a revision keeps approved extra work already on the draft invoice', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-extra-rev', { items: [{ description: 'Water heater install', qty: '1', unit_price: '2000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  await w.work.schedule(job, { at: '2026-12-22T15:00:00Z' });
  assert.equal((await w.work.addExtra(job, { description: 'Expansion tank', qty: '1', unitPrice: '120', by: 'owner' })).status, 'approved');
  const next = await w.work.changeOrder(quote);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [next.id, JSON.stringify([{ description: 'Water heater install', qty: '1', unit_price: '2100' }])]);
  assert.equal(await w.documents.deliverDraft(next.id, 1), null);
  assert.equal((await w.work.accept(next.id, { by: 'owner', via: 'workspace' })).ok, true);
  const [draft] = (await w.docs('invoice')).filter(doc => doc.status === 'draft');
  assert.deepEqual(draft.items.map(item => [item.description, item.unit_price]), [['Water heater install', '2100'], ['Extra: Expansion tank', '120']]);
});

test('an updated price for an expired quote replaces the acceptance that was waiting to be honoured', async t => {
  const w = await world(t, { nowMs: Date.parse('2027-01-10T17:00:00Z') });
  const quote = await w.sendQuote('q-expired-2', { items: [{ description: 'Drain cleaning', qty: '1', unit_price: '300' }], fields: { until: '2026-12-31' } });
  assert.equal((await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' })).status, 'awaiting_honour');
  const updated = await w.work.changeOrder(quote);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [updated.id, JSON.stringify([{ description: 'Drain cleaning', qty: '1', unit_price: '350' }])]);
  assert.equal(await w.documents.deliverDraft(updated.id, 1), null);
  assert.equal((await w.work.accept(updated.id, { by: 'customer', via: 'link', signer: 'Pat Doe' })).ok, true);
  assert.equal((await w.docs('invoice')).length, 1);
  assert.equal((await w.work.honour(quote)).status, 409, 'the old price can no longer be honoured');
  assert.equal((await w.docs('invoice')).length, 1);
  assert.deepEqual((await w.work.list()).map(item => item.status), ['active']);
});

test('two payments at once cannot overpay an invoice', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-race', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  const results = await Promise.all([w.work.recordPayment({ document: invoice.id, cents: 60000, method: 'check' }), w.work.recordPayment({ document: invoice.id, cents: 60000, method: 'check' })]);
  assert.deepEqual(results.map(result => result.ok).sort(), [false, true]);
  assert.equal((await w.pg.query(`SELECT paid_cents FROM legacy_invoices WHERE document=$1`, [invoice.id])).rows[0].paid_cents, 60000);
  // The workspace's money line reads what came in since Monday, Indiana time.
  const page = async paidAt => { await w.pg.query('UPDATE legacy_invoice_payments SET paid_at=$1', [paidAt]); return (await (await w.work.handler({ requireOwner: async () => ({ subject: 'owner' }) })(new Request('https://legacyai.space/api/owner/quote-work'))).json()).paidThisWeekCents; };
  assert.equal(await page('2026-12-14T05:30:00Z'), 60000, 'half past midnight on Monday');
  assert.equal(await page('2026-12-14T04:30:00Z'), 0, 'half an hour before it');
});

async function world(t, { nowMs = NOW } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); t.after(() => pg.close());
  const sent = [];
  const mail = async message => { sent.push(message); return true; };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail, now: () => nowMs });
  const onJobCreated = [];
  const work = createQuoteWork({ getDb: () => db, mail, env, now: () => nowMs, documents, dispatcher: { onJobCreated: async id => { onJobCreated.push(id); return { asked: true }; } } });
  // A quote the owner drafted and sent: it is 'sent' and numbered, and the customer has its sign-off link.
  const sendQuote = async (callId, { items = SEWER, fields = {} } = {}) => {
    const saved = await documents.saveDraft(callId, { kind: 'quote', title: 'Sewer line repair', content: 'Repair of the main sewer line.', recipient: CUSTOMER, items, fields: { client: { name: 'Pat Doe' }, subject: 'Sewer line repair', ...fields } }, { notify: false });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(await documents.deliverDraft(saved.id, 1), null);
    return saved.id;
  };
  const docs = async kind => (await pg.query(`SELECT id, kind, title, status, items, fields, version, reference FROM legacy_owner_documents WHERE kind=$1 ORDER BY created_at`, [kind])).rows;
  const toCustomer = () => sent.filter(message => [message.to].flat().includes(CUSTOMER));
  return { pg, db, sent, documents, work, sendQuote, docs, toCustomer, onJobCreated };
}

test('the billing setting reads back as one sentence and changes in plain words', () => {
  assert.equal(billingSentence(BILLING_DEFAULT), 'You bill when the job is done, take no deposit, and nothing goes to a customer until you press Send.');
  let parsed = parseBilling('Take a 25% deposit and send my invoices when a job is done');
  assert.deepEqual(parsed.understood, ['a 25% deposit', 'invoices go out by themselves']);
  assert.equal(parsed.sentence, 'You bill when the job is done, take a 25% deposit when a quote is accepted, and invoices go out by themselves when the job is done; anything else waits for you to press Send.');
  parsed = parseBilling('$500 deposit, bill when the quote is accepted, send the deposit automatically', parsed.setting);
  assert.deepEqual(parsed.setting, { bill: 'acceptance', deposit: { cents: 50000 }, autoSend: { deposit: true, invoices: true } });
  parsed = parseBilling('No deposit. Don\'t send anything automatically.', parsed.setting);
  assert.deepEqual(parsed.setting, { bill: 'acceptance', deposit: null, autoSend: { deposit: false, invoices: false } });
  assert.deepEqual(parseBilling('make it blue').understood, [], 'words it cannot place change nothing');
  // A no is never read as a yes: negated sending phrases turn sending off, and a negated
  // deposit amount means no deposit.
  const on = { bill: 'completion', deposit: { percent: 10 }, autoSend: { deposit: true, invoices: true } };
  assert.deepEqual(parseBilling('Do not send my invoices when a job is done', on).setting.autoSend, { deposit: true, invoices: false });
  assert.deepEqual(parseBilling('Don\'t send the deposit with the accepted quote', on).setting.autoSend, { deposit: false, invoices: true });
  assert.equal(parseBilling('Don\'t take a 50% deposit', on).setting.deposit, null);
  assert.equal(parseBilling('do not take a $500 deposit', on).setting.deposit, null);
});

test('an option must be named when there are several, and only what was chosen carries forward', () => {
  assert.match(selectLines(SEWER, {}).error, /2 options \(Option A, Option B\)\. Say which one was chosen/);
  const picked = selectLines(SEWER, { choice: 'option b', optional: [3] });
  assert.deepEqual(picked.lines.map(line => line.description), ['Camera inspection', 'Full liner', 'Cleanout install']);
  assert.equal(picked.totalCents, 540000);
  assert.match(selectLines(SEWER, { choice: 'Option A', optional: [1] }).error, /not an optional line/);
  assert.deepEqual(planInvoices(picked.lines, { billing: 'visit', visits: 3, subject: 'Sewer' }).map(plan => plan.items[0].unit_price), ['1800.00', '1800.00', '1800.00']);
  assert.deepEqual(planInvoices([{ description: 'a', qty: '1', unit_price: '100' }], { billing: 'visit', visits: 3 }).map(plan => plan.items[0].unit_price), ['33.33', '33.33', '33.34'], 'the last visit takes the odd cents');
});

test('accepting a quote once drafts its job and invoice, tells the owner, and sends the customer nothing', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-accept');
  const customerMailBefore = w.toCustomer().length;
  const refused = await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  assert.equal(refused.status, 400); assert.deepEqual(refused.options, ['Option A', 'Option B']);
  const accepted = await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option B', optional: [3] } });
  assert.equal(accepted.ok, true, accepted.error);
  assert.match(accepted.text, /is accepted for \$5,400\.00\. Drafted: 1 job, 1 invoice\. Nothing went to the customer\./);
  const jobs = (await w.pg.query(`SELECT job_id, status, customer_name, customer_email, source FROM legacy_jobs`)).rows;
  assert.deepEqual(jobs, [{ job_id: 'Q-001-JOB', status: 'draft', customer_name: 'Pat Doe', customer_email: CUSTOMER, source: 'quote Q-001' }]);
  const [invoice] = await w.docs('invoice');
  assert.equal(invoice.status, 'draft');
  assert.deepEqual(invoice.items.map(item => [item.description, item.unit_price]), [['Camera inspection', '250'], ['Full liner', '4800'], ['Cleanout install', '350']]);
  assert.equal(invoice.items.some(item => 'choice' in item || 'optional' in item), false, 'an invoice line carries no option marks');
  // Pressing again, or the customer also accepting, makes nothing new.
  const again = await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.equal(again.already, true); assert.match(again.text, /was already accepted by you\. Nothing new was made\./);
  assert.equal((await w.docs('invoice')).length, 1); assert.equal((await w.pg.query('SELECT count(*)::int AS n FROM legacy_jobs')).rows[0].n, 1);
  assert.equal(w.toCustomer().length, customerMailBefore, 'nothing reached the customer');
  const card = w.sent.find(message => /^Accepted: Q-001 \$5,400\.00, Pat Doe$/.test(message.subject));
  assert.ok(card, 'the owner gets one card');
  assert.match(card.body, /Option chosen: Option B\.\nExtras ticked: Cleanout install\./);
  assert.match(card.body, /- Job Q-001-JOB: a draft\. Schedule it in your workspace/);
  assert.match(card.body, /https:\/\/legacyai\.space\/owner\/#s-quote-work/);
  // Scheduling puts the job on the board and hands it to the dispatcher.
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  const scheduled = await w.work.schedule(job, { at: '2026-12-22T15:00:00Z' });
  assert.match(scheduled.text, /Q-001-JOB is scheduled for Tuesday, December 22 at 10:00 AM \(Indiana time\)\. The dispatcher emailed you who to send\./);
  assert.deepEqual(w.onJobCreated, [job]);
  assert.equal((await w.work.schedule(job, { at: '2026-12-23T15:00:00Z' })).status, 409, 'only a draft is scheduled here');
});

test('a deposit is drafted with the acceptance, holds the final invoice while open, and is taken off it once paid', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a 25% deposit').setting);
  const quote = await w.sendQuote('q-deposit', { items: [{ description: 'Water heater install', qty: '1', unit_price: '2000' }] });
  const accepted = await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.match(accepted.text, /Drafted: 1 job, 1 invoice, a deposit request\./);
  const [final, deposit] = await w.docs('invoice');
  assert.match(deposit.title, /^Deposit for Quote Q-001/); assert.equal(deposit.items[0].unit_price, '500.00');
  assert.equal(await w.work.send(deposit.id).then(result => result.ok), true);
  const held = await w.work.send(final.id);
  assert.equal(held.status, 409); assert.match(held.error, /Deposit request INV-001 is still open \(\$500\.00 owed\)\. Record its payment, or void it/);
  // The review page's Approve goes through the same delivery, so it is held too.
  const viaReview = await w.documents.deliverDraft(final.id, final.version);
  assert.equal(viaReview.status, 409); assert.match((await viaReview.json()).error, /Deposit request INV-001 is still open/);
  // A part payment first, then the rest: the deposit is paid.
  const part = await w.work.recordPayment({ document: deposit.id, cents: 20000, method: 'check' });
  assert.match(part.text, /Recorded \$200\.00 on INV-001 .*\$300\.00 is still owed\./);
  assert.equal((await w.work.recordPayment({ document: deposit.id, cents: 40000 })).status, 400, 'no more than is owed');
  const rest = await w.work.recordPayment({ document: deposit.id, cents: 30000, method: 'cash' });
  assert.match(rest.text, /Nothing more is owed; it is marked paid/);
  const sent = await w.work.send(final.id);
  assert.equal(sent.ok, true, sent.error); assert.match(sent.text, /takes off the \$500\.00 deposit already paid/);
  const registered = (await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [final.id])).rows[0];
  assert.equal(registered.amount_cents, 150000, 'the final invoice asks for the total less the deposit');
  assert.equal((await w.pg.query(`SELECT fields->>'paid' AS paid FROM legacy_owner_documents WHERE id=$1`, [final.id])).rows[0].paid, '500.00');
  // The customer's email shows what was already paid above what is due, as the PDF does.
  const mailed = w.toCustomer().at(-1);
  assert.match(mailed.body, /Invoice total: \$2,000\.00\nPayment received: −\$500\.00\nAmount due \(USD\): \$1,500\.00/);
  // The daily update and the monthly report count it once each: one quote sent and
  // accepted, $2,000 booked, $2,000 invoiced (deposit plus the rest), $500 paid.
  const figures = await quoteMoney(w.db, { start: '2000-01-01T00:00:00Z', end: '2100-01-01T00:00:00Z' });
  assert.deepEqual(figures, { quotesSent: 1, quotesAccepted: 1, bookedCents: 200000, invoicedCents: 200000, paidCents: 50000 });
  assert.equal(quoteMoneyLine(figures, 'this month so far'), 'Quotes and money this month so far: 1 quote sent, 1 accepted; $2,000.00 booked, $2,000.00 invoiced, $500.00 paid.');
  assert.equal(quoteMoneyLine({ quotesSent: 0, quotesAccepted: 0, bookedCents: 0, invoicedCents: 0, paidCents: 0 }, 'today'), '', 'a quiet day adds no line');
});

test('a quote accepted after its date waits for the owner to honour it or send an updated price', async t => {
  // Valid through the end of the year, accepted in January.
  const w = await world(t, { nowMs: Date.parse('2027-01-10T17:00:00Z') });
  const quote = await w.sendQuote('q-expired', { items: [{ description: 'Drain cleaning', qty: '1', unit_price: '300' }], fields: { until: '2026-12-31' } });
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'phone' })).needsHonour, true);
  const late = await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.equal(late.status, 'awaiting_honour'); assert.match(late.text, /the owner will confirm the price with you/);
  assert.equal((await w.docs('invoice')).length, 0, 'nothing drafted yet');
  assert.ok(w.sent.some(message => /^Accepted after its date: Q-001/.test(message.subject) && /Honour the old price .* or Send an updated price/.test(message.body)));
  const honoured = await w.work.honour(quote);
  assert.equal(honoured.ok, true); assert.equal((await w.docs('invoice')).length, 1);
  const updated = await w.work.changeOrder(quote);
  assert.equal(updated.ok, true); assert.match(updated.text, /Revision 2 of Quote Q-001 .* is drafted/);
  const revision = (await w.docs('quote')).at(-1);
  assert.equal(revision.fields.revises, quote); assert.equal(revision.fields.revision, 2); assert.equal(revision.fields.until, undefined);
});

test('a revision accepted after the invoice went out leaves that invoice alone and drafts the difference or offers a credit', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-change', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  // A bigger job: revision 2 at $1,400.
  const more = await w.work.changeOrder(quote);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [more.id, JSON.stringify([{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }, { description: 'Surge protector', qty: '1', unit_price: '400' }])]);
  assert.equal(await w.documents.deliverDraft(more.id, 1), null);
  const second = await w.work.accept(more.id, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.equal(second.ok, true, JSON.stringify(second)); assert.match(second.text, /Revision 2 .* is accepted\. .*was already sent, so it stays as it is; a \$400\.00 invoice for the difference is drafted\./);
  const sentInvoice = (await w.pg.query(`SELECT status, version FROM legacy_owner_documents WHERE id=$1`, [invoice.id])).rows[0];
  assert.deepEqual(sentInvoice, { status: 'sent', version: 1 }, 'a sent invoice is never edited');
  assert.equal((await w.docs('invoice')).at(-1).items[0].unit_price, '400.00');
  // A smaller one: revision 3 at $900 is a $100 credit on the sent invoice.
  const less = await w.work.changeOrder(more.id);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [less.id, JSON.stringify([{ description: 'Panel upgrade', qty: '1', unit_price: '900' }])]);
  assert.equal(await w.documents.deliverDraft(less.id, 1), null);
  const third = await w.work.accept(less.id, { by: 'owner', via: 'workspace' });
  assert.match(third.text, /already sent for \$100\.00 more than the revision; give the customer a \$100\.00 credit/);
  const [listed] = await w.work.list();
  assert.equal(listed.revision, 3); assert.deepEqual(listed.credits, [{ document: invoice.id, cents: 10000 }]);
  const credit = await w.work.recordPayment({ document: invoice.id, cents: 10000, method: 'credit' });
  assert.match(credit.text, /^Credited \$100\.00 on INV-001/);
  assert.deepEqual((await w.work.list())[0].credits, []);
});

test('extra work on a fixed price waits for the owner; on time and materials it goes straight on the invoice', async t => {
  const w = await world(t);
  const fixed = await w.sendQuote('q-fixed', { items: [{ description: 'Furnace tune-up', qty: '1', unit_price: '180' }] });
  await w.work.accept(fixed, { by: 'owner', via: 'workspace' });
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  const found = await w.work.addExtra(job, { description: 'Replace igniter', qty: '1', unitPrice: '95', by: 'technician' });
  assert.equal(found.status, 'pending'); assert.match(found.text, /fixed-price job, so the owner approves it before it is billed/);
  assert.ok(w.sent.some(message => /^Extra work found on Q-001-JOB: \$95\.00$/.test(message.subject)));
  let [invoice] = await w.docs('invoice');
  assert.equal(invoice.items.length, 1, 'not billed before approval');
  assert.match((await w.work.decideExtra(found.id, true)).text, /Approved Replace igniter/);
  [invoice] = await w.docs('invoice');
  assert.deepEqual(invoice.items.map(item => item.description), ['Furnace tune-up', 'Extra: Replace igniter']);
  assert.equal(invoice.version, 2, 'the draft says it changed');

  const tm = await w.sendQuote('q-tm', { items: [{ description: 'Labor', qty: '2', unit: 'hr', unit_price: '90' }], fields: { pricing: 'time_and_materials' } });
  await w.work.accept(tm, { by: 'owner', via: 'workspace' });
  const tmJob = (await w.pg.query(`SELECT id FROM legacy_jobs WHERE job_id='Q-002-JOB'`)).rows[0].id;
  assert.equal((await w.work.addExtra(tmJob, { description: 'Extra hour', qty: '1', unitPrice: '90', by: 'technician' })).status, 'approved');
  assert.deepEqual((await w.docs('invoice')).at(-1).items.map(item => item.description), ['Labor', 'Extra: Extra hour']);
});

test('several visits billed per visit: each visit is a job, and a done visit sends its own invoice when the owner said so', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Send my invoices when a job is done').setting);
  const quote = await w.sendQuote('q-visits', { items: [{ description: 'Lawn care season', qty: '1', unit_price: '900' }], fields: { visits: 3, billing: 'visit' } });
  const accepted = await w.work.accept(quote, { by: 'owner', via: 'email' });
  assert.match(accepted.text, /Drafted: 3 jobs, 3 invoices\./);
  const jobs = (await w.pg.query(`SELECT j.id, j.job_id, l.visit FROM legacy_jobs j JOIN legacy_quote_links l ON l.target=j.id ORDER BY l.visit`)).rows;
  assert.deepEqual(jobs.map(job => job.job_id), ['Q-001-V1', 'Q-001-V2', 'Q-001-V3']);
  const done = await w.work.jobDone(jobs[1].id);
  assert.equal(done.sent.length, 1);
  const invoices = await w.docs('invoice');
  assert.deepEqual(invoices.map(doc => doc.status), ['draft', 'sent', 'draft'], 'only visit 2\'s invoice went out');
  assert.equal(w.toCustomer().filter(message => /Visit 2 of 3/.test(message.subject + message.body)).length, 1);
});

test('reopening discards untouched drafts, asks before cancelling a scheduled job, and keeps a sent invoice', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-reopen', { items: [{ description: 'Roof repair', qty: '1', unit_price: '700' }], fields: { visits: 2 } });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [first] = (await w.pg.query(`SELECT j.id FROM legacy_jobs j JOIN legacy_quote_links l ON l.target=j.id ORDER BY l.visit`)).rows;
  await w.work.schedule(first.id, { at: '2026-12-28T15:00:00Z' });
  const asked = await w.work.reopen(quote);
  assert.equal(asked.needsConfirm, true); assert.match(asked.error, /Q-001-V1 is already scheduled\. Reopening cancels it/);
  const done = await w.work.reopen(quote, { confirm: true });
  assert.match(done.text, /^Reopened Quote Q-001 .*: it is no longer accepted, and the drafts nobody had touched were discarded\. Q-001-V1 was cancelled and taken off the board\./);
  assert.deepEqual((await w.pg.query(`SELECT status FROM legacy_jobs ORDER BY job_id`)).rows.map(row => row.status), ['cancelled', 'cancelled']);
  assert.deepEqual((await w.docs('invoice')).map(doc => doc.status), ['cancelled']);
  assert.deepEqual(await w.work.list(), []);
  // Accepted again: a fresh set of drafts, and the sent invoice from then is kept and named on reopen.
  const again = await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  assert.match(again.text, /Drafted: 2 jobs, 1 invoice\./);
  const invoice = (await w.docs('invoice')).at(-1);
  await w.work.send(invoice.id);
  const kept = await w.work.reopen(quote);
  assert.match(kept.text, /INV-001 was already sent and stays open; void it or credit it if it should not stand\./);
});

test('the customer picks an option and extras on the sign-off link, and signing accepts the quote', async t => {
  const { createSignoffHandler } = await import('../lib/signoffs.js');
  const w = await world(t);
  const quote = await w.sendQuote('q-signoff');
  const delivered = w.toCustomer().at(-1);
  const link = `${delivered.body} ${delivered.html || ''}`.match(/https:\/\/legacyai\.space\/api\/frontdesk\/signoff\?token=[^\s"'<]+/)[0].replace(/&amp;/g, '&');
  const signoff = createSignoffHandler({ getDb: () => w.db, mail: async message => { w.sent.push(message); return true; }, env, now: () => NOW, quoteWork: w.work });
  const page = await (await signoff(new Request(link))).text();
  assert.match(page, /Choose one option/); assert.match(page, /<b>Option A<\/b>: Spot repair \(\$1,450\.00 in all\)/); assert.match(page, /<b>Option B<\/b>: Full liner \(\$5,050\.00 in all\)/);
  assert.match(page, /Option A \(choose one\): 1 x 1200 - Spot repair/); assert.match(page, /Optional extra: 1 x 350 - Cleanout install/);
  assert.match(page, /Cleanout install \(adds \$350\.00\)/);
  const token = new URL(link).searchParams.get('token');
  const sign = fields => { const form = new FormData(); form.set('token', token); form.set('action', 'sign'); form.set('name', 'Pat Doe'); form.set('agree', 'yes'); for (const [key, value] of fields) form.append(key, value); return signoff(new Request('https://legacyai.space/api/frontdesk/signoff', { method: 'POST', body: form })); };
  const missing = await (await sign([])).text();
  assert.match(missing, /Choose one, then sign\./);
  assert.equal((await w.pg.query(`SELECT status FROM legacy_owner_documents WHERE id=$1`, [quote])).rows[0].status, 'sent', 'nothing was signed without a choice');
  const signed = await (await sign([['choice', 'Option A'], ['optional', '3']])).text();
  assert.match(signed, /Thank you\. You accepted this quote for \$1,800\.00\. We have been told and will be in touch to schedule the work\./);
  const [listed] = await w.work.list();
  assert.equal(listed.acceptedBy, 'customer'); assert.equal(listed.signer, 'Pat Doe'); assert.equal(listed.choice, 'Option A'); assert.deepEqual(listed.extrasChosen, ['Cleanout install']);
  assert.equal(listed.jobs[0].status, 'draft'); assert.equal(listed.invoices[0].status, 'draft');
  // The signed copy keeps the quote as offered and records what was chosen and its total.
  const { acceptedChoiceLine } = await import('../lib/signoffs.js');
  const accepted = (await w.pg.query(`SELECT selection, total_cents FROM legacy_quote_acceptances WHERE quote=$1`, [quote])).rows[0];
  assert.equal(acceptedChoiceLine(accepted), 'Chose Option A, with Cleanout install. Accepted total: $1,800.00.');
  assert.equal(acceptedChoiceLine({ selection: { choice: null, extras: [] }, total_cents: 100 }), '', 'a plain quote adds nothing');
  const pdf = await signoff(new Request(`${link}&pdf=1`));
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
});

test('the technician adds extra work from the job page once the job is scheduled', async t => {
  const { createJobHandler, jobLink } = await import('../lib/jobs.js');
  const w = await world(t);
  const quote = await w.sendQuote('q-tech', { items: [{ description: 'Gutter cleaning', qty: '1', unit_price: '150' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  const jobs = createJobHandler({ getDb: () => w.db, mail: async () => true, env, now: () => NOW, quoteWork: w.work });
  const link = jobLink(job, { env, now: () => NOW });
  assert.match(await (await jobs(new Request(link))).text(), /This job is not on the schedule yet/);
  await w.work.schedule(job, { at: '2026-12-22T15:00:00Z' });
  const page = await (await jobs(new Request(link))).text();
  assert.match(page, /<h2>Extra work found<\/h2>/);
  const form = new FormData(); form.set('token', new URL(link).searchParams.get('token')); form.set('action', 'extra'); form.set('description', 'Downspout repair'); form.set('qty', '1'); form.set('unit_price', '60');
  // A kept extra answers with a redirect, so refreshing the job page cannot add it twice.
  const posted = await jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', body: form }));
  assert.equal(posted.status, 303);
  const after = new URL(posted.headers.get('location'), 'https://legacyai.space');
  assert.equal(after.searchParams.get('kept'), 'extra-pending');
  const added = await (await jobs(new Request(after))).text();
  assert.match(added, /It is a fixed-price job, so the owner approves it before it is billed\./);
  assert.match(added, /1 x Downspout repair at \$60 each: waiting for the owner/);
  await jobs(new Request(after));
  assert.equal(Number((await w.pg.query(`SELECT count(*) FROM legacy_job_extras`)).rows[0].count), 1);
});

test('Darla accepts a quote by phone or email from its number and the option said', async t => {
  const { createServiceRunner } = await import('../lib/darla-services.js');
  const w = await world(t);
  const quote = await w.sendQuote('q-darla');
  const run = createServiceRunner({ getDb: () => w.db, mail: async message => { w.sent.push(message); return true; }, env, now: () => NOW, extractService: async () => ({ quote: 'Q-001', option: 'Option B', extras: ['cleanout'] }) });
  const result = await run('quote_accept', 'Pat accepted Q-001, the full liner with the cleanout', { channel: 'phone' });
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /Quote Q-001 .* is accepted for \$5,400\.00/);
  const [listed] = await w.work.list();
  assert.equal(listed.via, 'phone'); assert.equal(listed.choice, 'Option B'); assert.equal(listed.quote, quote);
  const missing = await createServiceRunner({ getDb: () => w.db, mail: async () => true, env, now: () => NOW, extractService: async () => ({ quote: 'Q-404' }) })('quote_accept', 'Q-404 was accepted', { channel: 'email' });
  assert.match(missing.message, /I found no sent quote for Q-404\. Nothing was accepted\./);
});

// ---- Review findings on PR 98 (2026-12-23) ----------------------------------------

test('a deposit larger than the last invoice spills onto the earlier one, so the customer never pays more than the quote', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a $750 deposit').setting);
  const quote = await w.sendQuote('q-spill', { items: [{ description: 'Two-visit repair', qty: '1', unit_price: '1000' }], fields: { visits: 2, billing: 'visit' } });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [visit1, visit2, deposit] = await w.docs('invoice');
  assert.match(deposit.title, /^Deposit/);
  assert.equal((await w.work.send(deposit.id)).ok, true);
  await w.work.recordPayment({ document: deposit.id, cents: 75000, method: 'check' });
  assert.equal((await w.work.send(visit1.id)).ok, true);
  assert.equal((await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [visit1.id])).rows[0].amount_cents, 25000, 'visit 1 takes the $250 the last invoice cannot hold');
  const last = await w.work.send(visit2.id);
  assert.equal(last.ok, true, last.error);
  assert.equal((await w.pg.query(`SELECT fields->>'paid' AS paid FROM legacy_owner_documents WHERE id=$1`, [visit2.id])).rows[0].paid, '500.00');
  const owed = (await w.pg.query(`SELECT COALESCE(sum(amount_cents),0)::int AS n FROM legacy_invoices WHERE document IN ($1,$2)`, [visit1.id, visit2.id])).rows[0].n;
  assert.equal(75000 + owed, 100000, 'deposit plus both invoices is exactly the quote');
});

test('money paid on a deposit before its balance was voided still comes off the final invoice', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a 25% deposit').setting);
  const quote = await w.sendQuote('q-void', { items: [{ description: 'Water heater install', qty: '1', unit_price: '2000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [final, deposit] = await w.docs('invoice');
  assert.equal((await w.work.send(deposit.id)).ok, true);
  await w.work.recordPayment({ document: deposit.id, cents: 20000, method: 'cash' });
  await w.pg.query(`UPDATE legacy_invoices SET status='void' WHERE document=$1`, [deposit.id]);
  const sent = await w.work.send(final.id);
  assert.equal(sent.ok, true, sent.error);
  assert.match(sent.text, /takes off the \$200\.00 deposit already paid/);
  assert.equal((await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [final.id])).rows[0].amount_cents, 180000);
});

test('an acceptance whose drafting failed part way is finished by the next accept, with nothing drafted twice', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-resume', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  const save = w.documents.saveDraft;
  let failNext = true;
  w.documents.saveDraft = async (...args) => {
    if (failNext && args[1]?.kind === 'invoice') { failNext = false; return { status: 503, body: { response: 'The preview could not be made just now.' } }; }
    return save(...args);
  };
  await assert.rejects(w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' }));
  assert.equal((await w.pg.query(`SELECT count(*)::int AS n FROM legacy_jobs`)).rows[0].n, 1, 'the job was made before the failure');
  assert.equal((await w.docs('invoice')).length, 0);
  const again = await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.equal(again.ok, true); assert.notEqual(again.already, true, 'the retry finished the work rather than saying it was done');
  assert.equal((await w.pg.query(`SELECT count(*)::int AS n FROM legacy_jobs`)).rows[0].n, 1, 'the job is not drafted twice');
  assert.equal((await w.docs('invoice')).length, 1);
  const third = await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  assert.equal(third.already, true, 'once drafted, accepting again changes nothing');
  assert.equal((await w.docs('invoice')).length, 1);
});

test('a credit offered after a lowered price can be given on an invoice that was already paid', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-paid-credit', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  assert.match((await w.work.recordPayment({ document: invoice.id, cents: 100000, method: 'check' })).text, /marked paid/);
  const lower = await w.work.changeOrder(quote);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [lower.id, JSON.stringify([{ description: 'Panel upgrade', qty: '1', unit_price: '900' }])]);
  assert.equal(await w.documents.deliverDraft(lower.id, 1), null);
  assert.equal((await w.work.accept(lower.id, { by: 'owner', via: 'workspace' })).ok, true);
  assert.deepEqual((await w.work.list())[0].credits, [{ document: invoice.id, cents: 10000 }]);
  assert.equal((await w.work.recordPayment({ document: invoice.id, cents: 200000, method: 'credit' })).status, 400, 'never more than was paid');
  const credit = await w.work.recordPayment({ document: invoice.id, cents: 10000, method: 'credit' });
  assert.equal(credit.ok, true, credit.error);
  assert.match(credit.text, /^Credited \$100\.00 on INV-001 .*already paid, so the customer is owed \$100\.00 back/);
  assert.deepEqual((await w.work.list())[0].credits, [], 'the offer is settled');
  assert.equal((await w.work.recordPayment({ document: invoice.id, cents: 5000, method: 'check' })).status, 409, 'a paid invoice still takes no more payments');
});

test('once a newer revision is accepted, an older revision cannot be accepted or roll the work back', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-older', { items: [{ description: 'Roof repair', qty: '1', unit_price: '1000' }] });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const priced = async (draft, price) => { await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [draft.id, JSON.stringify([{ description: 'Roof repair', qty: '1', unit_price: String(price) }])]); assert.equal(await w.documents.deliverDraft(draft.id, 1), null); };
  const r2 = await w.work.changeOrder(quote); await priced(r2, 1200);
  const r3 = await w.work.changeOrder(quote); await priced(r3, 1500);
  assert.equal((await w.work.accept(r3.id, { by: 'customer', via: 'link', signer: 'Pat Doe' })).ok, true);
  const older = await w.work.accept(r2.id, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.equal(older.status, 409); assert.equal(older.newer, 3);
  assert.match(older.error, /Revision 3 .* was already accepted, so this older version cannot be accepted/);
  const [listed] = await w.work.list();
  assert.equal(listed.revision, 3); assert.equal(listed.totalCents, 150000);
  const [draft] = (await w.docs('invoice')).filter(doc => doc.status === 'draft');
  assert.equal(Number(draft.items[0].unit_price), 1500, 'the invoice still follows revision 3');
  assert.equal(await newerAcceptedRevision(w.db, (await w.docs('quote')).find(doc => doc.id === r2.id)), 3);
});

test('extra work never goes on an invoice that left draft while it was being added', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-race-extra', { items: [{ description: 'Labor', qty: '2', unit: 'hr', unit_price: '90' }], fields: { pricing: 'time_and_materials' } });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  // The owner presses Send while the technician adds an hour: the invoice leaves draft
  // between the read and the change.
  let armed = true;
  const racing = new Proxy(w.db, { get(target, key) {
    if (key === 'transaction') return async fn => { if (armed) { armed = false; await w.pg.query(`UPDATE legacy_owner_documents SET status='sending' WHERE id=$1`, [invoice.id]); } return target.transaction(fn); };
    const value = target[key]; return typeof value === 'function' ? value.bind(target) : value;
  } });
  const work = createQuoteWork({ getDb: () => racing, mail: async () => true, env, now: () => NOW, documents: w.documents, dispatcher: { onJobCreated: async () => ({ asked: true }) } });
  assert.equal((await work.addExtra(job, { description: 'Extra hour', qty: '1', unitPrice: '90', by: 'technician' })).status, 'approved');
  const sentInvoice = (await w.pg.query(`SELECT items FROM legacy_owner_documents WHERE id=$1`, [invoice.id])).rows[0];
  assert.deepEqual(sentInvoice.items.map(item => item.description), ['Labor'], 'the invoice being sent was not changed');
  const extra = (await w.pg.query(`SELECT billed_on FROM legacy_job_extras`)).rows[0];
  assert.notEqual(extra.billed_on, invoice.id);
  const own = (await w.pg.query(`SELECT items, status FROM legacy_owner_documents WHERE id=$1`, [extra.billed_on])).rows[0];
  assert.deepEqual([own.status, own.items.map(item => item.description)], ['draft', ['Extra: Extra hour']], 'the extra is on its own draft invoice');
});

// ---- Review findings on PR 101 (2026-12-23) ---------------------------------------

test('an updated price for a quote that was only waiting to be honoured drafts its deposit as a first acceptance', async t => {
  const w = await world(t, { nowMs: Date.parse('2027-01-10T17:00:00Z') });
  await writeBilling(w.db, parseBilling('Take a 25% deposit').setting);
  const quote = await w.sendQuote('q-expired-deposit', { items: [{ description: 'Drain cleaning', qty: '1', unit_price: '400' }], fields: { until: '2026-12-31' } });
  assert.equal((await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' })).status, 'awaiting_honour');
  const updated = await w.work.changeOrder(quote);
  await w.pg.query(`UPDATE legacy_owner_documents SET items=$2::jsonb WHERE id=$1`, [updated.id, JSON.stringify([{ description: 'Drain cleaning', qty: '1', unit_price: '500' }])]);
  assert.equal(await w.documents.deliverDraft(updated.id, 1), null);
  const accepted = await w.work.accept(updated.id, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  assert.match(accepted.text, /Drafted: 1 job, 1 invoice, a deposit request\./);
  assert.deepEqual((await w.docs('invoice')).map(doc => doc.title.split(' for ')[0]), ['Invoice', 'Deposit']);
});

test('a payment the owner entered on an invoice stays when the deposit is shared across the quote\'s invoices', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a $200 deposit').setting);
  const quote = await w.sendQuote('q-owner-paid', { items: [{ description: 'Two-visit job', qty: '1', unit_price: '1000' }], fields: { visits: 2, billing: 'visit' } });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [visit1, visit2, deposit] = await w.docs('invoice');
  assert.equal((await w.work.send(deposit.id)).ok, true);
  await w.work.recordPayment({ document: deposit.id, cents: 20000, method: 'cash' });
  // The owner notes $100 already received on visit 1, as the review page's field does.
  await w.pg.query(`UPDATE legacy_owner_documents SET fields = fields || '{"paid":"100.00"}'::jsonb WHERE id=$1`, [visit1.id]);
  assert.equal((await w.work.send(visit1.id)).ok, true);
  assert.equal((await w.work.send(visit2.id)).ok, true);
  const due = async id => (await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [id])).rows[0].amount_cents;
  assert.equal(await due(visit1.id), 40000, 'visit 1 keeps the $100 the owner entered');
  assert.equal(await due(visit2.id), 30000, 'visit 2 takes the $200 deposit');
  const fields = (await w.pg.query(`SELECT fields FROM legacy_owner_documents WHERE id=$1`, [visit2.id])).rows[0].fields;
  assert.deepEqual([fields.paid, fields.depositApplied], ['200.00', '200.00']);
});

test('extra work added at the same moment after the invoice went out is billed once, on an invoice that stands', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-extra-race', { items: [{ description: 'Labor', qty: '2', unit: 'hr', unit_price: '90' }], fields: { pricing: 'time_and_materials' } });
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  const [invoice] = await w.docs('invoice');
  assert.equal((await w.work.send(invoice.id)).ok, true);
  const job = (await w.pg.query(`SELECT id FROM legacy_jobs`)).rows[0].id;
  await Promise.all([
    w.work.addExtra(job, { description: 'Extra hour', qty: '1', unitPrice: '90', by: 'technician' }),
    w.work.addExtra(job, { description: 'Fittings', qty: '1', unitPrice: '25', by: 'technician' }),
  ]);
  const extras = (await w.pg.query(`SELECT e.description, e.billed_on, d.status, d.items FROM legacy_job_extras e LEFT JOIN legacy_owner_documents d ON d.id=e.billed_on`)).rows;
  assert.equal(extras.length, 2);
  for (const extra of extras) {
    assert.equal(extra.status, 'draft', `${extra.description} is on a draft invoice that stands`);
    assert.equal(extra.items.filter(item => item.description === `Extra: ${extra.description}`).length, 1);
  }
  const lines = (await w.pg.query(`SELECT items FROM legacy_owner_documents WHERE kind='invoice' AND status <> 'cancelled' AND id <> $1`, [invoice.id])).rows.flatMap(row => row.items.map(item => item.description));
  assert.deepEqual(lines.sort(), ['Extra: Extra hour', 'Extra: Fittings'], 'each extra is billed exactly once');
});

test('a credit given after an invoice was paid comes out of income the same whichever order the books were brought in', async t => {
  const run = async syncBetween => {
    const w = await world(t);
    const books = createBooks({ getDb: () => w.db, mail: async () => true, env, now: () => NOW, readReceipt: null, log: () => {} });
    const quote = await w.sendQuote('q-books', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
    await w.work.accept(quote, { by: 'owner', via: 'workspace' });
    const [invoice] = await w.docs('invoice');
    assert.equal((await w.work.send(invoice.id)).ok, true);
    await w.work.recordPayment({ document: invoice.id, cents: 100000, method: 'check' });
    if (syncBetween) await books.syncPayments();
    await w.pg.query(`UPDATE legacy_invoice_payments SET paid_at = paid_at - interval '1 minute' WHERE method <> 'credit'`);
    await w.pg.query(`UPDATE legacy_invoices SET paid_at = paid_at - interval '1 minute'`);
    assert.equal((await w.work.recordPayment({ document: invoice.id, cents: 10000, method: 'credit' })).ok, true);
    await books.syncPayments();
    return (await w.pg.query(`SELECT COALESCE(sum(amount_cents),0)::int AS n FROM legacy_ledger_entries WHERE direction='in' AND voided_at IS NULL`)).rows[0].n;
  };
  assert.equal(await run(true), 90000, 'brought in before the credit');
  assert.equal(await run(false), 90000, 'brought in after the credit');
});

test('an unsent deposit request holds the final invoice, and a deposit cannot go out after the final invoice', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a 25% deposit').setting);
  const quote = await w.sendQuote('q-unsent-deposit', { items: [{ description: 'Water heater install', qty: '1', unit_price: '2000' }] });
  await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  const [final, deposit] = await w.docs('invoice');
  // The deposit request is still a draft: sending the final invoice first would let both ask for $500.
  const held = await w.work.send(final.id);
  assert.equal(held.status, 409); assert.match(held.error, /The \$500\.00 deposit request has not been sent yet\. Send it from Accepted quotes and record its payment, or discard it, before you send the final invoice/);
  // Discarding the deposit request lets the final invoice go out for the whole price.
  assert.equal((await w.work.discard('document', deposit.id)).ok, true);
  const sent = await w.work.send(final.id);
  assert.equal(sent.ok, true, sent.error);
  assert.equal((await w.pg.query(`SELECT amount_cents FROM legacy_invoices WHERE document=$1`, [final.id])).rows[0].amount_cents, 200000);
});

test('a deposit request cannot be sent once the final invoice has gone out', async t => {
  const w = await world(t);
  await writeBilling(w.db, parseBilling('Take a 25% deposit').setting);
  const quote = await w.sendQuote('q-late-deposit', { items: [{ description: 'Water heater install', qty: '1', unit_price: '2000' }] });
  await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe' });
  const [final, deposit] = await w.docs('invoice');
  // An invoice sent before this check existed, as if it had slipped past the hold.
  await w.pg.query(`UPDATE legacy_owner_documents SET status='sent' WHERE id=$1`, [final.id]);
  const refused = await w.work.send(deposit.id);
  assert.equal(refused.status, 409); assert.match(refused.error, /The final invoice( INV-\d+)? has already gone out, so this deposit request would ask for the same money twice/);
  assert.equal(w.toCustomer().filter(message => /Deposit/.test(message.subject || '')).length, 0, 'no deposit request reached the customer');
});

// ---- 1.3.8: a planned follow-up about a quote is held once the customer has answered ----

// A follow-up plan for the quote's customer, approved, and the due run that sends it.
async function plannedFollowup(w, { email = CUSTOMER, inquiry, getDb = () => w.db } = {}) {
  const followups = createFollowupHandler({ getDb, mail: async message => { w.sent.push(message); return true; }, env, now: () => NOW });
  const call = body => followups(new Request('https://legacyai.space/api/frontdesk/followups', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': env.RECEPTIONIST_WEBHOOK_SECRET }, body: JSON.stringify(body) }));
  const id = inquiry || (await w.pg.query(`SELECT i.id FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id WHERE c.email=$1 ORDER BY i.created_at DESC LIMIT 1`, [email])).rows[0].id;
  const planned = await call({ inquiry_id: id, steps: [{ delay_days: 0, subject: 'About your sewer quote', body: 'Just checking whether you had any questions about the quote we sent you.' }] });
  assert.equal(planned.status, 200, await planned.clone().text());
  await w.pg.query(`UPDATE legacy_followup_steps SET status='approved', approved_at=now() WHERE inquiry_id=$1`, [id]);
  const step = async () => (await w.pg.query(`SELECT id, status, stop_reason FROM legacy_followup_steps WHERE inquiry_id=$1`, [id])).rows[0];
  // The owner's follow-up page, as the link in his emails opens it.
  const press = async action => {
    const token = signOwnerToken({ id, scope: 'followups', exp: NOW + 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
    const response = await followups(new Request('https://legacyai.space/api/frontdesk/followups', { method: 'POST', body: new URLSearchParams({ token, step: (await step()).id, action }) }));
    assert.equal(response.status, 200, action);
    return response.text();
  };
  return { run: async () => (await call({ action: 'due' })).json(), step, press, inquiry: id };
}
const followupsTo = w => w.toCustomer().filter(message => message.subject === 'About your sewer quote');

test('a follow-up about a quote is not sent once the customer has accepted it, from the workspace or the sign-off page', async t => {
  for (const via of ['workspace', 'link']) {
    const w = await world(t);
    const quote = await w.sendQuote(`q-fu-${via}`);
    const plan = await plannedFollowup(w);
    if (via === 'workspace') assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
    else assert.equal((await w.work.accept(quote, { by: 'customer', via: 'link', signer: 'Pat Doe', selection: { choice: 'Option A' } })).ok, true);
    const result = await plan.run();
    assert.deepEqual([result.sent, result.held], [0, 1], via);
    assert.equal(followupsTo(w).length, 0, `${via}: nothing went to the customer`);
    const step = await plan.step();
    assert.equal(step.status, 'held', 'kept, not deleted');
    assert.match(step.stop_reason, /^the customer accepted quote Q-001 on [A-Z][a-z]+ \d{1,2}, \d{4}$/);
    const notice = w.sent.find(message => message.subject === 'Follow-up not sent: Pat Doe');
    assert.ok(notice && ![notice.to].flat().includes(CUSTOMER), 'the owner is told, the customer is not');
    assert.match(notice.body, /was not sent, because the customer accepted quote Q-001 on [A-Z][a-z]+ \d{1,2}, \d{4}\. Nothing was sent to the customer\./);
    assert.match(notice.body, /press "Reopen as a draft", then "Approve"[^]*https:\/\/legacyai\.space\/api\/frontdesk\/followups\?token=/, 'the notice says how to send it anyway');
  }
});

test('a follow-up about a quote is held when the quote is declined, replaced, or the customer wrote back; an open quote still gets it', async t => {
  // Declined, as the owner marks it.
  let w = await world(t);
  let quote = await w.sendQuote('q-fu-declined');
  let plan = await plannedFollowup(w);
  const marks = createOwnerMarksHandler({ getDb: () => w.db, requireOwner: async () => ({ subject: 'owner' }) });
  const marked = await marks(new Request('https://legacyai.space/api/owner/marks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'document', id: quote, action: 'close', mark: 'declined' }) }));
  assert.equal(marked.status, 200);
  assert.equal((await plan.run()).held, 1);
  assert.equal((await plan.step()).stop_reason, 'quote Q-001 is marked declined');
  assert.equal(followupsTo(w).length, 0);
  // Replaced by a newer price the customer has not answered yet.
  w = await world(t);
  quote = await w.sendQuote('q-fu-replaced', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  plan = await plannedFollowup(w);
  await w.work.accept(quote, { by: 'owner', via: 'workspace' });
  await w.pg.query(`DELETE FROM legacy_quote_acceptances`); // only the replacement is under test here
  const next = await w.work.changeOrder(quote);
  assert.equal(await w.documents.deliverDraft(next.id, 1), null);
  assert.equal((await plan.run()).held, 1);
  assert.equal((await plan.step()).stop_reason, 'quote Q-001 was replaced by quote Q-002');
  // The customer wrote back after the plan was made.
  w = await world(t);
  await w.sendQuote('q-fu-reply');
  plan = await plannedFollowup(w);
  await w.pg.query(`CREATE TABLE IF NOT EXISTS legacy_owner_email_receipts (mailbox text NOT NULL, uid bigint NOT NULL, message_hash text NOT NULL, sender text NOT NULL DEFAULT '', outcome text NOT NULL DEFAULT 'claimed', document uuid, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (mailbox, uid))`);
  await w.pg.query(`INSERT INTO legacy_owner_email_receipts(mailbox,uid,message_hash,sender,outcome,created_at) VALUES ('INBOX',7,'h','PAT@example.test','customer-reply', now() + interval '1 minute')`);
  assert.equal((await plan.run()).held, 1);
  assert.match((await plan.step()).stop_reason, /^the customer wrote back on [A-Z][a-z]+ \d{1,2}, \d{4}$/);
  // An open quote nobody has answered: the follow-up goes, as before.
  w = await world(t);
  await w.sendQuote('q-fu-open');
  plan = await plannedFollowup(w);
  const open = await plan.run();
  assert.deepEqual([open.sent, open.held], [1, 0]);
  assert.equal(followupsTo(w).length, 1);
  assert.equal((await plan.step()).status, 'sent');
});

test('a follow-up for an inquiry that is not a quote is sent as before, even when the same customer accepted a quote', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-fu-other');
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  const contact = (await w.pg.query(`SELECT id FROM legacy_contacts WHERE email=$1`, [CUSTOMER])).rows[0].id;
  const visitor = '77777777-1111-4222-8333-444444444444';
  await w.pg.query(`INSERT INTO legacy_inquiries(id,contact_id,message,catalog_version) VALUES ($1,$2,'Water heater question','v1')`, [visitor, contact]);
  const plan = await plannedFollowup(w, { inquiry: visitor });
  const result = await plan.run();
  assert.deepEqual([result.sent, result.held], [1, 0]);
  assert.equal((await plan.step()).status, 'sent');
});

test('a follow-up about a quote is not sent when the check cannot be made, and is tried again on the next run', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-fu-dberror');
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  // The database fails on the acceptance lookup only (as a dropped connection would).
  let failing = true;
  const text = query => JSON.stringify(query?.queryChunks || '');
  const flaky = new Proxy(w.db, { get(target, key) {
    if (key !== 'execute') return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
    return async query => { if (failing && text(query).includes('legacy_quote_acceptances')) throw Object.assign(new Error('connection terminated'), { code: '57P01' }); return target.execute(query); };
  } });
  const plan = await plannedFollowup(w, { getDb: () => flaky });
  const first = await plan.run();
  assert.deepEqual([first.sent, first.failed, first.held], [0, 1, 0]);
  assert.equal(followupsTo(w).length, 0, 'nothing went to the customer on a failed check');
  assert.equal((await plan.step()).status, 'approved', 'back in line for the next run');
  failing = false;
  const second = await plan.run();
  assert.deepEqual([second.sent, second.held], [0, 1]);
  assert.match((await plan.step()).stop_reason, /^the customer accepted quote Q-001/);
});

test('the owner can reopen a held follow-up and send it anyway; an answer after his new approval holds it again', async t => {
  // Reopened from Activity in the workspace, then approved on the follow-up page: it goes.
  let w = await world(t);
  let quote = await w.sendQuote('q-fu-reopen');
  let plan = await plannedFollowup(w);
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  assert.equal((await plan.run()).held, 1);
  const marks = createOwnerMarksHandler({ getDb: () => w.db, requireOwner: async () => ({ subject: 'owner' }) });
  const reopened = await (await marks(new Request('https://legacyai.space/api/owner/marks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'followup', id: (await plan.step()).id, action: 'reopen' }) }))).json();
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  assert.match(reopened.text, /It is a draft again/);
  assert.equal((await plan.step()).status, 'draft');
  assert.match(await plan.press('approve'), /Step approved/);
  const sentAnyway = await plan.run();
  assert.deepEqual([sentAnyway.sent, sentAnyway.held], [1, 0], 'his newer yes wins over the acceptance he had seen');
  assert.equal(followupsTo(w).length, 1);
  assert.equal((await plan.step()).status, 'sent');

  // Reopened and approved on the follow-up page, then the customer writes back: held again.
  w = await world(t);
  quote = await w.sendQuote('q-fu-reopen-again');
  plan = await plannedFollowup(w);
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  assert.equal((await plan.run()).held, 1);
  assert.match(await plan.press('reopen'), /reopened as a draft/);
  assert.match(await plan.press('approve'), /Step approved/);
  await w.pg.query(`CREATE TABLE IF NOT EXISTS legacy_owner_email_receipts (mailbox text NOT NULL, uid bigint NOT NULL, message_hash text NOT NULL, sender text NOT NULL DEFAULT '', outcome text NOT NULL DEFAULT 'claimed', document uuid, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (mailbox, uid))`);
  await w.pg.query(`INSERT INTO legacy_owner_email_receipts(mailbox,uid,message_hash,sender,outcome,created_at) VALUES ('INBOX',9,'h','pat@example.test','customer-reply', now() + interval '1 minute')`);
  const again = await plan.run();
  assert.deepEqual([again.sent, again.held], [0, 1]);
  assert.match((await plan.step()).stop_reason, /^the customer wrote back on /);
  assert.equal(followupsTo(w).length, 0);
});

test('a follow-up planned on the customer\'s earlier inquiry is held once the quote sent after it is accepted', async t => {
  const w = await world(t);
  // The website inquiry and its follow-up plan come first; the quote answers it later.
  await ensureRecordSchema(w.db);
  const contact = '66666666-1111-4222-8333-444444444444', website = '77777777-2222-4222-8333-444444444444';
  await w.pg.query(`INSERT INTO legacy_contacts(id,name,email,company) VALUES ($1,'Pat Doe',$2,'')`, [contact, CUSTOMER]);
  await w.pg.query(`INSERT INTO legacy_inquiries(id,contact_id,message,catalog_version,created_at) VALUES ($1,$2,'Can you look at my sewer line?','v1', now() - interval '2 days')`, [website, contact]);
  const plan = await plannedFollowup(w, { inquiry: website });
  const quote = await w.sendQuote('q-fu-earlier');
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  const result = await plan.run();
  assert.deepEqual([result.sent, result.held], [0, 1]);
  assert.match((await plan.step()).stop_reason, /^the customer accepted quote Q-001/);
  assert.equal(followupsTo(w).length, 0);
});

test('a follow-up about a revised quote waits for that revision\'s own answer, and a reply about another document does not hold it', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-fu-revision', { items: [{ description: 'Panel upgrade', qty: '1', unit_price: '1000' }] });
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace' })).ok, true);
  const next = await w.work.changeOrder(quote);
  assert.equal(await w.documents.deliverDraft(next.id, 1), null);
  // The plan is for the revision, which the customer has not answered yet.
  const plan = await plannedFollowup(w, { inquiry: (await w.pg.query(`SELECT id FROM legacy_inquiries WHERE id=$1`, [quoteInquiryIdFor(next.id)])).rows[0].id });
  // The customer writes back about some other document (another job's invoice).
  await w.pg.query(`CREATE TABLE IF NOT EXISTS legacy_owner_email_receipts (mailbox text NOT NULL, uid bigint NOT NULL, message_hash text NOT NULL, sender text NOT NULL DEFAULT '', outcome text NOT NULL DEFAULT 'claimed', document uuid, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (mailbox, uid))`);
  await w.pg.query(`INSERT INTO legacy_owner_email_receipts(mailbox,uid,message_hash,sender,outcome,document,created_at) VALUES ('INBOX',11,'h','pat@example.test','customer-reply','12121212-3434-4565-8787-909090909090', now() + interval '1 minute')`);
  const open = await plan.run();
  assert.deepEqual([open.sent, open.held], [1, 0], 'the first quote\'s acceptance and an unrelated reply do not count for the revision');
  assert.equal(followupsTo(w).length, 1);
});

test('a follow-up about a quote whose acceptance the owner undid is sent again as an open quote', async t => {
  const w = await world(t);
  const quote = await w.sendQuote('q-fu-undone');
  const plan = await plannedFollowup(w);
  assert.equal((await w.work.accept(quote, { by: 'owner', via: 'workspace', selection: { choice: 'Option A' } })).ok, true);
  assert.equal((await w.work.reopen(quote)).ok, true);
  const result = await plan.run();
  assert.deepEqual([result.sent, result.held], [1, 0]);
  assert.equal(followupsTo(w).length, 1);
});
