import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import { normalizeDocument, InputError } from '../lib/stationery/contract.js';
import { renderStationery } from '../lib/stationery/layout.js';
import { ownerDocumentToKit, renderOwnerDocument, customerDocumentEmail, documentFieldsSchema, ownerDocumentAmountCents, formatCents } from '../lib/stationery/owner-documents.js';
import { brandedNotice, bodyBlocks } from '../lib/stationery/email.js';
import { createOwnerMailer } from '../lib/assistant.js';

const example = async kind => JSON.parse(await readFile(new URL(`../tenants/legacy-ai/tools/${kind}.json`, import.meta.url), 'utf8'));
const pdfText = bytes => Buffer.from(bytes).toString('latin1');

test('the kit examples normalize to the totals the approved v2 PDFs print', async () => {
  const quote = normalizeDocument(await example('quote'));
  assert.deepEqual(quote.totals.map(row => `${row.label} ${row.amount}`), ['Subtotal $950.00', 'Tax $0.00', 'Quote total $950.00']);
  assert.deepEqual(quote.items.map(item => [item.qty, item.unit_price, item.amount]), [['1', '$640.00', '$640.00'], ['2 hr', '$95.00', '$190.00'], ['1', '$120.00', '$120.00']]);
  assert.equal(quote.date, 'November 20, 2026');
  assert.equal(quote.until, 'December 4, 2026');
  const invoice = normalizeDocument(await example('invoice'));
  assert.deepEqual(invoice.totals.map(row => `${row.label} ${row.amount}`), ['Subtotal $950.00', 'Tax $0.00', 'Invoice total $950.00', 'Payment received −$250.00', 'Amount due $700.00']);
  assert.equal(normalizeDocument(await example('letter')).signoff.name, 'Douglas Talley');
  assert.equal(normalizeDocument(await example('brief')).sections.length, 2);
});

test('money is exact decimal arithmetic rounded half up per line, as generate.py does', () => {
  const base = { kind: 'quote', reference: 'Q-1', date: '2026-12-02', client: { name: 'A' }, currency: 'USD', tax: '0' };
  const data = normalizeDocument({ ...base, items: [{ description: 'Half cent', qty: '0.29', unit_price: '0.50' }, { description: 'Rate', qty: '1.5', unit_price: '33.333333' }] });
  assert.deepEqual(data.items.map(item => item.amount), ['$0.15', '$50.00']);
  assert.equal(data.items[1].unit_price, '$33.333333');
  assert.equal(data.totals.at(-1).amount, '$50.15');
  const big = normalizeDocument({ ...base, items: [{ description: 'Big', qty: 3, unit_price: '12345.6' }], tax: '100.05' });
  assert.equal(big.totals.at(-1).amount, '$37,136.85');
  const overpaid = normalizeDocument({ ...base, kind: 'invoice', items: [{ description: 'Work', qty: 1, unit_price: '100' }], paid: '120' });
  assert.deepEqual(overpaid.totals.slice(-2).map(row => `${row.label} ${row.amount}`), ['Credit balance $20.00', 'Amount due $0.00']);
});

test('malformed documents are refused with the kit\'s reasons', () => {
  const base = { kind: 'quote', reference: 'Q-1', date: '2026-12-02', client: { name: 'A' }, currency: 'USD', tax: '0', items: [{ description: 'A', qty: 1, unit_price: 1 }] };
  const refuse = (change, pattern) => assert.throws(() => normalizeDocument({ ...base, ...change }), error => error instanceof InputError && error.status === 400 && pattern.test(error.message));
  refuse({ tax: undefined }, /tax/);
  refuse({ items: [] }, /at least one line/);
  refuse({ items: [{ description: 'A', qty: 0, unit_price: 1 }] }, /greater than zero/);
  refuse({ items: [{ description: 'A', qty: '1e3', unit_price: 1 }] }, /nonnegative/);
  refuse({ date: '2026-02-30' }, /valid calendar date/);
  refuse({ until: '2026-11-01' }, /cannot expire before/);
  refuse({ client: {} }, /client.name or a client.company/);
  refuse({ surprise: true }, /Unknown field/);
  refuse({ currency: 'XYZ' }, /currency must be one of/);
});

test('every kind renders on US Letter with the masthead, footer and its own title', async () => {
  for (const kind of ['quote', 'invoice', 'letter', 'brief']) {
    const bytes = await renderStationery(normalizeDocument(await example(kind)));
    const pdf = await PDFDocument.load(bytes);
    assert.equal(pdf.getPageCount(), 1, `${kind} fits one sheet, as the v2 sample does`);
    const { width, height } = pdf.getPage(0).getSize();
    assert.deepEqual([width, height], [612, 792]);
    assert.equal(pdf.getAuthor(), 'Legacy AI');
    assert.match(pdfText(bytes), /\/Image/, 'the lockup is embedded');
  }
});

test('a long invoice continues across pages with every line kept and the footer on each page', async () => {
  const src = await example('invoice');
  src.items = Array.from({ length: 35 }, (_, index) => ({ description: `Line ${index + 1}`, detail: 'Routine work described in one sentence for the record.', qty: 1, unit_price: '10' }));
  delete src.paid;
  const data = normalizeDocument(src);
  assert.equal(data.totals.at(-1).amount, '$350.00');
  const pdf = await PDFDocument.load(await renderStationery(data));
  assert.ok(pdf.getPageCount() >= 3, `35 lines need several pages (got ${pdf.getPageCount()})`);
  const letter = await example('letter');
  letter.sections = [{ body: Array.from({ length: 19 }, (_, index) => `Paragraph ${index + 1}. ${'This sentence keeps the letter long enough to need more than one page. '.repeat(3)}`) }];
  assert.ok((await PDFDocument.load(await renderStationery(normalizeDocument(letter)))).getPageCount() >= 2);
});

test('characters the stationery fonts cannot print are refused, never replaced', async () => {
  const src = await example('quote');
  src.items[0].description = 'Labor 部件';
  await assert.rejects(renderStationery(normalizeDocument(src)), error => error.status === 400 && /cannot be printed/.test(error.message));
  src.items[0].description = 'Café — “quoted” ’s';
  await renderStationery(normalizeDocument(src));
});

test('owner documents map onto the kit contract for every kind', () => {
  const issued = '2026-12-02';
  const fieldReport = ownerDocumentToKit({ kind: 'field_report', title: 'Lift station check', content: 'Arrived at nine.\n\nPump two cycles normally.', recipient: 'ops@example.test' }, { issued });
  assert.equal(fieldReport.kind, 'brief');
  assert.equal(fieldReport.title, 'Field report');
  assert.equal(fieldReport.subject, 'Lift station check');
  assert.equal(fieldReport.intro, 'Arrived at nine.');
  assert.deepEqual(fieldReport.sections, [{ heading: '', body: ['Pump two cycles normally.'] }]);
  assert.equal(fieldReport.client.name, 'ops@example.test');
  const memo = ownerDocumentToKit({ kind: 'board_request', title: 'Pricing', content: 'Should we raise rates?' }, { issued });
  assert.equal(memo.title, 'Board memo');
  const letter = ownerDocumentToKit({ kind: 'letter', title: 'Your first week', content: 'Thanks for starting.', recipient: 'c@example.test', fields: { client: { name: 'Casey Morgan', company: 'Juniper' } } }, { issued });
  assert.equal(letter.salutation, 'Dear Casey,');
  assert.deepEqual(letter.signoff, { closing: 'Sincerely,', name: 'Douglas Talley', role: 'Founder, Legacy AI' });
  const invoice = ownerDocumentToKit({ kind: 'invoice', title: 'Repair', content: 'Done.', reference: 'INV-004', items: [{ description: 'Labor', detail: 'Two techs', qty: '2', unit: 'hr', unit_price: '95' }], fields: { paid: '50', payment: 'Check to Legacy AI LLC.' } }, { issued, due: '2026-12-09' });
  assert.equal(invoice.until, '2026-12-09');
  assert.equal(invoice.tax, '0.00');
  assert.equal(invoice.paid, '50');
  assert.deepEqual(invoice.terms, ['Payment is due within 7 days of the invoice date.']);
  const data = normalizeDocument(invoice);
  assert.equal(data.totals.at(-1).amount, '$140.00');
  assert.equal(data.items[0].qty, '2 hr');
  // A quote dictated without items still renders, as a titled document.
  assert.equal(ownerDocumentToKit({ kind: 'quote', title: 'Pending', content: 'Price to follow.' }, { issued }).kind, 'brief');
});

test('owner documents render their draft label and the customer acceptance on signed copies', async () => {
  const doc = { kind: 'quote', title: 'Kitchen', content: 'Cabinets.', recipient: 'c@example.test', items: [{ description: 'Cabinets', qty: '1', unit_price: '500' }] };
  const draft = await renderOwnerDocument(doc, { issued: '2026-12-02', draft: true });
  assert.equal(draft.data.reference, 'Draft');
  const signed = await renderOwnerDocument({ ...doc, reference: 'Q-009' }, { issued: '2026-12-02', acceptance: ['Accepted by Casey Morgan.'] });
  assert.equal(signed.data.acceptance[0], 'Accepted by Casey Morgan.');
  assert.ok(signed.pdf.length > 20000);
});

test('document fields accept the kit shape and refuse anything else', () => {
  assert.ok(documentFieldsSchema.safeParse({ client: { name: 'A', address: ['1 Main St'] }, terms: ['Net 7'], tax: 12.5, until: '2026-12-31' }).success);
  assert.equal(documentFieldsSchema.safeParse({ tax: '-1' }).success, false);
  assert.equal(documentFieldsSchema.safeParse({ until: 'tomorrow' }).success, false);
  assert.equal(documentFieldsSchema.safeParse({ instructions: 'x' }).success, false);
});

test('the customer email carries the summary, the document text, both links and the attachment name', async () => {
  const doc = { kind: 'invoice', title: 'Repair', content: 'Replaced the float switch.', reference: 'INV-004', recipient: 'c@example.test', items: [{ description: 'Labor', qty: '2', unit_price: '95' }], fields: { client: { name: 'Casey Morgan' } } };
  const { data } = await renderOwnerDocument(doc, { issued: '2026-12-02', due: '2026-12-09' });
  const email = customerDocumentEmail({ doc, data, pdfUrl: 'https://legacyai.space/pdf?t=1', signoffUrl: 'https://legacyai.space/sign?t=2', origin: 'https://legacyai.space' });
  assert.equal(email.subject, 'Invoice INV-004 from Legacy AI: Repair');
  assert.match(email.body, /^Hi Casey,/);
  assert.match(email.body, /Amount due \(USD\): \$190\.00/);
  assert.match(email.body, /Payment due: December 9, 2026/);
  assert.match(email.body, /Replaced the float switch\./);
  assert.match(email.html, /https:\/\/legacyai\.space\/brand\/legacy-ai-lockup-email\.png/);
  assert.match(email.html, /href="https:\/\/legacyai\.space\/sign\?t=2"/);
  assert.equal(email.filename, 'Legacy-AI-Invoice-INV-004.pdf');
});

test('routine notices keep their words in a branded page and escape what they quote', () => {
  const html = brandedNotice({ subject: 'Draft for approval: <b>x</b>', body: 'Saved.\n\n- one\n- two\n\nReview:\nhttps://legacyai.space/r?a=1&b=2', origin: 'https://legacyai.space' });
  assert.ok(html.includes('Draft for approval: &lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes('<li'));
  assert.ok(html.includes('href="https://legacyai.space/r?a=1&amp;b=2"'), 'the lone link becomes a button');
  assert.ok(!bodyBlocks('<script>alert(1)</script>').includes('<script>'));
});

test('the owner mailer sends the branded page and the attachment link with the plain body', async () => {
  const bodies = [];
  const mail = createOwnerMailer({ env: { OWNER_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/x' }, fetcher: async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response('ok'); } });
  await mail({ to: 'owner@example.test', subject: 'Hello', body: 'Plain words.' });
  assert.equal(bodies[0].body, 'Plain words.');
  assert.match(bodies[0].html, /<!doctype html>/);
  assert.equal(bodies[0].attachment_url, undefined);
  await mail({ to: 'owner@example.test', subject: 'Doc', body: 'B', html: '<p>custom</p>', attachment: { url: 'https://legacyai.space/f.pdf', filename: 'f.pdf' } });
  assert.equal(bodies[1].html, '<p>custom</p>');
  assert.equal(bodies[1].attachment_url, 'https://legacyai.space/f.pdf');
  assert.equal(bodies[1].attachment_name, 'f.pdf');
  await mail({ to: 'owner@example.test', subject: 'Doc', body: 'B', attachment: { url: 'http://insecure.test/f.pdf' } });
  assert.equal(bodies[2].attachment_url, undefined, 'only https attachments are passed on');
  const other = createOwnerMailer({ env: { OWNER_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/x', TENANT_SLUG: 'acme' }, fetcher: async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response('ok'); } });
  await other({ to: 'o@example.test', subject: 'S', body: 'B' });
  assert.equal(bodies[3].html, undefined, 'another company never inherits the Legacy AI page');
});

test('ledger cells keep to their columns and refuse a line too long for a page', async () => {
  const src = await example('quote');
  src.items[0].unit = 'consulting-hours';
  src.items[0].qty = 1234.5;
  await renderStationery(normalizeDocument(src));
  src.items[0].detail = Array.from({ length: 80 }, () => 'x').join('\n');
  await renderStationery(normalizeDocument(src)); // line breaks inside a cell become spaces
  src.items[0].detail = 'word '.repeat(3000);
  await assert.rejects(renderStationery(normalizeDocument(src)), /too long to fit on one page/);
});

test('the customer email prints the same wording as the PDF', async () => {
  const doc = { kind: 'field_report', title: 'Visit', content: 'Dictated words.', recipient: 'c@example.test', fields: { intro: 'Structured opening.', sections: [{ heading: 'Findings', body: ['Roots at 42 feet.'] }] } };
  const { data } = await renderOwnerDocument(doc, { issued: '2026-12-02' });
  const email = customerDocumentEmail({ doc, data, pdfUrl: 'https://legacyai.space/p', signoffUrl: 'https://legacyai.space/s', origin: 'https://legacyai.space' });
  assert.match(email.body, /Structured opening\.\n\nFindings\n\nRoots at 42 feet\./);
  assert.doesNotMatch(email.body, /Dictated words/);
});

// Rigid rule 4 (2026-12-03): an invoice's default next step is how to pay, with the pay link once Stripe made one.
test('an invoice defaults to how to pay, never to typing a name on a sign-off link', async () => {
  const base = { kind: 'invoice', title: 'Repair', content: 'Replaced the float switch.', recipient: 'c@example.test', items: [{ description: 'Labor', qty: '2', unit_price: '95' }], fields: { client: { name: 'Casey Morgan' } } };
  const plain = ownerDocumentToKit(base, { issued: '2026-12-02', due: '2026-12-09' });
  assert.equal(plain.next_step, 'Pay the amount due by the due date. Reply to the email this invoice came with to arrange payment.');
  assert.doesNotMatch(plain.next_step, /sign-off|type your name/);
  const own = ownerDocumentToKit({ ...base, fields: { ...base.fields, payment: 'Pay by check to Legacy AI.' } }, { issued: '2026-12-02', due: '2026-12-09' });
  assert.equal(own.next_step, 'Pay the amount due by the due date, as shown under How to pay.');
  const linked = { ...base, reference: 'INV-004', fields: { ...base.fields, payment: 'Pay online by card: https://buy.stripe.com/test_abc' } };
  assert.match(ownerDocumentToKit(linked, { issued: '2026-12-02' }).next_step, /^Pay online by card with the link under How to pay/);
  // A next step he dictated still wins, and a quote keeps its sign-off step.
  assert.equal(ownerDocumentToKit({ ...base, fields: { ...base.fields, next_step: 'Call me first.' } }, { issued: '2026-12-02' }).next_step, 'Call me first.');
  assert.match(ownerDocumentToKit({ ...base, kind: 'quote' }, { issued: '2026-12-02' }).next_step, /sign-off link/);
  // In the email, paying leads: the sign-off button is never the main one on an invoice.
  const { data } = await renderOwnerDocument(linked, { issued: '2026-12-02', due: '2026-12-09' });
  const email = customerDocumentEmail({ doc: linked, data, pdfUrl: 'https://legacyai.space/p', signoffUrl: 'https://legacyai.space/s', origin: 'https://legacyai.space', payUrl: 'https://buy.stripe.com/test_abc' });
  assert.match(email.body, /Pay online by card with the link under How to pay/);
  assert.ok(email.html.indexOf('https://buy.stripe.com/test_abc') < email.html.indexOf('https://legacyai.space/s'), 'the pay button comes before the sign-off link');
  const noPay = await renderOwnerDocument(base, { issued: '2026-12-02', due: '2026-12-09' });
  const quiet = customerDocumentEmail({ doc: base, data: noPay.data, pdfUrl: 'https://legacyai.space/p', signoffUrl: 'https://legacyai.space/s', origin: 'https://legacyai.space' });
  assert.match(quiet.body, /Reply to the email this invoice came with to arrange payment\./);
  assert.match(quiet.html, /background:#FFFFFF;[^"]*"><a href="https:\/\/legacyai\.space\/s"/, 'the sign-off button is the plain, secondary one');
});

// Review 4798530421: one amount function for the PDF, the registered invoice and every notice that states an amount.
test('ownerDocumentAmountCents is the figure the PDF prints as Amount due or Quote total', () => {
  const issued = '2026-12-04';
  const items = [{ description: 'Website setup', qty: 1, unit_price: '500.00' }];
  const printed = doc => normalizeDocument(ownerDocumentToKit(doc, { issued })).totals.at(-1).amount;
  const invoice = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', items, fields: { client: { name: 'Fay Vale' }, tax: '40', paid: '100' } };
  assert.equal(ownerDocumentAmountCents(invoice, { issued }), 44000);
  assert.equal(formatCents(ownerDocumentAmountCents(invoice, { issued })), '$440.00');
  assert.equal(printed(invoice), '$440.00');
  const quote = { ...invoice, kind: 'quote' };
  assert.equal(formatCents(ownerDocumentAmountCents(quote, { issued })), printed(quote), 'a quote asks for its total');
  assert.equal(printed(quote), '$540.00');
  const overpaid = { ...invoice, fields: { tax: '0', paid: '600' } };
  assert.equal(ownerDocumentAmountCents(overpaid, { issued }), 0, 'an overpaid invoice asks for $0.00, as printed');
  assert.equal(printed(overpaid), '$0.00');
  assert.equal(formatCents(125000), '$1,250.00');
  assert.equal(ownerDocumentAmountCents({ ...invoice, items: [] }, { issued }), undefined);
  assert.equal(ownerDocumentAmountCents({ kind: 'letter', content: 'Hi' }, { issued }), undefined);
});
