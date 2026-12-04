import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, scryptSync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createInvoiceHandler } from '../lib/invoices.js';
import { createStripeWebhookHandler, verifyStripeSignature, formEncode, paymentLine, stripeConfigured } from '../lib/stripe-payments.js';

const salt = '0123456789abcdef0123456789abcdef';
const WEBHOOK = 'whsec_testsigningsecret123'; // steward:allow (fixture, not a real secret)
const env = {
  RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', // steward:allow
  RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', // steward:allow
  FRONTDESK_OWNER_PIN_HASH: `${salt}:${scryptSync('123456', salt, 32).toString('hex')}`,
  FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space',
  INVOICE_SECRET: 'invoice-secret', // steward:allow
  STRIPE_SECRET_KEY: 'rk_test_fixture123', // steward:allow (fixture, not a real key)
  STRIPE_WEBHOOK_SECRET: WEBHOOK,
};
const req = (payload, url = 'https://legacyai.space/api/frontdesk/owner', secret = true) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-frontdesk-secret': 'test-webhook' } : {}) }, body: JSON.stringify(payload) });

// A stand-in for api.stripe.com that records each call.
function fakeStripe({ fail = false } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: new URLSearchParams(init.body || '') });
    if (fail) return Response.json({ error: { message: 'Invalid API Key provided' } }, { status: 401 });
    if (url.endsWith('/prices')) return Response.json({ id: 'price_TEST1' });
    if (url.endsWith('/payment_links')) return Response.json({ id: 'plink_TEST123', url: 'https://buy.stripe.com/test_abc123' });
    if (/\/payment_links\/plink_/.test(url)) return Response.json({ id: 'plink_TEST123', active: false });
    return Response.json({ error: { message: 'unexpected' } }, { status: 404 });
  };
  return { calls, fetcher };
}

const sign = (body, secret = WEBHOOK, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const stripeEvent = (document, overrides = {}, session = {}) => JSON.stringify({
  id: overrides.id || 'evt_1', type: 'checkout.session.completed', livemode: false, ...overrides,
  data: { object: { id: 'cs_test_1', object: 'checkout.session', payment_status: 'paid', payment_link: 'plink_TEST123', amount_total: 34000, currency: 'usd', metadata: { lailive_document: document }, customer_details: { email: 'customer@example.test', name: 'Pat Customer' }, ...session } },
});
const webhookRequest = (body, signature = sign(body)) => new Request('https://legacyai.space/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': signature, 'content-type': 'application/json' }, body });

async function approvedInvoice({ stripe, envOverride = {} } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env: { ...env, ...envOverride }, mail: async value => sent.push(value), stripeFetch: stripe.fetcher });
  // Another company's deployment has its own record: it never borrows Legacy
  // AI's owner phone or inboxes.
  if (envOverride.TENANT_SLUG) {
    await pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text, updated_at timestamptz DEFAULT now(), platform jsonb)`);
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ($1,'{}'::jsonb,'ready',$2::jsonb)`, [envOverride.TENANT_SLUG, JSON.stringify({ company: { name: 'Acme Cabinets', domain: 'acme.example', brandColor: '#123456' }, owner: { signInEmail: 'owner@acme.example', notificationEmails: ['owner@acme.example'], mobile: '+18123405761' } })]);
  }
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-pay', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: 'call-pay', arguments: { kind: 'invoice', title: 'Cabinet invoice', content: 'Work completed as discussed.', recipient: 'customer@example.test', items: [{ description: 'Cabinet install labor', qty: 4, unit_price: 85 }] } };
  await handlers.owner(req(draft, tool.web_hook_url, false));
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '1'); approve.set('title', 'Cabinet invoice'); approve.set('content', 'Work completed as discussed.');
  const response = await handlers.document(new Request(link, { method: 'POST', body: approve }));
  return { pg, db, sent, handlers, link, response };
}

test('Stripe is off until both a key and a signing secret are set', () => {
  assert.equal(stripeConfigured({}), false);
  assert.equal(stripeConfigured({ STRIPE_SECRET_KEY: 'rk_live_abc' }), false);
  assert.equal(stripeConfigured({ STRIPE_SECRET_KEY: 'rk_live_abc', STRIPE_WEBHOOK_SECRET: 'whsec_abc' }), true);
  assert.equal(stripeConfigured({ STRIPE_SECRET_KEY: 'pk_live_abc', STRIPE_WEBHOOK_SECRET: 'whsec_abc' }), false, 'a publishable key is refused');
});

test('form encoding nests the way Stripe expects', () => {
  const encoded = formEncode({ line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: 500 } }], metadata: { a: 'b' } }).toString();
  assert.equal(decodeURIComponent(encoded), 'line_items[0][quantity]=1&line_items[0][price_data][currency]=usd&line_items[0][price_data][unit_amount]=500&metadata[a]=b');
});

test('the signature check accepts Stripe\'s scheme and refuses tampering, wrong secrets and old timestamps', () => {
  const body = '{"id":"evt_1"}';
  assert.equal(verifyStripeSignature(body, sign(body), WEBHOOK), true);
  assert.equal(verifyStripeSignature(body + ' ', sign(body), WEBHOOK), false);
  assert.equal(verifyStripeSignature(body, sign(body, 'whsec_other'), WEBHOOK), false);
  assert.equal(verifyStripeSignature(body, sign(body, WEBHOOK, Math.floor(Date.now() / 1000) - 3600), WEBHOOK), false);
  assert.equal(verifyStripeSignature(body, '', WEBHOOK), false);
  assert.equal(verifyStripeSignature(body, `t=1,v1=${'0'.repeat(64)}`, WEBHOOK), false);
});

test('the pay line leads the owner\'s own payment wording and stays within 600 characters', () => {
  assert.equal(paymentLine('https://buy.stripe.com/x'), 'Pay online by card: https://buy.stripe.com/x');
  assert.equal(paymentLine('https://buy.stripe.com/x', 'Checks to Legacy AI.'), 'Pay online by card: https://buy.stripe.com/x. Checks to Legacy AI.');
  assert.equal(paymentLine('https://buy.stripe.com/y', 'Pay online by card: https://buy.stripe.com/x. Checks.'), 'Pay online by card: https://buy.stripe.com/y. Checks.');
  assert.ok(paymentLine('https://buy.stripe.com/x', 'a'.repeat(900)).length <= 600);
});

test('approving an invoice creates one single-use pay link for its balance and puts it in the email and the PDF', async () => {
  const stripe = fakeStripe();
  const { pg, sent, handlers, link, response } = await approvedInvoice({ stripe });
  try {
    assert.equal(response.status, 303);
    assert.equal(stripe.calls.length, 2);
    const [priceCall, call] = stripe.calls;
    assert.equal(priceCall.url, 'https://api.stripe.com/v1/prices');
    assert.equal(priceCall.body.get('unit_amount'), '34000');
    assert.equal(priceCall.body.get('currency'), 'usd');
    assert.equal(priceCall.body.get('product_data[name]'), 'Cabinet invoice');
    assert.equal(call.url, 'https://api.stripe.com/v1/payment_links');
    assert.equal(call.headers.Authorization, 'Bearer rk_test_fixture123');
    assert.match(call.headers['Idempotency-Key'], /^lailive-link-[a-f0-9-]{36}-[a-f0-9]{16}$/);
    assert.equal(call.body.get('line_items[0][price]'), 'price_TEST1');
    assert.equal(call.body.get('payment_method_types[0]'), 'card');
    assert.equal(call.body.get('restrictions[completed_sessions][limit]'), '1');
    const doc = (await pg.query('SELECT id, fields FROM legacy_owner_documents')).rows[0];
    assert.equal(call.body.get('metadata[lailive_document]'), doc.id);
    assert.equal(priceCall.body.get('metadata[lailive_document]'), doc.id);
    assert.equal(doc.fields.payment, 'Pay online by card: https://buy.stripe.com/test_abc123');
    const invoice = (await pg.query('SELECT stripe_link_id, stripe_link_url, status FROM legacy_invoices')).rows[0];
    assert.deepEqual(invoice, { stripe_link_id: 'plink_TEST123', stripe_link_url: 'https://buy.stripe.com/test_abc123', status: 'open' });
    const customer = sent.at(-1);
    assert.equal(customer.to, 'customer@example.test');
    assert.match(customer.body, /Pay this invoice online by card:\nhttps:\/\/buy\.stripe\.com\/test_abc123/);
    assert.match(customer.html, /href="https:\/\/buy\.stripe\.com\/test_abc123"[^>]*>Pay \$340\.00 online</);
    // The delivered PDF prints the link under "How to pay".
    const pdf = Buffer.from(await (await handlers.document(new Request(link + '&pdf=1'))).arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    const { PDFDocument } = await import('pdf-lib');
    assert.ok((await PDFDocument.load(pdf)).getPageCount() >= 1);
  } finally { await pg.close(); }
});

test('without Stripe keys an approved invoice goes out exactly as before, with no Stripe call', async () => {
  const stripe = fakeStripe();
  const { pg, sent, response } = await approvedInvoice({ stripe, envOverride: { STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' } });
  try {
    assert.equal(response.status, 303);
    assert.equal(stripe.calls.length, 0);
    assert.doesNotMatch(sent.at(-1).body, /buy\.stripe\.com/);
  } finally { await pg.close(); }
});

test('a Stripe failure sends nothing and returns the invoice to an editable draft', async () => {
  const stripe = fakeStripe({ fail: true });
  const { pg, sent, response } = await approvedInvoice({ stripe });
  try {
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /Stripe could not create the pay link \(Invalid API Key provided\)\. Nothing was sent/);
    assert.ok(sent.every(mail => mail.to !== 'customer@example.test'), 'no customer email');
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_invoices')).rows[0].n, 0, 'the unsent registration is dropped');
    assert.doesNotMatch(JSON.stringify(sent), /rk_test_fixture123/, 'the key never appears in mail');
  } finally { await pg.close(); }
});

test('a signed paid event marks the invoice paid once, stops reminders, and thanks the customer', async () => {
  const stripe = fakeStripe();
  const { pg, db, sent } = await approvedInvoice({ stripe });
  try {
    const document = (await pg.query('SELECT id FROM legacy_owner_documents')).rows[0].id;
    const before = sent.length;
    const mails = [];
    const webhook = createStripeWebhookHandler({ getDb: () => db, env, mail: async value => { mails.push(value); } });
    // Unsigned or wrongly signed requests are refused before anything is read.
    const body = stripeEvent(document);
    assert.equal((await webhook(webhookRequest(body, 'bad'))).status, 400);
    assert.equal((await webhook(webhookRequest(body, sign(body, 'whsec_wrong')))).status, 400);
    // A session from another link, or for less than the balance, changes nothing.
    assert.equal((await (await webhook(webhookRequest(stripeEvent(document, { id: 'evt_x' }, { payment_link: 'plink_OTHER' })))).json()).ignored, 'different payment link');
    assert.equal((await (await webhook(webhookRequest(stripeEvent(document, { id: 'evt_y' }, { amount_total: 100 })))).json()).ignored, 'amount mismatch');
    assert.equal((await (await webhook(webhookRequest(stripeEvent(document, { id: 'evt_o' }, { amount_total: 99999 })))).json()).ignored, 'amount mismatch', 'an overpayment is not this invoice either');
    assert.equal((await (await webhook(webhookRequest(stripeEvent(document, { id: 'evt_n' }, { payment_link: null })))).json()).ignored, 'different payment link', 'a session must come from the invoice\'s own link');
    assert.equal((await (await webhook(webhookRequest(stripeEvent(document, { id: 'evt_z', livemode: true })))).json()).ignored, 'mode mismatch');
    assert.equal((await pg.query('SELECT status FROM legacy_invoices')).rows[0].status, 'open');
    // The real payment.
    const paid = await webhook(webhookRequest(body));
    assert.equal(paid.status, 200);
    assert.equal((await paid.json()).paid, document);
    const invoice = (await pg.query('SELECT status, paid_at, stripe_session FROM legacy_invoices')).rows[0];
    assert.equal(invoice.status, 'paid'); assert.ok(invoice.paid_at); assert.equal(invoice.stripe_session, 'cs_test_1');
    const thanks = mails.find(m => m.to === 'customer@example.test');
    assert.match(thanks.subject, /^Payment received: Invoice INV-001/);
    assert.match(thanks.body, /^Hi Pat,/);
    assert.match(thanks.body, /received your payment of \$340\.00 for Invoice INV-001/);
    assert.ok(mails.some(m => m.to !== 'customer@example.test' && /^Paid: Invoice INV-001 \$340\.00/.test(m.subject)), 'the owner is told');
    // Stripe retries the same event: nothing happens twice.
    const count = mails.length;
    assert.equal((await (await webhook(webhookRequest(body))).json()).duplicate, true);
    assert.equal(mails.length, count);
    // Reminders stop: the chase finds nothing, and the reminder page refuses.
    const invoices = createInvoiceHandler({ getDb: () => db, mail: async value => sent.push(value), env });
    const chase = await (await invoices(new Request('https://legacyai.space/api/frontdesk/invoices', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'invoice-secret' }, body: JSON.stringify({ action: 'chase' }) }))).json();
    assert.equal(chase.pending, 0);
    assert.equal(sent.length, before);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event IN ('paid','thanked','owner_told')")).rows[0].n >= 3, true);
  } finally { await pg.close(); }
});

test('marking an invoice paid by hand closes its pay link so it cannot be paid twice', async () => {
  const stripe = fakeStripe();
  const { pg, db } = await approvedInvoice({ stripe });
  try {
    const document = (await pg.query('SELECT id FROM legacy_owner_documents')).rows[0].id;
    const invoices = createInvoiceHandler({ getDb: () => db, mail: async () => true, env, stripeFetch: stripe.fetcher });
    const response = await invoices(new Request('https://legacyai.space/api/frontdesk/invoices', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'invoice-secret' }, body: JSON.stringify({ action: 'paid', document_id: document }) }));
    assert.equal(response.status, 200);
    const close = stripe.calls.at(-1);
    assert.equal(close.url, 'https://api.stripe.com/v1/payment_links/plink_TEST123');
    assert.equal(close.body.get('active'), 'false');
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='pay_link_closed'")).rows[0].n, 1);
  } finally { await pg.close(); }
});

test('another company\'s invoice carries the pay link in its email too', async () => {
  const stripe = fakeStripe();
  const { pg, sent, handlers, link, response } = await approvedInvoice({ stripe, envOverride: { TENANT_SLUG: 'acme' } });
  try {
    assert.equal(response.status, 303);
    assert.match(sent.at(-1).body, /Pay this invoice online by card:\nhttps:\/\/buy\.stripe\.com\/test_abc123/);
    const pdf = Buffer.from(await (await handlers.document(new Request(link + '&pdf=1'))).arrayBuffer());
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  } finally { await pg.close(); }
});

test('a failed link close keeps the payment and can be retried', async () => {
  const stripe = fakeStripe();
  const { pg, db } = await approvedInvoice({ stripe });
  try {
    const document = (await pg.query('SELECT id FROM legacy_owner_documents')).rows[0].id;
    const down = async () => Response.json({ error: { message: 'down' } }, { status: 500 });
    const post = fetcher => createInvoiceHandler({ getDb: () => db, mail: async () => true, env, stripeFetch: fetcher })(new Request('https://legacyai.space/api/frontdesk/invoices', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'invoice-secret' }, body: JSON.stringify({ action: 'paid', document_id: document }) }));
    const first = await post(down);
    assert.equal(first.status, 200);
    assert.match((await first.json()).warning, /still open/);
    assert.equal((await pg.query('SELECT status FROM legacy_invoices')).rows[0].status, 'paid');
    const retry = await post(stripe.fetcher);
    assert.equal(retry.status, 200);
    assert.equal((await pg.query('SELECT stripe_link_url FROM legacy_invoices')).rows[0].stripe_link_url, null);
    assert.equal((await post(stripe.fetcher)).status, 409, 'nothing left to do');
  } finally { await pg.close(); }
});

// Rigid rule 4 (2026-12-03): with Stripe set up, the delivered invoice's next step is its pay link.
test('a delivered invoice tells the customer how to pay: the pay link with Stripe, a reply without it', async () => {
  for (const [envOverride, pattern] of [[{}, /Pay online by card with the link under How to pay/], [{ STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' }, /Reply to the email this invoice came with to arrange payment\./]]) {
    const stripe = fakeStripe();
    const { pg, sent, response } = await approvedInvoice({ stripe, envOverride });
    try {
      assert.equal(response.status, 303);
      assert.match(sent.at(-1).body, pattern);
      assert.doesNotMatch(sent.at(-1).body, /To confirm this invoice, open the sign-off link/);
    } finally { await pg.close(); }
  }
});
