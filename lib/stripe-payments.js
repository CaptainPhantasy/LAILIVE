import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readBounded } from './owner-login.js';
import { sql } from 'drizzle-orm';
import { ensureInvoiceSchema } from './invoices.js';
import { loadCompanyRecord, ownerFacts } from './company-record.js';
import { loadStripeConfig, recordTestPayment } from './payment-settings.js';
import { createBooks } from './books.js';
import { loadBrand, ownDeployment, signerOf } from './brand.js';

// Stripe, called directly (no Zapier). An approved invoice gets one Stripe
// Payment Link for its exact balance; Stripe reports the payment back through a
// signed webhook, which marks the invoice paid (so reminders stop) and thanks
// the customer. Nothing is created in Stripe until the owner approves an
// invoice, and the whole feature is off until both keys are set.
//
// Environment:
// Keys come from the Payments panel (lib/payment-settings.js), where the owner
// or admin adds, tests and switches them on. A deployment may instead set
// STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in its environment.
const STRIPE_API = 'https://api.stripe.com/v1';
const STRIPE_VERSION = '2025-03-31.basil';
const money = cents => `$${(Number(cents) / 100).toFixed(2)}`;
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export const stripeConfigured = (env = process.env) =>
  /^(rk|sk)_(live|test)_[A-Za-z0-9]+$/.test(String(env.STRIPE_SECRET_KEY || '').trim())
  && /^whsec_[A-Za-z0-9+/=]+$/.test(String(env.STRIPE_WEBHOOK_SECRET || '').trim());

// Stripe's form encoding: nested objects and arrays as bracketed keys.
export function formEncode(value, prefix = '', out = new URLSearchParams()) {
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) value.forEach((item, index) => formEncode(item, `${prefix}[${index}]`, out));
  else if (typeof value === 'object') for (const [key, item] of Object.entries(value)) formEncode(item, prefix ? `${prefix}[${key}]` : key, out);
  else out.append(prefix, String(value));
  return out;
}

async function stripeCall(secretKey, fetcher, method, path, params, idempotencyKey) {
  const key = String(secretKey || '').trim();
  const response = await fetcher(`${STRIPE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'Stripe-Version': STRIPE_VERSION,
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(params ? { body: formEncode(params).toString() } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({}));
  // Stripe's own message names the problem; the key never appears in it.
  if (!response.ok) throw Object.assign(new Error(body?.error?.message || `Stripe returned ${response.status}.`), { stripeStatus: response.status });
  return body;
}

// One single-use Payment Link per invoice, for the balance the PDF asks for.
// The idempotency key ties a retried approval to the same link.
export async function createInvoicePaymentLink({ secretKey, fetcher = fetch, document, title, amountCents }) {
  if (!Number.isSafeInteger(amountCents) || amountCents < 50) throw Object.assign(new Error('Stripe needs at least $0.50 to take a card payment.'), { status: 400 });
  const name = String(title || 'Invoice').replace(/\s+/g, ' ').trim().slice(0, 250) || 'Invoice';
  // A one-time Price for this invoice (its Product made inline), then a link
  // to it. Card only: a card payment settles before Checkout completes, so a
  // completed session is a paid invoice and the single-use limit is safe.
  // Keys follow the exact request, so a retry after an edited title is a new
  // request rather than a conflict with the old one.
  const keyFor = (kind, params) => `lailive-${kind}-${document}-${createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16)}`;
  const priceParams = { currency: 'usd', unit_amount: amountCents, product_data: { name, metadata: { lailive_document: document } }, metadata: { lailive_document: document } };
  const price = await stripeCall(secretKey, fetcher, 'POST', '/prices', priceParams, keyFor('price', priceParams));
  if (!/^price_/.test(price?.id || '')) throw new Error('Stripe did not return a price.');
  const linkParams = {
    line_items: [{ price: price.id, quantity: 1 }],
    payment_method_types: ['card'],
    metadata: { lailive_document: document },
    payment_intent_data: { metadata: { lailive_document: document }, description: name },
    restrictions: { completed_sessions: { limit: 1 } },
    inactive_message: 'This invoice has been paid. Thank you.',
    after_completion: { type: 'hosted_confirmation', hosted_confirmation: { custom_message: 'Thank you. Your payment was received, and a confirmation email is on its way.' } },
  };
  const link = await stripeCall(secretKey, fetcher, 'POST', '/payment_links', linkParams, keyFor('link', linkParams));
  if (!link?.id || !/^https:\/\//.test(link?.url || '')) throw new Error('Stripe did not return a payment link.');
  return { id: link.id, url: link.url };
}

// Closes a link so a customer cannot pay an invoice twice (used when the
// owner marks an invoice paid by hand). Best effort: failures are reported, not thrown.
export async function deactivatePaymentLink({ secretKey, fetcher = fetch, linkId }) {
  if (!secretKey || !/^plink_[A-Za-z0-9]+$/.test(String(linkId || ''))) return false;
  try { await stripeCall(secretKey, fetcher, 'POST', `/payment_links/${linkId}`, { active: false }); return true; } catch { return false; }
}

// Stripe-Signature: t=<unix>,v1=<hex>[,v1=...]. HMAC-SHA256 over "<t>.<raw body>".
export function verifyStripeSignature(rawBody, header, secret, nowMs = Date.now(), toleranceSeconds = 300) {
  if (!header || !secret) return false;
  const parts = String(header).split(',').map(part => part.trim().split('='));
  const timestamp = Number(parts.find(([k]) => k === 't')?.[1]);
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v).filter(v => /^[a-f0-9]{64}$/.test(v || ''));
  if (!Number.isSafeInteger(timestamp) || !signatures.length) return false;
  if (Math.abs(nowMs / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(createHmac('sha256', String(secret).trim()).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex'));
  return signatures.some(signature => { const given = Buffer.from(signature); return given.length === expected.length && timingSafeEqual(given, expected); });
}

export async function ensureStripeSchema(db) {
  await ensureInvoiceSchema(db);
  for (const column of ['stripe_link_id text', 'stripe_link_url text', 'stripe_session text']) await db.execute(sql.raw(`ALTER TABLE legacy_invoices ADD COLUMN IF NOT EXISTS ${column}`));
  await db.execute(sql.raw('CREATE TABLE IF NOT EXISTS legacy_stripe_events (id text PRIMARY KEY, type text NOT NULL, received_at timestamptz NOT NULL DEFAULT now())'));
  await db.execute(sql.raw('ALTER TABLE legacy_stripe_events ENABLE ROW LEVEL SECURITY'));
}

// The "How to pay" line printed on the invoice PDF: the pay link first, then
// whatever the owner wrote, within the field's 600 characters.
export function paymentLine(url, ownerText = '') {
  const lead = `Pay online by card: ${url}`;
  const rest = String(ownerText || '').replace(/\s+/g, ' ').trim().replace(/^Pay online by card: \S+\s*/, '');
  return rest ? `${lead}. ${rest}`.slice(0, 600) : lead;
}

// True when every address the invoice goes to is one of the owner's own.
async function sentOnlyToOwner(db, env, document) {
  let recipient = '';
  try { recipient = (await db.execute(sql`SELECT recipient FROM legacy_owner_documents WHERE id=${document}::uuid`)).rows[0]?.recipient || ''; } catch { return false; }
  const to = String(recipient).split(/[,;\s]+/).map(value => value.trim().toLowerCase()).filter(Boolean);
  if (!to.length) return false;
  let own = [];
  try { const facts = ownerFacts(await loadCompanyRecord({ getDb: () => db, env })); own = [...facts.addresses, facts.signInEmail]; } catch { return false; }
  const mine = new Set(own.map(value => String(value || '').trim().toLowerCase()).filter(Boolean));
  return to.every(address => mine.has(address));
}

// Called inside invoice approval, after the invoice row exists: creates (or
// reuses) the invoice's pay link and stores it. Returns null when Stripe is
// not configured or nothing is owed.
export async function attachPaymentLink(db, { env = process.env, fetcher = fetch, document, title }) {
  const config = await loadStripeConfig(db, env);
  if (!config || config.creating === false) return null;
  await ensureStripeSchema(db);
  const invoice = (await db.execute(sql`SELECT amount_cents, COALESCE((to_jsonb(legacy_invoices)->>'paid_cents')::int, 0) AS paid_cents, status, stripe_link_id, stripe_link_url FROM legacy_invoices WHERE document=${document}::uuid`)).rows[0];
  if (!invoice || invoice.status !== 'open') return null;
  if (invoice.stripe_link_url) return { id: invoice.stripe_link_id, url: invoice.stripe_link_url };
  // A test key makes links no customer can pay with a real card. In test mode only an
  // invoice addressed to the owner's own addresses carries one; a customer's invoice
  // goes out without a pay link, as it would with payments off.
  if (config.mode === 'test' && !(await sentOnlyToOwner(db, env, document))) return null;
  // The link asks for what is still owed: the invoice less any part payment already made.
  const owed = Number(invoice.amount_cents) - Number(invoice.paid_cents || 0);
  if (owed <= 0) return null;
  const link = await createInvoicePaymentLink({ secretKey: config.secretKey, fetcher, document, title, amountCents: owed });
  // Paid by hand while Stripe was answering: close the new link, send none.
  const stored = await db.execute(sql`UPDATE legacy_invoices SET stripe_link_id=${link.id}, stripe_link_url=${link.url} WHERE document=${document}::uuid AND status='open' RETURNING document`);
  if (!stored.rows.length) { await deactivatePaymentLink({ secretKey: config.secretKey, fetcher, linkId: link.id }); return null; }
  await db.execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${document}::uuid,'pay_link',${link.id})`).catch(() => {});
  return link;
}

const PAID_EVENTS = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);

// POST /api/stripe/webhook. Verifies Stripe's signature on the raw body, then
// marks the matching invoice paid exactly once and sends the thank-you.
export function createStripeWebhookHandler({ getDb, mail, env = process.env, now = Date.now, fetcher = fetch } = {}) {
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= ensureStripeSchema(db()).catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  // Stripe took money that LAILIVE does not apply to an invoice by itself. The owner
  // is told plainly what came in and what to do, exactly once. The event is first kept
  // as pending; it becomes told only after the email is accepted. A pending event (the
  // email failed, or the run stopped part way) is tried again on Stripe's next delivery,
  // and Stripe is asked to deliver again until then.
  async function unapplied(event, session, invoice, reason, why, todo) {
    const id = String(event.id);
    const claimed = await db().execute(sql`INSERT INTO legacy_stripe_events(id,type) VALUES (${id}, ${`unapplied_pending:${reason}`})
      ON CONFLICT (id) DO UPDATE SET received_at=now() WHERE legacy_stripe_events.type LIKE 'unapplied_pending:%' AND legacy_stripe_events.received_at < now() - interval '2 minutes' RETURNING id`);
    if (!claimed.rows.length) {
      const held = (await db().execute(sql`SELECT type FROM legacy_stripe_events WHERE id=${id}`)).rows[0];
      // Told already: Stripe resending it changes nothing.
      if (!String(held?.type || '').startsWith('unapplied_pending:')) return json({ received: true, duplicate: true });
      // Another delivery of it is telling the owner right now; Stripe tries again later.
      return json({ error: 'This payment notice is being handled; send it again later.' }, 409);
    }
    const label = invoice ? (invoice.reference ? `Invoice ${invoice.reference}` : 'an invoice') : 'a LAILIVE invoice';
    const amount = money(session.amount_total);
    const payer = String(session.customer_details?.email || invoice?.recipient || '').trim();
    let owner = { addresses: [] };
    try { owner = ownerFacts(await loadCompanyRecord({ getDb: db, env })); } catch { /* told below as a failure */ }
    const body = `Stripe took ${amount}${payer ? ` from ${payer}` : ''} for ${label}${invoice?.title ? ` (${invoice.title})` : ''}, ${why}.\n\nLAILIVE has not marked anything paid and has not sent the customer a thank-you. Stripe sent them its own receipt.\n\nWhat to do: ${todo}\n\nStripe session: ${session.id}${session.payment_intent ? `\nStripe payment: ${session.payment_intent}` : ''}\nInvoices: ${origin()}/owner/`;
    const told = owner.addresses.length ? await Promise.all(owner.addresses.map(to => mail({ to, subject: `Payment not applied: ${label} ${amount}`, body }).then(() => true).catch(() => false))) : [];
    const record = async name => { if (invoice) await db().execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${invoice.document}::uuid,${name},${`${reason}:${session.id}:${session.amount_total}`})`).catch(() => {}); };
    if (!told.some(Boolean)) {
      await record('stripe_unapplied_owner_not_told');
      // Left pending, and made free to claim at once, so the next delivery tells the owner.
      await db().execute(sql`UPDATE legacy_stripe_events SET received_at=now() - interval '1 hour' WHERE id=${id}`).catch(() => {});
      return json({ error: 'A payment came in that needs the owner, and the owner could not be told yet.' }, 500);
    }
    await db().execute(sql`UPDATE legacy_stripe_events SET type=${`unapplied:${reason}`} WHERE id=${id}`);
    await record('stripe_unapplied');
    return json({ received: true, unapplied: reason });
  }
  return async request => {
    if (request.method !== 'POST') return json({ error: 'POST required.' }, 405);
    if (Number(request.headers.get('content-length') || 0) > 512000) return json({ error: 'Too large.' }, 413);
    const config = await loadStripeConfig(db(), env);
    if (!config) return json({ error: 'Stripe is not configured.' }, 503);
    const raw = await readBounded(request, 512000);
    if (raw === null) return json({ error: 'Too large.' }, 413);
    if (!verifyStripeSignature(raw, request.headers.get('stripe-signature'), config.webhookSecret, now())) return json({ error: 'Signature check failed.' }, 400);
    let event;
    try { event = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON.' }, 400); }
    // A live key only trusts live events, a test key only test events.
    const liveKey = /^(rk|sk)_live_/.test(config.secretKey);
    if (Boolean(event?.livemode) !== liveKey) return json({ received: true, ignored: 'mode mismatch' });
    if (!PAID_EVENTS.has(event?.type)) return json({ received: true, ignored: event?.type || 'unknown' });
    const session = event.data?.object || {};
    if (session.payment_status !== 'paid') return json({ received: true, ignored: 'not paid yet' });
    // The owner's $1 check from the Payments panel.
    if (session.metadata?.lailive_test === '1') return json({ received: true, test: await recordTestPayment(db(), session.payment_link) });
    const document = String(session.metadata?.lailive_document || '');
    if (!/^[a-f0-9-]{36}$/.test(document)) return json({ received: true, ignored: 'not a LAILIVE invoice' });
    try {
      await ensure();
      const invoice = (await db().execute(sql`SELECT i.*, d.title, d.recipient, d.reference, d.fields FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.document=${document}::uuid`)).rows[0];
      const amountText = money(session.amount_total);
      if (!invoice) return await unapplied(event, session, null, 'not_found', 'for an invoice that is not in your LAILIVE records', 'Find the payment in Stripe and refund it if nothing is owed.');
      // The session must come from this invoice's own link, for its full amount.
      if (!invoice.stripe_link_id || session.payment_link !== invoice.stripe_link_id) return await unapplied(event, session, invoice, 'old_link', 'through an older pay link for it that was meant to be closed', `If this money should count, record ${amountText} on the invoice as a Stripe payment in your workspace. If not, refund it in Stripe.`);
      // The link asks for what was owed when it was made: the amount less part payments.
      const owed = Number(invoice.amount_cents) - Number(invoice.paid_cents || 0);
      if (String(session.currency || '').toLowerCase() !== 'usd' || Number(session.amount_total) !== owed) {
        await db().execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${document}::uuid,'stripe_amount_mismatch',${`${session.id}:${session.amount_total}`})`).catch(() => {});
        return await unapplied(event, session, invoice, 'amount', `but the invoice asks for ${money(owed)}`, `If this money should count, record ${amountText} on the invoice as a Stripe payment in your workspace. If not, refund it in Stripe.`);
      }
      // One statement marks the invoice paid and records the event, so a crash
      // can never leave a recorded event with an unpaid invoice. A repeated
      // event (Stripe retries) finds the invoice no longer open and does nothing.
      const paid = await db().execute(sql`WITH upd AS (UPDATE legacy_invoices SET status='paid', paid_at=now(), stripe_session=${String(session.id || '')}, stripe_link_url=NULL WHERE document=${document}::uuid AND status='open' RETURNING document), ev AS (INSERT INTO legacy_stripe_events(id,type) SELECT ${String(event.id)}, ${event.type} FROM upd ON CONFLICT (id) DO NOTHING) SELECT document FROM upd`);
      if (!paid.rows.length) {
        // Stripe sending the same payment again: nothing to do.
        if (invoice.status === 'paid' && String(invoice.stripe_session || '') === String(session.id || '')) return json({ received: true, duplicate: true, status: 'paid' });
        // Money taken on an invoice that is no longer owed is never marked paid by itself
        // and never dropped: it is recorded and the owner is told what to do.
        if (invoice.status === 'paid') return await unapplied(event, session, invoice, 'already_paid', 'which was already marked paid, so the customer may have paid twice', 'Check the payments on this invoice in your workspace. If it was already paid another way, refund this payment in Stripe.');
        return await unapplied(event, session, invoice, 'closed', 'which you had voided or written off, so nothing was owed on it', `Refund the payment in Stripe, or, if the customer does owe it, press Reopen on the invoice in your workspace and record ${amountText} on it as a Stripe payment.`);
      }
      await db().execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${document}::uuid,'paid',${`stripe:${session.id}`})`).catch(() => {});
      // Where part payments are kept, the online payment joins them, so the invoice's history adds up.
      await db().execute(sql`INSERT INTO legacy_invoice_payments(document,amount_cents,method,reference,recorded_by) SELECT ${document}::uuid, ${owed}, 'stripe', ${String(session.id || '')}, 'stripe' WHERE to_regclass('public.legacy_invoice_payments') IS NOT NULL`).catch(() => {});
      await db().execute(sql`UPDATE legacy_invoices SET paid_cents=amount_cents WHERE document=${document}::uuid AND to_jsonb(legacy_invoices) ? 'paid_cents'`).catch(() => {});
      // The payment goes into the month's ledger now, with Stripe's fee when Stripe reports it.
      // The ledger also picks up paid invoices whenever it is read, so a fault here loses nothing.
      try { const books = createBooks({ getDb, mail, env, now, fetcher }); await books.syncPayments(); await books.fillStripeFees(); } catch { /* picked up on the next read */ }
      const label = `Invoice ${invoice.reference || ''}`.trim();
      const amount = money(session.amount_total);
      const customer = String(invoice.recipient || session.customer_details?.email || '').trim();
      const firstName = String(invoice.fields?.client?.name || session.customer_details?.name || '').split(/\s+/)[0];
      const mails = [];
      // The customer is thanked by the company they paid.
      let signature = 'Douglas Talley\nLegacy AI';
      if (!ownDeployment(env)) { const signer = signerOf(await loadBrand({ getDb, env })); signature = [signer.name, signer.role].filter(Boolean).join('\n'); }
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer)) {
        mails.push(mail({
          to: customer,
          subject: `Payment received: ${label}${invoice.title ? ` (${invoice.title})` : ''}`,
          body: `${firstName ? `Hi ${firstName},` : 'Hello,'}\n\nThank you. We received your payment of ${amount} for ${label}${invoice.title ? `, ${invoice.title}` : ''}. Nothing more is due on this invoice.\n\nIf you have any question, reply to this email.${signature ? `\n\n${signature}` : ''}`,
        }).then(() => 'thanked').catch(() => 'thank_you_failed'));
      }
      let owner = { addresses: [] };
      try { owner = ownerFacts(await loadCompanyRecord({ getDb: db, env })); } catch { /* the payment stays recorded */ }
      for (const to of owner.addresses) mails.push(mail({ to, subject: `Paid: ${label} ${amount}`, body: `${label}${invoice.title ? ` (${invoice.title})` : ''} was paid online through Stripe: ${amount}.\n\nIt is marked paid in LAILIVE and its payment reminders have stopped.${customer ? `\nA thank-you went to ${customer}.` : ''}\n\nStripe session: ${session.id}\nInvoices: ${origin()}/owner/` }).then(() => 'owner_told').catch(() => 'owner_notice_failed'));
      const outcomes = await Promise.all(mails);
      for (const outcome of outcomes) await db().execute(sql`INSERT INTO legacy_invoice_events(document,event) VALUES (${document}::uuid,${outcome})`).catch(() => {});
      return json({ received: true, paid: document });
    } catch {
      // A 500 makes Stripe retry later; the paid update is guarded, so a retry is safe.
      return json({ error: 'The payment could not be recorded.' }, 500);
    }
  };
}
