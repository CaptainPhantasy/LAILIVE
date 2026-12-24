import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { quoteOffer } from './stationery/owner-documents.js';
import { ensureJobsSchema } from './jobs.js';
import { ensureInvoiceSchema, closePayLink } from './invoices.js';
import { readOwnerSetting, writeOwnerSetting } from './owner-settings.js';
import { ownerRecipients } from './company-record.js';
import { itemsTotalCents } from './document-records.js';

// From an accepted quote to work and money (Douglas, Dec 20: "Build it").
//
// A quote is accepted once: by the customer on its sign-off link, or by the owner in the
// workspace, by phone or by email to Darla. Either way the acceptance records who, when,
// which version of the quote and what was chosen (an option, optional extras). Accepting
// again, or both sides accepting, returns the same acceptance and the same drafts.
//
// Accepting drafts the work: a job for each visit (status 'draft', off the dispatch board
// until the owner schedules it), the invoices the quote's billing calls for, and a deposit
// request when the owner takes deposits. Nothing reaches the customer until the owner
// presses Send, unless the owner's own billing setting says to send something by itself.
// The final invoice subtracts what the customer already paid (the deposit) and shows it.
//
// After acceptance a price change is a new quote that revises the first; once it is
// accepted, draft invoices follow it, and a sent invoice is never edited: the difference
// is drafted as a new invoice, or offered as a credit. Extra work found on site goes on
// the job; on a fixed price it waits for the owner's approval before it can be billed.
// Reopen undoes an acceptance: untouched drafts are discarded, a scheduled job is cancelled
// only when the owner confirms, and a sent invoice stays where it is and is flagged.

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plain = cents => (Number(cents) / 100).toFixed(2);
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lineCents = item => itemsTotalCents([item]);
// A quote's tax is a flat amount on the lines its PDF prices (the included lines and the
// first option). What is accepted carries the same share of it: tax x accepted / priced.
export function acceptedTaxCents(doc, subtotalCents) {
  const tax = Math.round(Number(doc?.fields?.tax || 0) * 100);
  if (!(tax > 0) || !(subtotalCents > 0)) return 0;
  const priced = quoteOffer(doc.items).priced.reduce((sum, item) => sum + lineCents(item), 0);
  return priced > 0 ? Math.round(tax * subtotalCents / priced) : tax;
}
// The tax spread over the invoices a quote makes, in proportion to each one's lines; the
// last takes what rounding left, so the parts add up to the whole.
export function splitTax(taxCents, plans) {
  const subs = plans.map(plan => plan.items.reduce((sum, item) => sum + lineCents(item), 0));
  const whole = subs.reduce((a, b) => a + b, 0);
  if (!(taxCents > 0) || !(whole > 0)) return subs.map(() => 0);
  const parts = subs.map(sub => Math.floor(taxCents * sub / whole));
  parts[parts.length - 1] += taxCents - parts.reduce((a, b) => a + b, 0);
  return parts;
}
const strip = item => Object.fromEntries(Object.entries(item).filter(([key, value]) => !['choice', 'optional', 'stage'].includes(key) && value !== undefined && value !== ''));
const indianaDay = (time = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Indiana/Indianapolis' }).format(time);
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// ---- The owner's billing setting, read back to him as one sentence -------------------

export const BILLING_SETTING = 'billing';
export const BILLING_DEFAULT = Object.freeze({ bill: 'completion', deposit: null, autoSend: { deposit: false, invoices: false } });

export function normalizeBilling(value) {
  let raw = value;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
  const out = { bill: raw?.bill === 'acceptance' ? 'acceptance' : 'completion', deposit: null, autoSend: { deposit: raw?.autoSend?.deposit === true, invoices: raw?.autoSend?.invoices === true } };
  const percent = Number(raw?.deposit?.percent), cents = Number(raw?.deposit?.cents);
  if (Number.isFinite(percent) && percent > 0 && percent <= 100) out.deposit = { percent: Math.round(percent * 100) / 100 };
  else if (Number.isSafeInteger(cents) && cents > 0) out.deposit = { cents };
  return out;
}

export function billingSentence(setting) {
  const s = normalizeBilling(setting);
  const when = s.bill === 'acceptance' ? 'as soon as a quote is accepted' : 'when the job is done';
  const deposit = s.deposit ? `take a ${s.deposit.percent ? `${s.deposit.percent}%` : money(s.deposit.cents)} deposit when a quote is accepted` : 'take no deposit';
  const auto = [s.autoSend.invoices ? `invoices go out by themselves ${when}` : '', s.autoSend.deposit && s.deposit ? 'deposit requests go out by themselves when a quote is accepted' : ''].filter(Boolean);
  const sending = auto.length ? `${auto.join(', and ')}; anything else waits for you to press Send` : 'nothing goes to a customer until you press Send';
  return `You bill ${when}, ${deposit}, and ${sending}.`;
}

// Plain words to a billing setting. Each phrase it understood is named back, so the owner
// sees what changed; words it could not place leave the setting as it was.
export function parseBilling(text, current = BILLING_DEFAULT) {
  const words = String(text || '').toLowerCase().replace(/[’']/g, '\'').replace(/\s+/g, ' ').trim();
  const next = normalizeBilling(current);
  const understood = [];
  const no = '(?:don\'t|do not|never|stop|no longer)';
  if (new RegExp(`${no} (?:send|sending) (?:anything|any of it) (?:automatically|by itself)|nothing (?:goes out |is sent )?automatically|always ask me|i(?:'ll| will) (?:send|press send) (?:everything|it all) myself`).test(words)) {
    next.autoSend = { deposit: false, invoices: false }; understood.push('nothing is sent by itself');
  }
  if (/\b(?:no|without|skip|stop taking|don't take|do not take|never take)(?: (?:a|an|any|the|\$?\s?\d[\d,]*(?:\.\d+)?\s*(?:%|percent)?))* deposits?\b/.test(words)) { next.deposit = null; understood.push('no deposit'); }
  else {
    const percent = words.match(/(\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent)\s*(?:down|deposit|up ?front)|deposit (?:of|is|at) (\d{1,3}(?:\.\d{1,2})?)\s*(?:%|percent)/);
    const dollars = words.match(/\$\s?(\d[\d,]*(?:\.\d{2})?)\s*(?:down|deposit|up ?front)|deposit (?:of|is) \$?\s?(\d[\d,]*(?:\.\d{2})?)(?!\s*(?:%|percent))/);
    if (percent) {
      const value = Number(percent[1] || percent[2]);
      if (value > 0 && value <= 100) { next.deposit = { percent: value }; understood.push(`a ${value}% deposit`); }
    } else if (dollars) {
      const cents = Math.round(Number(String(dollars[1] || dollars[2]).replace(/,/g, '')) * 100);
      if (cents > 0) { next.deposit = { cents }; understood.push(`a ${money(cents)} deposit`); }
    }
  }
  if (/bill (?:when|once|as soon as) (?:the |a )?quote (?:is )?accepted|(?:bill|invoice) (?:up ?front|on acceptance|at acceptance|when (?:they|customers?) accept|before the (?:job|work))/.test(words)) { next.bill = 'acceptance'; understood.push('bill when a quote is accepted'); }
  else if (/bill (?:when|once|after) (?:the |a )?(?:job|work) (?:is )?(?:done|complete|completed|finished)|bill (?:at|on) (?:completion|the end)|(?:bill|invoice) (?:after|when) (?:i|we) finish/.test(words)) { next.bill = 'completion'; understood.push('bill when the job is done'); }
  // A negation anywhere before the phrase wins ("do not send my invoices when a job is done"),
  // so a no is never read as a yes to sending.
  if (new RegExp(`${no}\\b[^.;]{0,24}\\b(?:send|sending) (?:my |the |any )?invoices?|ask me before (?:sending|you send) (?:my |the |an )?invoices?|i(?:'ll| will) send (?:my |the )?invoices? myself`).test(words)) { next.autoSend.invoices = false; understood.push('invoices wait for you to press Send'); }
  else if (/send (?:my |the )?invoices? (?:automatically|by (?:itself|themselves)|on (?:its|their) own|when (?:a |the )?(?:job|work) is (?:done|complete|completed|finished)|once (?:a |the )?(?:job|work) is (?:done|finished|complete))|automatically send (?:my |the )?invoices?/.test(words)) { next.autoSend.invoices = true; understood.push('invoices go out by themselves'); }
  if (new RegExp(`${no}\\b[^.;]{0,24}\\b(?:send|sending) (?:the |a |any )?deposits?|ask me before (?:sending|you send) (?:the |a )?deposits?`).test(words)) { next.autoSend.deposit = false; understood.push('deposit requests wait for you to press Send'); }
  else if (/send (?:the |a )?deposit(?: requests?)? (?:automatically|by itself|on its own|with the (?:accepted )?quote|when (?:a |the )?quote is accepted)|automatically send (?:the |a )?deposit/.test(words)) { next.autoSend.deposit = true; understood.push('deposit requests go out by themselves'); }
  return { setting: next, understood, sentence: billingSentence(next) };
}

export async function readBilling(db) { try { return normalizeBilling(await readOwnerSetting(db, BILLING_SETTING, '')); } catch { return normalizeBilling(null); } }
export async function writeBilling(db, setting) { await writeOwnerSetting(db, BILLING_SETTING, JSON.stringify(normalizeBilling(setting))); }

// ---- What was accepted ------------------------------------------------------------

// The lines a selection accepts: everything included, the chosen option's lines and the
// optional extras that were ticked (by their place on the quote). With more than one
// option, an option has to be named; with one, it is taken.
export function selectLines(items, selection = {}) {
  const lines = (Array.isArray(items) ? items : []).filter(item => item && typeof item === 'object');
  const offer = quoteOffer(lines);
  let choice = null;
  if (offer.options.length === 1) choice = offer.options[0];
  else if (offer.options.length > 1) {
    const asked = String(selection?.choice || '').trim().toLowerCase();
    choice = offer.options.find(name => name.toLowerCase() === asked) || null;
    if (!choice) return { error: `This quote has ${offer.options.length} options (${offer.options.join(', ')}). Say which one was chosen.`, options: offer.options };
  }
  const ticked = new Set((Array.isArray(selection?.optional) ? selection.optional : []).map(Number).filter(Number.isInteger));
  for (const index of ticked) if (!lines[index]?.optional) return { error: 'An extra that was ticked is not an optional line on this quote. Reload it and choose again.' };
  const chosen = lines.filter((item, index) => (!item.choice && !item.optional) || (item.choice === choice && !item.optional) || (item.optional && ticked.has(index)));
  if (!chosen.length) return { error: 'Nothing on this quote has a price, so there is nothing to accept.' };
  const extras = lines.map((item, index) => ({ item, index })).filter(({ item, index }) => item.optional && ticked.has(index)).map(({ item }) => item.description);
  return { lines: chosen, choice, extras, optional: [...ticked].sort((a, b) => a - b), totalCents: chosen.reduce((sum, item) => sum + lineCents(item), 0) };
}

// The invoices an acceptance calls for. Billing once at the end gives one invoice; per
// visit splits the total evenly over the visits (the last takes the odd cents); per stage
// gives one invoice for each stage named on the lines, in the order they first appear.
export function planInvoices(lines, { billing = 'end', visits = 1, subject = 'the work' } = {}) {
  const total = lines.reduce((sum, item) => sum + lineCents(item), 0);
  if (billing === 'visit' && visits > 1) {
    const share = Math.floor(total / visits);
    return Array.from({ length: visits }, (_, k) => ({ key: `visit-${k + 1}`, visit: k + 1, label: `Visit ${k + 1} of ${visits}`, items: [{ description: `Visit ${k + 1} of ${visits}: ${subject}`.slice(0, 200), qty: '1', unit_price: plain(k === visits - 1 ? total - share * (visits - 1) : share) }] })).filter(plan => lineCents(plan.items[0]) > 0);
  }
  if (billing === 'stage') {
    const stages = [];
    for (const item of lines) { const name = item.stage || stages[0]?.name || 'Work'; let stage = stages.find(entry => entry.name === name); if (!stage) stages.push(stage = { name, items: [] }); stage.items.push(strip(item)); }
    if (stages.length > 1) return stages.map((stage, k) => ({ key: `stage-${k + 1}`, stage: stage.name, label: `Stage ${k + 1} of ${stages.length}: ${stage.name}`, items: stage.items }));
  }
  return [{ key: 'final', label: 'Invoice', items: lines.map(strip) }];
}

// ---- Schema -----------------------------------------------------------------------

export async function ensureQuoteWorkSchema(db) {
  // Documents first: on a new deployment nothing else may have made them yet.
  const { ensureOwnerDocumentSchema } = await import('./owner-documents.js');
  await ensureOwnerDocumentSchema(db);
  await ensureJobsSchema(db);
  await ensureInvoiceSchema(db);
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_quote_acceptances (id uuid PRIMARY KEY, quote uuid NOT NULL UNIQUE, root uuid NOT NULL, revision integer NOT NULL DEFAULT 1, round integer NOT NULL DEFAULT 1, accepted_by text NOT NULL, via text NOT NULL, signer text NOT NULL DEFAULT '', selection jsonb, lines jsonb NOT NULL, total_cents bigint NOT NULL, pricing text NOT NULL DEFAULT 'fixed', billing text NOT NULL DEFAULT 'end', visits integer NOT NULL DEFAULT 1, status text NOT NULL, expired boolean NOT NULL DEFAULT false, accepted_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_quote_links (root uuid NOT NULL, kind text NOT NULL, target uuid NOT NULL, plan_key text NOT NULL DEFAULT '', revision integer NOT NULL DEFAULT 1, visit integer, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (root, kind, target))`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_quote_events (id bigserial PRIMARY KEY, root uuid NOT NULL, action text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_job_extras (id uuid PRIMARY KEY, job uuid NOT NULL, description text NOT NULL, qty text NOT NULL, unit_price text NOT NULL, added_by text NOT NULL, status text NOT NULL, billed_on uuid, created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz)`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_invoice_payments (id bigserial PRIMARY KEY, document uuid NOT NULL, amount_cents integer NOT NULL, method text NOT NULL, reference text NOT NULL DEFAULT '', note text NOT NULL DEFAULT '', recorded_by text NOT NULL DEFAULT 'owner', paid_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw('ALTER TABLE legacy_invoices ADD COLUMN IF NOT EXISTS paid_cents integer NOT NULL DEFAULT 0'));
  await db.execute(sql.raw('ALTER TABLE legacy_quote_acceptances ADD COLUMN IF NOT EXISTS tax_cents bigint NOT NULL DEFAULT 0'));
  // When an acceptance's jobs and invoices were all drafted. Acceptances made before this
  // column existed were drafted in one go, so they take the time it was added.
  await db.execute(sql.raw('ALTER TABLE legacy_quote_acceptances ADD COLUMN IF NOT EXISTS drafted_at timestamptz DEFAULT now()'));
  for (const table of ['legacy_quote_acceptances', 'legacy_quote_links', 'legacy_quote_events', 'legacy_job_extras', 'legacy_invoice_payments']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}

// The newest revision of a quote that was accepted, when it is newer than this version.
export async function newerAcceptedRevision(db, doc) {
  const root = UUID.test(String(doc?.fields?.revises || '')) ? doc.fields.revises : doc?.id;
  if (!root) return null;
  try {
    const row = (await db.execute(sql`SELECT max(revision)::int AS n FROM legacy_quote_acceptances WHERE root=${root}::uuid AND status IN ('active','awaiting_honour')`)).rows[0];
    const mine = Number(doc?.fields?.revision) || 1;
    return Number(row?.n || 0) > mine ? Number(row.n) : null;
  } catch { return null; }
}

// What is still owed on an invoice: its amount less what has been paid on it.
export const owedCents = row => row?.status === 'paid' ? 0 : Math.max(0, Number(row?.amount_cents || 0) - Number(row?.paid_cents || 0));

// ---- Payments (part payments, deposits, credits) ----------------------------------

// Records money received on an invoice (cash, check, card, transfer, Stripe, or a credit
// the owner gives). The invoice is paid once nothing is owed; until then its online pay
// link is replaced with one for what is still owed, so nobody can pay the full amount twice.
export async function recordPayment(db, { document, cents, method = 'cash', reference = '', note = '', by = 'owner', env = process.env, stripeFetch = fetch }) {
  await ensureQuoteWorkSchema(db);
  const amount = Number(cents);
  if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, status: 400, error: 'Enter the amount received, above zero.' };
  const invoice = (await db.execute(sql`SELECT i.*, d.title, d.reference FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.document=${document}::uuid`)).rows[0];
  if (!invoice) return { ok: false, status: 404, error: 'That invoice was not found. Refresh your records.' };
  const kind = ['cash', 'check', 'card', 'transfer', 'stripe', 'credit', 'other'].includes(method) ? method : 'other';
  if (kind === 'credit' && invoice.status === 'paid') return creditPaidInvoice(db, invoice, { amount, reference, note, by });
  if (invoice.status !== 'open') return { ok: false, status: 409, error: `${invoice.title} is ${invoice.status === 'paid' ? 'already paid' : 'not open'}, so no payment can be added.` };
  // The balance is read again under a row lock, so two payments at once cannot both pass
  // the check or leave a fully paid invoice open.
  let owed = 0, settled = false, refused = null;
  await db.transaction(async tx => {
    const locked = (await tx.execute(sql`SELECT amount_cents, paid_cents, status FROM legacy_invoices WHERE document=${document}::uuid FOR UPDATE`)).rows[0];
    if (!locked || locked.status !== 'open') { refused = { ok: false, status: 409, error: `${invoice.title} is ${locked?.status === 'paid' ? 'already paid' : 'not open'}, so no payment can be added.` }; return; }
    owed = owedCents(locked);
    if (amount > owed) { refused = { ok: false, status: 400, error: `Only ${money(owed)} is owed on ${invoice.title}. Enter ${money(owed)} or less.` }; return; }
    settled = amount === owed;
    await tx.execute(sql`INSERT INTO legacy_invoice_payments(document,amount_cents,method,reference,note,recorded_by) VALUES (${document}::uuid,${amount},${kind},${bounded(reference, 120)},${bounded(note, 300)},${by})`);
    await tx.execute(sql`UPDATE legacy_invoices SET paid_cents=paid_cents+${amount}${settled ? sql`, status='paid', paid_at=now()` : sql``} WHERE document=${document}::uuid AND status='open'`);
    await tx.execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${document}::uuid,${settled ? 'paid' : 'part_payment'},${`${kind}:${amount}`})`);
  });
  if (refused) return refused;
  // The pay link was made for the old balance: close it, and make one for what is left.
  let link = null, linkNote = '';
  if (invoice.stripe_link_url) {
    const closed = await closePayLink(db, document, env, stripeFetch);
    if (closed === false) linkNote = ' Its online pay link for the old balance could not be closed just now, so close it in Stripe under Payment Links before anyone pays it.';
    else if (!settled) {
      try {
        const { attachPaymentLink } = await import('./stripe-payments.js');
        link = await attachPaymentLink(db, { env, fetcher: stripeFetch, document, title: invoice.title });
        linkNote = link ? ` A new pay link for the ${money(owed - amount)} still owed replaces the old one; send it with a reminder when you are ready.` : '';
      } catch { linkNote = ' The old pay link is closed; a new one could not be made just now.'; }
    }
  }
  const label = invoice.reference ? `${invoice.reference} (${invoice.title})` : invoice.title;
  return { ok: true, settled, owedCents: owed - amount, link, text: `${kind === 'credit' ? 'Credited' : 'Recorded'} ${money(amount)} on ${label}. ${settled ? 'Nothing more is owed; it is marked paid and its reminders have stopped.' : `${money(owed - amount)} is still owed.`}${linkNote}` };
}

// A credit on an invoice that was already paid in full (a revision lowered the price after
// it was paid): the money is owed back to the customer. It is recorded against the invoice,
// so later revisions count it, and never more than was paid on it less earlier credits.
async function creditPaidInvoice(db, invoice, { amount, reference, note, by }) {
  let refused = null, room = 0;
  await db.transaction(async tx => {
    const locked = (await tx.execute(sql`SELECT amount_cents, status FROM legacy_invoices WHERE document=${invoice.document}::uuid FOR UPDATE`)).rows[0];
    if (!locked || locked.status !== 'paid') { refused = { ok: false, status: 409, error: `${invoice.title} changed. Refresh your records and try again.` }; return; }
    const credited = Number((await tx.execute(sql`SELECT COALESCE(sum(amount_cents),0)::bigint AS n FROM legacy_invoice_payments WHERE document=${invoice.document}::uuid AND method='credit'`)).rows[0]?.n || 0);
    room = Math.max(0, Number(locked.amount_cents) - credited);
    if (amount > room) { refused = { ok: false, status: 400, error: room ? `Only ${money(room)} can be credited on ${invoice.title}. Enter ${money(room)} or less.` : `${invoice.title} has already been credited in full.` }; return; }
    await tx.execute(sql`INSERT INTO legacy_invoice_payments(document,amount_cents,method,reference,note,recorded_by) VALUES (${invoice.document}::uuid,${amount},'credit',${bounded(reference, 120)},${bounded(note, 300)},${by})`);
    await tx.execute(sql`INSERT INTO legacy_invoice_events(document,event,detail) VALUES (${invoice.document}::uuid,'credit_after_paid',${`credit:${amount}`})`);
  });
  if (refused) return refused;
  const label = invoice.reference ? `${invoice.reference} (${invoice.title})` : invoice.title;
  return { ok: true, settled: true, owedCents: 0, link: null, text: `Credited ${money(amount)} on ${label}. It was already paid, so the customer is owed ${money(amount)} back: refund it, or take it off their next invoice.` };
}

// Before any invoice is delivered (workspace Send or the review page's Approve): a quote's
// last invoice is held while its deposit is still open, and otherwise takes off what was
// paid on the deposit, so the customer is never asked for the same money twice. Returns
// { refuse: { status, error } } or { doc } (with the deduction in its fields).
export async function quoteInvoiceGate(db, doc) {
  if (doc?.kind !== 'invoice') return { doc };
  try { if (!(await db.execute(sql`SELECT to_regclass('public.legacy_quote_links') IS NOT NULL AS present`)).rows[0]?.present) return { doc }; } catch { return { doc }; }
  const link = (await db.execute(sql`SELECT * FROM legacy_quote_links WHERE target=${doc.id}::uuid AND kind IN ('invoice','deposit')`)).rows[0];
  if (!link) return { doc };
  const invoices = (await db.execute(sql`SELECT l.target, d.status AS doc_status, d.reference, d.title, d.items, d.fields, i.status FROM legacy_quote_links l JOIN legacy_owner_documents d ON d.id=l.target LEFT JOIN legacy_invoices i ON i.document=l.target WHERE l.root=${link.root}::uuid AND l.kind='invoice' AND d.status <> 'cancelled' ORDER BY l.created_at, l.plan_key`)).rows;
  const cents = row => itemsTotalCents(row.items || []) + Math.round(Number(row.fields?.tax || 0) * 100);
  // A deposit request asks for money ahead of the invoices. Once the quote's last invoice
  // has gone out for its price, there is nothing left for a deposit to come off.
  if (link.kind === 'deposit') {
    const last = invoices[invoices.length - 1];
    if (last && ['sent', 'signed', 'sending'].includes(last.doc_status) && last.status !== 'void') return { refuse: { status: 409, error: `The final invoice${last.reference ? ` ${last.reference}` : ''} has already gone out, so this deposit request would ask for the same money twice. Discard it, or void the final invoice first.` } };
    return { doc };
  }
  const at = invoices.findIndex(row => String(row.target) === String(doc.id));
  if (at < 0) return { doc };
  const deposits = (await db.execute(sql`SELECT d.id, d.title, d.reference, d.status AS doc_status, d.items, d.fields, i.status, i.amount_cents, i.paid_cents FROM legacy_quote_links l JOIN legacy_owner_documents d ON d.id=l.target LEFT JOIN legacy_invoices i ON i.document=l.target WHERE l.root=${link.root}::uuid AND l.kind='deposit' AND d.status <> 'cancelled'`)).rows;
  if (!deposits.length) return { doc };
  const dollars = value => Math.round(Number(value || 0) * 100);
  // The deposit share this gate put on an invoice is kept apart (fields.depositApplied) from a
  // payment the owner entered on the review page, so each is counted once. An invoice sent
  // before the share was kept apart had the deposit only as the last invoice's payment.
  const applied = (row, last) => row.fields?.depositApplied !== undefined ? dollars(row.fields.depositApplied) : last ? dollars(row.fields?.paid) : 0;
  const ownerPaid = row => Math.max(0, dollars(row.fields?.paid) - (row.fields?.depositApplied !== undefined ? dollars(row.fields.depositApplied) : 0));
  // What the deposits brought in: a paid one in full, an open one what was paid so far, and a
  // voided one what was paid before its balance was voided (voiding is not a refund).
  const paidCents = deposits.reduce((sum, row) => sum + (row.status === 'paid' ? Number(row.amount_cents) : ['open', 'void'].includes(row.status) ? Number(row.paid_cents || 0) : 0), 0);
  // What the deposits are still expected to bring in, for the hold below.
  // A deposit request still in draft counts too: it may yet go out and be paid.
  const expectedCents = deposits.reduce((sum, row) => sum + (row.status === 'open' ? Number(row.amount_cents) : row.status === 'paid' ? Number(row.amount_cents) : row.status === 'void' ? Number(row.paid_cents || 0) : row.doc_status === 'draft' ? cents(row) : 0), 0);
  // Taken off the quote's other invoices already sent (a voided invoice gives its share back).
  const taken = invoices.filter((row, k) => k !== at && ['sent', 'signed', 'sending'].includes(row.doc_status) && row.status !== 'void').reduce((sum, row) => sum + applied(row, String(row.target) === String(invoices[invoices.length - 1].target)), 0);
  // What the invoices still to come can take: the deposit comes off the last invoice first,
  // and spills onto an earlier one only when the later ones are too small to hold it.
  const later = invoices.slice(at + 1).filter(row => row.doc_status === 'draft').reduce((sum, row) => sum + Math.max(0, cents(row) - ownerPaid(row)), 0);
  const unsent = deposits.find(row => row.doc_status === 'draft');
  if (unsent && expectedCents - taken > later) return { refuse: { status: 409, error: `The ${money(cents(unsent))} deposit request has not been sent yet. Send it from Accepted quotes and record its payment, or discard it, before you send ${at === invoices.length - 1 ? 'the final invoice' : 'this invoice'}, so the customer is not asked for the same money twice.` } };
  const waiting = deposits.find(row => row.doc_status === 'sent' && row.status === 'open');
  if (waiting && expectedCents - taken > later) return { refuse: { status: 409, error: `Deposit request${waiting.reference ? ` ${waiting.reference}` : ''} is still open (${money(owedCents(waiting))} owed). Record its payment, or void it, before you send ${at === invoices.length - 1 ? 'the final invoice' : 'this invoice'}, so the customer is not asked for the same money twice.` } };
  // A last invoice whose earlier send stopped after the deposit was put on it, before the
  // share was kept apart, carries the deposit as its payment.
  const own = doc.fields?.depositApplied === undefined && at === invoices.length - 1 && dollars(doc.fields?.paid) === paidCents ? 0 : ownerPaid(doc);
  const deduct = Math.min(Math.max(0, cents(doc) - own), Math.max(0, paidCents - taken - later));
  const fields = { ...(doc.fields || {}) };
  if (deduct > 0) { fields.paid = plain(own + deduct); fields.depositApplied = plain(deduct); }
  else if (fields.depositApplied === undefined) return { doc };
  else { delete fields.depositApplied; if (own > 0) fields.paid = plain(own); else delete fields.paid; }
  await db.execute(sql`UPDATE legacy_owner_documents SET fields=${JSON.stringify(fields)}::jsonb WHERE id=${doc.id}::uuid AND status='draft'`);
  return { doc: { ...doc, fields } };
}

// ---- Reports ----------------------------------------------------------------------

// Quotes sent and accepted, and money booked (accepted quotes), invoiced (invoices sent,
// less voided ones) and paid (every payment received, part payments included) in a
// stretch of time. Nothing is created: a table not set up yet counts as nothing.
export async function quoteMoney(db, { start, end }) {
  const s = new Date(start).toISOString(), e = new Date(end).toISOString();
  const present = async table => { try { return Boolean((await db.execute(sql`SELECT to_regclass(${`public.${table}`}::text) IS NOT NULL AS present`)).rows[0]?.present); } catch { return false; } };
  const n = async query => { try { return Number((await db.execute(query)).rows[0]?.n || 0); } catch { return 0; } };
  const [docs, acceptances, invoices, payments] = await Promise.all(['legacy_owner_documents', 'legacy_quote_acceptances', 'legacy_invoices', 'legacy_invoice_payments'].map(present));
  return {
    quotesSent: docs ? await n(sql`SELECT count(*)::int AS n FROM legacy_owner_documents WHERE kind='quote' AND NOT (fields ? 'revises') AND delivered_at >= ${s}::timestamptz AND delivered_at < ${e}::timestamptz`) : 0,
    quotesAccepted: acceptances ? await n(sql`SELECT count(DISTINCT root)::int AS n FROM legacy_quote_acceptances WHERE status IN ('active','superseded') AND revision=1 AND accepted_at >= ${s}::timestamptz AND accepted_at < ${e}::timestamptz`) : 0,
    bookedCents: acceptances ? await n(sql`SELECT COALESCE(sum(total_cents),0)::bigint AS n FROM legacy_quote_acceptances WHERE status='active' AND accepted_at >= ${s}::timestamptz AND accepted_at < ${e}::timestamptz`) : 0,
    invoicedCents: invoices && docs ? await n(sql`SELECT COALESCE(sum(i.amount_cents),0)::bigint AS n FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.status <> 'void' AND d.delivered_at >= ${s}::timestamptz AND d.delivered_at < ${e}::timestamptz`) : 0,
    paidCents: (payments ? await n(sql`SELECT COALESCE(sum(amount_cents),0)::bigint AS n FROM legacy_invoice_payments WHERE method <> 'credit' AND paid_at >= ${s}::timestamptz AND paid_at < ${e}::timestamptz`) : 0)
      + (invoices ? await n(payments ? sql`SELECT COALESCE(sum(i.amount_cents),0)::bigint AS n FROM legacy_invoices i WHERE i.status='paid' AND i.paid_at >= ${s}::timestamptz AND i.paid_at < ${e}::timestamptz AND NOT EXISTS (SELECT 1 FROM legacy_invoice_payments p WHERE p.document=i.document)` : sql`SELECT COALESCE(sum(amount_cents),0)::bigint AS n FROM legacy_invoices WHERE status='paid' AND paid_at >= ${s}::timestamptz AND paid_at < ${e}::timestamptz`) : 0),
  };
}

// One line for the daily update; empty when nothing happened.
export function quoteMoneyLine(figures, label) {
  if (!figures || !(figures.quotesSent || figures.quotesAccepted || figures.bookedCents || figures.invoicedCents || figures.paidCents)) return '';
  return `Quotes and money ${label}: ${plural(figures.quotesSent, 'quote')} sent, ${figures.quotesAccepted} accepted; ${money(figures.bookedCents)} booked, ${money(figures.invoicedCents)} invoiced, ${money(figures.paidCents)} paid.`;
}

// ---- The engine -------------------------------------------------------------------

export function createQuoteWork({ getDb, mail, env = process.env, now = Date.now, documents, dispatcher = null, stripeFetch = fetch } = {}) {
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= ensureQuoteWorkSchema(db()).catch(error => { ready = null; throw error; });
  const rows = async (query, on = db()) => (await on.execute(query)).rows;
  const one = async (query, on) => (await rows(query, on))[0] || null;
  const owners = ownerRecipients({ getDb, env, now });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const workspace = () => `${origin()}/owner/#s-quote-work`;
  const log = (root, action, detail = null) => db().execute(sql`INSERT INTO legacy_quote_events(root,action,detail) VALUES (${root}::uuid,${action},${detail})`).catch(() => {});
  const getDoc = id => UUID.test(String(id || '')) ? one(sql`SELECT * FROM legacy_owner_documents WHERE id=${id}::uuid`) : null;
  const quoteName = doc => `${doc.reference ? `Quote ${doc.reference}` : 'Your quote'}${doc.fields?.subject || doc.title ? ` (${doc.fields?.subject || doc.title})` : ''}`;
  const customerName = doc => doc.fields?.client?.name || doc.fields?.client?.company || doc.recipient || 'the customer';
  const rootOf = doc => (UUID.test(String(doc?.fields?.revises || '')) ? doc.fields.revises : doc.id);
  const tellOwner = async (subject, body) => { try { const to = await owners(); if (to.length) await mail({ to: to.length === 1 ? to[0] : to, subject, body }); return true; } catch { return false; } };

  const acceptanceFor = quote => one(sql`SELECT * FROM legacy_quote_acceptances WHERE quote=${quote}::uuid`);
  const activeFor = root => one(sql`SELECT * FROM legacy_quote_acceptances WHERE root=${root}::uuid AND status IN ('active','awaiting_honour') ORDER BY revision DESC, accepted_at DESC LIMIT 1`);
  const linksFor = (root, on) => rows(sql`SELECT l.*, d.status AS doc_status, d.version AS doc_version, d.reference AS doc_reference, d.title AS doc_title, d.items AS doc_items, d.fields AS doc_fields, i.status AS invoice_status, i.amount_cents, i.paid_cents, j.job_id, j.status AS job_status, j.scheduled_at FROM legacy_quote_links l LEFT JOIN legacy_owner_documents d ON d.id=l.target AND l.kind IN ('invoice','deposit','difference') LEFT JOIN legacy_invoices i ON i.document=l.target AND l.kind IN ('invoice','deposit','difference') LEFT JOIN legacy_jobs j ON j.id=l.target AND l.kind='job' WHERE l.root=${root}::uuid ORDER BY l.created_at, l.plan_key`, on);

  const invoiceArgs = (doc, { title, content, items, taxCents = 0 }) => ({ kind: 'invoice', title: title.slice(0, 160), content, recipient: doc.recipient || '', items, fields: { ...(doc.fields?.client ? { client: doc.fields.client } : {}), subject: String(doc.fields?.subject || doc.title || '').slice(0, 200), ...(taxCents > 0 ? { tax: plain(taxCents) } : {}) } });
  const draftInvoice = async (callId, doc, parts) => {
    const saved = await documents.saveDraft(callId, invoiceArgs(doc, parts), { notify: false });
    if (saved.status !== 200 || !saved.id) throw Object.assign(new Error(saved.body?.response || 'An invoice draft could not be saved.'), { status: 400 });
    return saved.id;
  };

  // Jobs for each visit, and the invoices and deposit the acceptance calls for.
  async function draftWork(acc, doc) {
    const billing = await readBilling(db());
    const ref = doc.reference || 'Q';
    const subject = String(doc.fields?.subject || doc.title || 'the work');
    const made = { jobs: [], invoices: [], deposit: null };
    for (let visit = 1; visit <= acc.visits; visit++) {
      const already = await madeThisRound(acc, 'job', `visit-${visit}`);
      if (already) { const job = await one(sql`SELECT job_id FROM legacy_jobs WHERE id=${already.target}::uuid`); made.jobs.push({ id: already.target, jobId: job?.job_id || '' }); continue; }
      let jobId = `${ref}-${acc.visits > 1 ? `V${visit}` : 'JOB'}${acc.round > 1 ? `-R${acc.round}` : ''}`;
      if (await one(sql`SELECT 1 FROM legacy_jobs WHERE job_id=${jobId}`)) jobId = `${jobId}-${randomUUID().slice(0, 4)}`;
      const id = randomUUID();
      const notes = [`From ${quoteName(doc)}${acc.visits > 1 ? `, visit ${visit} of ${acc.visits}` : ''}, ${acc.pricing === 'time_and_materials' ? 'time and materials' : 'fixed price'}.`, ...acc.lines.map(item => `- ${item.qty} x ${item.description}`)].join('\n').slice(0, 1000);
      await db().execute(sql`INSERT INTO legacy_jobs(id,job_id,customer_name,customer_email,address,service,notes,source,status) VALUES (${id}::uuid,${jobId},${customerName(doc).slice(0, 120)},${String(doc.recipient || '').toLowerCase()},${(doc.fields?.client?.address || []).join(', ').slice(0, 200)},${subject.slice(0, 120)},${notes},${`quote ${ref}`},'draft')`);
      await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${id}::uuid,'draft',${`from quote ${ref}`})`).catch(() => {});
      await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision,visit) VALUES (${acc.root}::uuid,'job',${id}::uuid,${`visit-${visit}`},${acc.revision},${visit}) ON CONFLICT DO NOTHING`);
      made.jobs.push({ id, jobId });
    }
    const plans = planInvoices(acc.lines, { billing: acc.billing, visits: acc.visits, subject });
    const taxes = splitTax(Number(acc.tax_cents || 0), plans);
    for (const [k, plan] of plans.entries()) {
      const already = await madeThisRound(acc, 'invoice', plan.key);
      if (already) { made.invoices.push({ id: already.target, label: plan.label, cents: plan.items.reduce((sum, item) => sum + lineCents(item), 0) + taxes[k] }); continue; }
      const id = await draftInvoice(`quote-${acc.id}-${acc.round}-${plan.key}`, doc, { title: `${plan.label} for ${quoteName(doc)}`, content: `${plan.label} for ${quoteName(doc)}, accepted ${indianaDay(new Date(acc.accepted_at || now()))}.`, items: plan.items, taxCents: taxes[k] });
      await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision,visit) VALUES (${acc.root}::uuid,'invoice',${id}::uuid,${plan.key},${acc.revision},${plan.visit || null}) ON CONFLICT DO NOTHING`);
      made.invoices.push({ id, label: plan.label, cents: plan.items.reduce((sum, item) => sum + lineCents(item), 0) + taxes[k] });
    }
    if (billing.deposit) {
      const cents = Math.min(acc.total_cents, billing.deposit.percent ? Math.round(acc.total_cents * billing.deposit.percent / 100) : billing.deposit.cents);
      const already = cents > 0 ? await madeThisRound(acc, 'deposit', 'deposit') : null;
      if (already) made.deposit = { id: already.target, cents };
      else if (cents > 0) {
        const id = await draftInvoice(`quote-${acc.id}-${acc.round}-deposit`, doc, { title: `Deposit for ${quoteName(doc)}`, content: `A deposit of ${money(cents)} on ${quoteName(doc)} (${money(acc.total_cents)}). It is taken off your final invoice.`, items: [{ description: `Deposit on ${doc.reference ? `quote ${doc.reference}` : 'your quote'}`, qty: '1', unit_price: plain(cents) }] });
        await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision) VALUES (${acc.root}::uuid,'deposit',${id}::uuid,'deposit',${acc.revision}) ON CONFLICT DO NOTHING`);
        made.deposit = { id, cents };
      }
    }
    return made;
  }

  // Sends an invoice draft the same way the review page's Approve does. A quote's last
  // invoice first takes off what was paid on its deposit, and is held back while a deposit
  // is still open, so the customer is never asked for the same money twice.
  async function send(documentId, { by = 'owner' } = {}) {
    await ensure();
    let doc = await getDoc(documentId);
    if (!doc || doc.kind !== 'invoice') return { ok: false, status: 404, error: 'That invoice draft was not found. Refresh your records.' };
    if (doc.status !== 'draft') return { ok: false, status: 409, error: `${doc.title} is ${doc.status === 'sent' ? 'already sent' : doc.status}.` };
    const link = await one(sql`SELECT * FROM legacy_quote_links WHERE target=${doc.id}::uuid AND kind IN ('invoice','deposit','difference')`);
    // The deposit check and deduction run inside delivery itself (quoteInvoiceGate), so the
    // review page's Approve and this Send ask for the same balance.
    const refused = await documents.deliverDraft(doc.id, doc.version, {});
    if (refused) {
      let error = 'The invoice could not be sent.';
      try { error = (await refused.json()).error || error; } catch { /* keep the plain message */ }
      return { ok: false, status: refused.status, error };
    }
    if (link) await log(link.root, 'sent', `${doc.id}:${by}`);
    const sent = await getDoc(doc.id);
    return { ok: true, text: `Sent ${sent.reference || sent.title} to ${sent.recipient}.${sent.fields?.paid ? ` It takes off the ${money(Math.round(Number(sent.fields.paid) * 100))} deposit already paid.` : ''}` };
  }

  async function ownerCard(acc, doc, made, sent) {
    const ref = doc.reference || 'quote';
    const lines = [
      `${customerName(doc)} ${acc.accepted_by === 'customer' ? 'accepted' : 'is marked as having accepted'} ${quoteName(doc)} for ${money(acc.total_cents)}${acc.accepted_by === 'customer' ? `, signing as ${acc.signer}` : ` (you, by ${acc.via})`}.`,
      acc.selection?.choice ? `Option chosen: ${acc.selection.choice}.` : '',
      acc.selection?.extras?.length ? `Extras ticked: ${acc.selection.extras.join(', ')}.` : '',
      acc.expired ? 'The quote had passed its valid-through date; you chose to honour it.' : '',
      '',
      'Drafted for you, nothing sent unless your billing setting says so:',
      ...made.jobs.map(job => `- Job ${job.jobId}: a draft. Schedule it in your workspace to put it on the board.`),
      ...made.invoices.map(invoice => `- ${invoice.label}: ${money(invoice.cents)}, a draft.`),
      ...(made.deposit ? [`- Deposit request: ${money(made.deposit.cents)}, a draft.`] : []),
      ...(sent.length ? ['', ...sent] : []),
      '',
      `Schedule the job, review, send, edit or discard the drafts: ${workspace()}`,
    ].filter((line, index, all) => line !== '' || (all[index - 1] !== '' && index > 0));
    await tellOwner(`Accepted: ${ref} ${money(acc.total_cents)}, ${customerName(doc)}`, lines.join('\n'));
  }

  // Accept a quote. by: 'customer' | 'owner'; via: 'link' | 'workspace' | 'phone' | 'email'.
  async function accept(quoteId, { by, via, signer = '', selection = {}, honour = false } = {}) {
    await ensure();
    const doc = await getDoc(quoteId);
    if (!doc || doc.kind !== 'quote') return { ok: false, status: 404, error: 'That quote was not found. Refresh your records.' };
    if (!['sent', 'signed'].includes(doc.status)) return { ok: false, status: 409, error: `${doc.title} has not been sent to the customer yet${doc.status === 'draft' ? '; send it first' : ` (it is ${doc.status})`}, so it cannot be accepted.` };
    const existing = await acceptanceFor(doc.id);
    // An acceptance whose drafting failed part way is finished now, from where it stopped.
    if (existing && existing.status === 'active' && !existing.drafted_at) {
      const claimed = await claimDrafting(existing.id);
      if (claimed) return finishSafely(claimed, doc, { resuming: true });
    }
    if (existing && existing.status !== 'reopened') return { ok: true, already: true, acceptance: existing, status: existing.status, text: `${quoteName(doc)} was already accepted ${existing.accepted_by === 'customer' ? `by ${existing.signer || 'the customer'}` : 'by you'}${existing.status === 'awaiting_honour' ? ' after its date and waits for you to honour it' : ''}. Nothing new was made.` };
    const picked = selectLines(doc.items, selection);
    if (picked.error) return { ok: false, status: 400, error: picked.error, options: picked.options };
    const root = rootOf(doc);
    // A newer version already accepted stands: an older version's sign-off link cannot roll
    // the job and invoices back to the older price.
    const newer = await newerAcceptedRevision(db(), doc);
    if (newer) return { ok: false, status: 409, newer, error: `Revision ${newer} of ${quoteName(doc)} was already accepted, so this older version cannot be accepted. Nothing was changed.` };
    const expired = Boolean(doc.fields?.until) && String(doc.fields.until) < indianaDay(new Date(now()));
    if (expired && !honour && by === 'owner') return { ok: false, status: 409, needsHonour: true, error: `${quoteName(doc)} was valid through ${doc.fields.until}. Honour the old price, or send an updated quote instead.` };
    const status = expired && !honour ? 'awaiting_honour' : 'active';
    const fields = doc.fields || {};
    const taxCents = acceptedTaxCents(doc, picked.totalCents);
    const values = { lines: picked.lines, tax: taxCents, total: picked.totalCents + taxCents, pricing: fields.pricing || 'fixed', billing: fields.billing || 'end', visits: Number(fields.visits) || 1, revision: Number(fields.revision) || 1, selection: { choice: picked.choice, optional: picked.optional, extras: picked.extras } };
    let acc;
    if (existing) {
      acc = await one(sql`UPDATE legacy_quote_acceptances SET round=round+1, accepted_by=${by}, via=${via}, signer=${bounded(signer, 120)}, selection=${JSON.stringify(values.selection)}::jsonb, lines=${JSON.stringify(values.lines)}::jsonb, total_cents=${values.total}, tax_cents=${values.tax}, status=${status}, expired=${expired}, accepted_at=now(), updated_at=now(), drafted_at=NULL WHERE id=${existing.id}::uuid AND status='reopened' RETURNING *`);
      if (!acc) return accept(quoteId, { by, via, signer, selection, honour });
    } else {
      acc = await one(sql`INSERT INTO legacy_quote_acceptances(id,quote,root,revision,accepted_by,via,signer,selection,lines,total_cents,tax_cents,pricing,billing,visits,status,expired,drafted_at) VALUES (${randomUUID()}::uuid,${doc.id}::uuid,${root}::uuid,${values.revision},${by},${via},${bounded(signer, 120)},${JSON.stringify(values.selection)}::jsonb,${JSON.stringify(values.lines)}::jsonb,${values.total},${values.tax},${values.pricing},${values.billing},${values.visits},${status},${expired},NULL) ON CONFLICT (quote) DO NOTHING RETURNING *`);
      // The customer and the owner pressed at the same moment: the first one counts.
      if (!acc) return accept(quoteId, { by, via, signer, selection, honour });
    }
    await log(root, status === 'active' ? 'accepted' : 'accepted_after_expiry', `${by}:${via}:r${values.revision}`);
    if (status === 'awaiting_honour') {
      await tellOwner(`Accepted after its date: ${doc.reference || 'quote'}, ${customerName(doc)}`, `${customerName(doc)} accepted ${quoteName(doc)} for ${money(values.total)}, but it was valid only through ${fields.until}.\n\nNothing has been drafted yet. In your workspace, Honour the old price to draft the job and invoice, or Send an updated price to draft a revised quote for them to approve.\n\n${workspace()}`);
      return { ok: true, status, acceptance: acc, text: `Recorded. ${quoteName(doc)} was valid through ${fields.until}, so ${by === 'customer' ? 'the owner will confirm the price with you' : 'it waits for you to honour it'}.` };
    }
    return finishSafely(acc, doc);
  }

  // Drafting that fails part way leaves the acceptance claimable at once, so the next
  // accept (the customer pressing again, or the owner) finishes it from where it stopped.
  async function finishSafely(acc, doc, options = {}) {
    try { return await finishAcceptance(acc, doc, options); }
    catch (error) {
      await db().execute(sql`UPDATE legacy_quote_acceptances SET updated_at='epoch' WHERE id=${acc.id}::uuid AND drafted_at IS NULL`).catch(() => {});
      throw error;
    }
  }
  // Only one caller resumes a half-drafted acceptance: the one whose update lands. One that
  // is still being drafted (touched in the last two minutes) is left to the request doing it.
  const claimDrafting = id => one(sql`UPDATE legacy_quote_acceptances SET updated_at=now() WHERE id=${id}::uuid AND status='active' AND drafted_at IS NULL AND updated_at < now() - interval '2 minutes' RETURNING *`);
  // A link already made for this round (a resumed acceptance does not draft it twice).
  const madeThisRound = (acc, kind, planKey) => one(sql`SELECT target FROM legacy_quote_links WHERE root=${acc.root}::uuid AND kind=${kind} AND plan_key=${planKey} AND revision=${acc.revision} AND created_at >= ${new Date(acc.accepted_at || now()).toISOString()}::timestamptz LIMIT 1`);

  async function finishAcceptance(acc, doc, { resuming = false } = {}) {
    // An updated price replaces an expired acceptance still waiting to be honoured, so the
    // old one cannot be honoured later and draft a second set of work.
    await db().execute(sql`UPDATE legacy_quote_acceptances SET status='superseded', updated_at=now() WHERE root=${acc.root}::uuid AND id<>${acc.id}::uuid AND status='awaiting_honour'`);
    let previous = acc.revision > 1 ? await one(sql`SELECT * FROM legacy_quote_acceptances WHERE root=${acc.root}::uuid AND id<>${acc.id}::uuid AND status='active' AND revision < ${acc.revision} ORDER BY revision DESC LIMIT 1`) : null;
    // Resuming a revision whose drafting stopped part way: the version it replaced was
    // already marked superseded by the first try.
    // An acceptance that was only waiting to be honoured (never drafted) is not one of these.
    if (!previous && resuming && acc.revision > 1) previous = await one(sql`SELECT * FROM legacy_quote_acceptances WHERE root=${acc.root}::uuid AND id<>${acc.id}::uuid AND status='superseded' AND drafted_at IS NOT NULL AND revision < ${acc.revision} AND updated_at >= ${new Date(acc.accepted_at || now()).toISOString()}::timestamptz ORDER BY revision DESC LIMIT 1`);
    let made, revised = null;
    if (previous) {
      await db().execute(sql`UPDATE legacy_quote_acceptances SET status='superseded', updated_at=now() WHERE id=${previous.id}::uuid AND status='active'`);
      revised = await followRevision(previous, acc, doc);
      made = { jobs: [], invoices: revised.drafted, deposit: null };
    } else made = await draftWork(acc, doc);
    // Everything is drafted: a later accept no longer resumes it.
    await db().execute(sql`UPDATE legacy_quote_acceptances SET drafted_at=now(), updated_at=now() WHERE id=${acc.id}::uuid`);
    // What the owner's billing setting sends by itself.
    const billing = await readBilling(db());
    const sent = [];
    if (!previous) {
      if (made.deposit && billing.autoSend.deposit) { const result = await send(made.deposit.id, { by: 'billing setting' }); sent.push(result.ok ? `The deposit request went to ${doc.recipient}, as your billing setting says.` : `The deposit request was not sent: ${result.error}`); }
      if (billing.bill === 'acceptance' && billing.autoSend.invoices) for (const invoice of made.invoices) { const result = await send(invoice.id, { by: 'billing setting' }); sent.push(result.ok ? `${invoice.label} went to ${doc.recipient}, as your billing setting says.` : `${invoice.label} was not sent: ${result.error}`); }
      await ownerCard(acc, doc, made, sent);
    } else {
      await tellOwner(`Accepted revision: ${doc.reference || 'quote'} ${money(acc.total_cents)}, ${customerName(doc)}`, [`${customerName(doc)} accepted revision ${acc.revision} of ${quoteName(doc)}: ${money(acc.total_cents)} (was ${money(previous.total_cents)}).`, '', ...revised.notes, '', `Review it in your workspace: ${workspace()}`].join('\n'));
    }
    return { ok: true, status: 'active', acceptance: acc, drafted: made, sent, text: previous ? `Revision ${acc.revision} of ${quoteName(doc)} is accepted. ${revised.notes.join(' ')}` : `${quoteName(doc)} is accepted for ${money(acc.total_cents)}. Drafted: ${[plural(made.jobs.length, 'job'), plural(made.invoices.length, 'invoice'), made.deposit ? 'a deposit request' : ''].filter(Boolean).join(', ')}. Nothing went to the customer${sent.length ? ' except as your billing setting says' : ''}.` };
  }

  // A revision was accepted: jobs and drafts follow the newest version; anything already
  // sent stays as it was, and the difference is drafted or offered as a credit.
  async function followRevision(previous, acc, doc) {
    const notes = [], drafted = [];
    const links = await linksFor(acc.root);
    const jobs = links.filter(link => link.kind === 'job' && link.job_status && !['cancelled'].includes(link.job_status));
    for (const job of jobs) await db().execute(sql`UPDATE legacy_jobs SET notes=${[`From ${quoteName(doc)}, revision ${acc.revision}.`, ...acc.lines.map(item => `- ${item.qty} x ${item.description}`)].join('\n').slice(0, 1000)},updated_at=now() WHERE id=${job.target}::uuid`);
    if (acc.visits > jobs.length) {
      for (let visit = jobs.length + 1; visit <= acc.visits; visit++) {
        const id = randomUUID(), jobId = `${doc.reference || 'Q'}-V${visit}-${randomUUID().slice(0, 4)}`;
        await db().execute(sql`INSERT INTO legacy_jobs(id,job_id,customer_name,customer_email,service,notes,source,status) VALUES (${id}::uuid,${jobId},${customerName(doc).slice(0, 120)},${String(doc.recipient || '').toLowerCase()},${String(doc.fields?.subject || doc.title).slice(0, 120)},${`Added by revision ${acc.revision} of ${quoteName(doc)}.`},${`quote ${doc.reference || ''}`},'draft')`);
        await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision,visit) VALUES (${acc.root}::uuid,'job',${id}::uuid,${`visit-${visit}`},${acc.revision},${visit})`);
        notes.push(`Job ${jobId} was drafted for the added visit.`);
      }
    } else if (acc.visits < jobs.length) notes.push(`The revision has ${acc.visits} visits and ${jobs.length} jobs exist; discard the ones no longer needed in your workspace.`);
    const plans = planInvoices(acc.lines, { billing: acc.billing, visits: acc.visits, subject: String(doc.fields?.subject || doc.title) });
    const taxes = splitTax(Number(acc.tax_cents || 0), plans);
    const invoices = links.filter(link => link.kind === 'invoice');
    // Extra work billed on an invoice stays on it; only the quote's own lines follow the revision.
    const extrasOn = async target => (await rows(sql`SELECT description, qty, unit_price FROM legacy_job_extras WHERE billed_on=${target}::uuid ORDER BY created_at`)).map(extra => ({ description: `Extra: ${extra.description}`.slice(0, 200), qty: extra.qty, unit_price: extra.unit_price }));
    const taxOf = fields => Math.round(Number(fields?.tax || 0) * 100);
    for (const [k, plan] of plans.entries()) {
      const cents = plan.items.reduce((sum, item) => sum + lineCents(item), 0) + taxes[k];
      const held = invoices.find(link => link.plan_key === plan.key);
      if (held && held.doc_status === 'draft') {
        const extras = await extrasOn(held.target);
        const fields = { ...(held.doc_fields || {}) };
        if (taxes[k] > 0) fields.tax = plain(taxes[k]); else delete fields.tax;
        await db().execute(sql`UPDATE legacy_owner_documents SET items=${JSON.stringify([...plan.items, ...extras])}::jsonb, fields=${JSON.stringify(fields)}::jsonb, version=version+1 WHERE id=${held.target}::uuid AND status='draft'`);
        notes.push(`The draft ${plan.label.toLowerCase()} now matches the revision (${money(cents)}${extras.length ? ', plus the extra work already on it' : ''}).`);
      } else if (held && ['sent', 'signed'].includes(held.doc_status)) {
        // What this part of the quote has been billed so far: the sent invoice's own lines and
        // tax (not extra work), less any credit given on it, plus differences already sent.
        // A later revision then drafts or credits only what is still different.
        const extraCents = (await extrasOn(held.target)).reduce((sum, item) => sum + lineCents(item), 0);
        const credited = Number((await one(sql`SELECT COALESCE(sum(amount_cents),0)::bigint AS n FROM legacy_invoice_payments WHERE document=${held.target}::uuid AND method='credit'`))?.n || 0);
        const diffs = links.filter(link => link.kind === 'difference' && link.plan_key === plan.key);
        const sentDiffs = diffs.filter(link => ['sent', 'signed'].includes(link.doc_status) && link.invoice_status !== 'void').reduce((sum, link) => sum + itemsTotalCents(link.doc_items || []) + taxOf(link.doc_fields), 0);
        const billed = itemsTotalCents(held.doc_items || []) - extraCents + taxOf(held.doc_fields) - credited + sentDiffs;
        const delta = cents - billed;
        const drafts = diffs.filter(link => link.doc_status === 'draft');
        const diffItems = [{ description: `Change to ${doc.reference ? `quote ${doc.reference}` : 'the quote'}, revision ${acc.revision}`, qty: '1', unit_price: plain(Math.max(delta, 0)) }];
        for (const extra of drafts.slice(delta > 0 ? 1 : 0)) await db().execute(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${extra.target}::uuid AND status='draft'`);
        if (delta > 0 && drafts.length) {
          await db().execute(sql`UPDATE legacy_owner_documents SET items=${JSON.stringify(diffItems)}::jsonb, version=version+1 WHERE id=${drafts[0].target}::uuid AND status='draft'`);
          drafted.push({ id: drafts[0].target, label: `Difference invoice (${money(delta)})`, cents: delta });
          notes.push(`${held.doc_reference || 'The invoice'} was already sent, so it stays as it is; the draft invoice for the difference now asks for ${money(delta)}.`);
        } else if (delta > 0) {
          const id = await draftInvoice(`quote-${acc.id}-diff-${plan.key}`, doc, { title: `Change to ${quoteName(doc)}`, content: `The difference between revision ${acc.revision} of ${quoteName(doc)} and what was already billed.`, items: diffItems });
          await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision) VALUES (${acc.root}::uuid,'difference',${id}::uuid,${plan.key},${acc.revision}) ON CONFLICT DO NOTHING`);
          drafted.push({ id, label: `Difference invoice (${money(delta)})`, cents: delta });
          notes.push(`${held.doc_reference || 'The invoice'} was already sent, so it stays as it is; a ${money(delta)} invoice for the difference is drafted.`);
        } else if (delta < 0) {
          notes.push(`${held.doc_reference || 'The invoice'} was already sent for ${money(-delta)} more than the revision; give the customer a ${money(-delta)} credit on it from your workspace.`);
        }
        // The credit due on this invoice as of this revision (none when it is billed right).
        await log(acc.root, 'credit_due', `${held.target}:${Math.max(-delta, 0)}`);
      } else if (!held) {
        const id = await draftInvoice(`quote-${acc.id}-r${acc.revision}-${plan.key}`, doc, { title: `${plan.label} for ${quoteName(doc)}`, content: `${plan.label} for ${quoteName(doc)}, revision ${acc.revision}.`, items: plan.items, taxCents: taxes[k] });
        await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key,revision,visit) VALUES (${acc.root}::uuid,'invoice',${id}::uuid,${plan.key},${acc.revision},${plan.visit || null}) ON CONFLICT DO NOTHING`);
        drafted.push({ id, label: plan.label, cents });
      }
    }
    for (const held of invoices.filter(link => !plans.some(plan => plan.key === link.plan_key))) {
      if (held.doc_status === 'draft') { await db().execute(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${held.target}::uuid AND status='draft'`); notes.push(`A draft invoice the revision no longer needs was discarded.`); }
      else notes.push(`${held.doc_reference || 'An invoice'} was already sent and the revision no longer has it; void it from your workspace if it should not be paid.`);
    }
    return { notes, drafted };
  }

  // The owner honours a quote the customer accepted after its date.
  async function honour(quoteId) {
    await ensure();
    const acc = await acceptanceFor(quoteId);
    if (!acc || acc.status !== 'awaiting_honour') return { ok: false, status: 409, error: 'That acceptance is not waiting for you to honour it.' };
    const updated = await one(sql`UPDATE legacy_quote_acceptances SET status='active', updated_at=now() WHERE id=${acc.id}::uuid AND status='awaiting_honour' RETURNING *`);
    if (!updated) return { ok: true, already: true, text: 'It was already honoured.' };
    await log(acc.root, 'honoured');
    return finishSafely(updated, await getDoc(quoteId));
  }

  // A change after acceptance (or an updated price for an expired quote): a new quote
  // that revises the first, drafted for the owner to edit and send.
  async function changeOrder(quoteId) {
    await ensure();
    const doc = await getDoc(quoteId);
    if (!doc || doc.kind !== 'quote') return { ok: false, status: 404, error: 'That quote was not found.' };
    const root = rootOf(doc);
    const latest = await one(sql`SELECT COALESCE(max(revision),1) AS n FROM legacy_quote_acceptances WHERE root=${root}::uuid`);
    const drafts = await one(sql`SELECT COALESCE(max((fields->>'revision')::int),1) AS n FROM legacy_owner_documents WHERE kind='quote' AND (id=${root}::uuid OR fields->>'revises'=${String(root)})`);
    const revision = Math.max(Number(latest?.n || 1), Number(drafts?.n || 1)) + 1;
    const fields = { ...(doc.fields || {}), revises: String(root), revision };
    delete fields.until;
    const saved = await documents.saveDraft(`quote-${root}-revision-${revision}`, { kind: 'quote', title: `${String(doc.title).replace(/\s*\(revision \d+\)$/, '')} (revision ${revision})`.slice(0, 160), content: doc.content, recipient: doc.recipient, items: doc.items, fields }, { notify: true });
    if (saved.status !== 200 || !saved.id) return { ok: false, status: saved.status, error: saved.body?.response || 'The revised quote could not be drafted.' };
    await log(root, 'revision_drafted', `${saved.id}:r${revision}`);
    return { ok: true, id: saved.id, text: `Revision ${revision} of ${quoteName(doc)} is drafted, and its review link is in your email. Change the price or lines there and send it; the customer approves it on its own sign-off link.` };
  }

  // Undo an acceptance. Untouched drafts go; a scheduled job is cancelled only with
  // confirm; anything sent stays and is listed for the owner.
  async function reopen(quoteId, { confirm = false } = {}) {
    await ensure();
    const acc = await acceptanceFor(quoteId);
    if (!acc || !['active', 'awaiting_honour'].includes(acc.status)) return { ok: true, already: true, text: 'That quote is not accepted, so there is nothing to undo.' };
    const links = (await linksFor(acc.root)).filter(link => link.revision <= acc.revision);
    const scheduled = links.filter(link => link.kind === 'job' && link.job_status && !['draft', 'cancelled', 'done'].includes(link.job_status));
    if (scheduled.length && !confirm) return { ok: false, status: 409, needsConfirm: true, error: `${scheduled.map(link => link.job_id).join(', ')} ${scheduled.length === 1 ? 'is' : 'are'} already scheduled. Reopening cancels ${scheduled.length === 1 ? 'it' : 'them'} and takes ${scheduled.length === 1 ? 'it' : 'them'} off the board. Press Reopen again to confirm.` };
    const said = [];
    await db().transaction(async tx => {
      for (const link of links) {
        if (link.kind === 'job') {
          if (link.job_status === 'draft' || (link.job_status && !['cancelled', 'done'].includes(link.job_status))) {
            await tx.execute(sql`UPDATE legacy_jobs SET status='cancelled',updated_at=now() WHERE id=${link.target}::uuid`);
            await tx.execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${link.target}::uuid,'cancelled','quote reopened by the owner')`);
            if (link.job_status !== 'draft') said.push(`${link.job_id} was cancelled and taken off the board.`);
          } else if (link.job_status === 'done') said.push(`${link.job_id} is done and stays recorded.`);
        } else if (link.doc_status === 'draft') {
          if (Number(link.doc_version) > 1) said.push(`${link.doc_title} was edited, so it was kept as a draft.`);
          else await tx.execute(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${link.target}::uuid AND status='draft' AND version=1`);
        } else if (['sent', 'signed', 'sending'].includes(link.doc_status)) said.push(`${link.doc_reference || link.doc_title} was already sent and stays ${link.invoice_status === 'paid' ? 'paid' : 'open'}; void it or credit it if it should not stand.`);
      }
      await tx.execute(sql`UPDATE legacy_quote_acceptances SET status='reopened', updated_at=now() WHERE id=${acc.id}::uuid`);
      await tx.execute(sql`DELETE FROM legacy_quote_links WHERE root=${acc.root}::uuid AND revision=${acc.revision} AND kind IN ('job','invoice','deposit','difference') AND target IN (SELECT target FROM legacy_quote_links l LEFT JOIN legacy_owner_documents d ON d.id=l.target LEFT JOIN legacy_jobs j ON j.id=l.target WHERE l.root=${acc.root}::uuid AND (d.status='cancelled' OR j.status='cancelled'))`);
    });
    await log(acc.root, 'reopened', said.join(' ') || null);
    const doc = await getDoc(quoteId);
    return { ok: true, text: `Reopened ${quoteName(doc)}: it is no longer accepted, and the drafts nobody had touched were discarded.${said.length ? ' ' + said.join(' ') : ''}` };
  }

  // A draft job goes on the board: it gets its day and time and goes to the dispatcher,
  // exactly as a job made any other way.
  async function schedule(jobUuid, { at, minutes } = {}) {
    await ensure();
    const when = new Date(at);
    if (!at || Number.isNaN(when.getTime())) return { ok: false, status: 400, error: 'Pick the day and time for the job.' };
    const job = await one(sql`UPDATE legacy_jobs SET status='scheduled', scheduled_at=${when.toISOString()}::timestamptz, updated_at=now() WHERE id=${jobUuid}::uuid AND status='draft' RETURNING *`);
    if (!job) return { ok: false, status: 409, error: 'That job is not a draft any more. Refresh your records.' };
    await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${job.id}::uuid,'scheduled','scheduled by the owner from an accepted quote')`).catch(() => {});
    let asked = false;
    if (dispatcher?.onJobCreated) { try { asked = Boolean((await dispatcher.onJobCreated(job.id, { duration_minutes: minutes }))?.asked); } catch { /* the job is scheduled either way */ } }
    return { ok: true, text: `${job.job_id} is scheduled for ${when.toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (Indiana time).${asked ? ' The dispatcher emailed you who to send.' : ' Assign a technician on the dispatch board.'}` };
  }

  async function discard(kind, id) {
    await ensure();
    if (kind === 'job') {
      const job = await one(sql`UPDATE legacy_jobs SET status='cancelled', updated_at=now() WHERE id=${id}::uuid AND status='draft' RETURNING job_id`);
      if (!job) return { ok: false, status: 409, error: 'Only a draft job can be discarded here; a scheduled job is cancelled from Jobs.' };
      await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${id}::uuid,'cancelled','draft discarded by the owner')`).catch(() => {});
      return { ok: true, text: `Discarded the draft job ${job.job_id}.` };
    }
    const doc = await one(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${id}::uuid AND status='draft' RETURNING title`);
    if (!doc) return { ok: false, status: 409, error: 'Only a draft can be discarded. A sent invoice is voided from Invoices.' };
    return { ok: true, text: `Discarded the draft ${doc.title}.` };
  }

  // ---- Extra work found on the job ----------------------------------------------------

  const jobRoot = async jobUuid => one(sql`SELECT l.root, l.visit, a.pricing, a.billing, a.id AS acceptance FROM legacy_quote_links l JOIN legacy_quote_acceptances a ON a.root=l.root AND a.status='active' WHERE l.kind='job' AND l.target=${jobUuid}::uuid ORDER BY a.revision DESC LIMIT 1`);

  async function addExtra(jobUuid, { description, qty = '1', unitPrice, by = 'owner' } = {}) {
    await ensure();
    const job = await one(sql`SELECT id, job_id, status FROM legacy_jobs WHERE id=${jobUuid}::uuid`);
    if (!job) return { ok: false, status: 404, error: 'That job was not found.' };
    if (job.status === 'cancelled') return { ok: false, status: 409, error: 'This job was cancelled, so no work can be added to it.' };
    const item = { description: bounded(String(description || ''), 200), qty: String(qty || '1').trim(), unit_price: String(unitPrice ?? '').trim() };
    if (!item.description || !/^\d{1,6}(\.\d{1,2})?$/.test(item.qty) || !/^\d{1,6}(\.\d{1,2})?$/.test(item.unit_price) || lineCents(item) <= 0) return { ok: false, status: 400, error: 'Say what the extra work is, how many and the price for each, like 1 and 150.' };
    const linked = await jobRoot(job.id);
    // On a fixed price, extra work the technician finds waits for the owner; on time and
    // materials, what was used is the bill.
    const status = by === 'owner' || linked?.pricing === 'time_and_materials' ? 'approved' : 'pending';
    const id = randomUUID();
    await db().execute(sql`INSERT INTO legacy_job_extras(id,job,description,qty,unit_price,added_by,status,decided_at) VALUES (${id}::uuid,${job.id}::uuid,${item.description},${item.qty},${item.unit_price},${by},${status},${status === 'approved' ? sql`now()` : null})`);
    if (status === 'approved') await billExtras(job.id);
    else await tellOwner(`Extra work found on ${job.job_id}: ${money(lineCents(item))}`, `${by === 'technician' ? 'The technician' : 'Someone'} added extra work to ${job.job_id}: ${item.qty} x ${item.description} at ${money(Math.round(Number(item.unit_price) * 100))} each (${money(lineCents(item))}).\n\nThe job is a fixed price, so it is not billed until you approve it. Approve or decline it in your workspace: ${workspace()}`);
    return { ok: true, id, status, text: status === 'approved' ? `Added ${item.description} (${money(lineCents(item))}) to ${job.job_id}${linked ? '; it goes on the job\'s invoice' : ''}.` : `Added ${item.description} (${money(lineCents(item))}) to ${job.job_id}. It is a fixed-price job, so the owner approves it before it is billed.` };
  }

  async function decideExtra(extraId, approve) {
    await ensure();
    const extra = await one(sql`UPDATE legacy_job_extras SET status=${approve ? 'approved' : 'declined'}, decided_at=now() WHERE id=${extraId}::uuid AND status='pending' RETURNING *`);
    if (!extra) return { ok: false, status: 409, error: 'That extra was already decided. Refresh your records.' };
    if (approve) await billExtras(extra.job);
    return { ok: true, text: approve ? `Approved ${extra.description}; it goes on the job's invoice.` : `Declined ${extra.description}; it will not be billed.` };
  }

  // Approved extras that are not on an invoice yet go on the job's draft invoice, or, when
  // that invoice was already sent, on a new draft invoice of their own.
  async function billExtras(jobUuid) {
    const linked = await jobRoot(jobUuid);
    if (!linked) return null;
    const extras = await rows(sql`SELECT * FROM legacy_job_extras WHERE job=${jobUuid}::uuid AND status='approved' AND billed_on IS NULL ORDER BY created_at`);
    if (!extras.length) return null;
    const invoices = await rows(sql`SELECT l.target, l.plan_key, l.visit, d.status, d.items, d.version FROM legacy_quote_links l JOIN legacy_owner_documents d ON d.id=l.target WHERE l.root=${linked.root}::uuid AND l.kind='invoice' ORDER BY l.created_at, l.plan_key`);
    const target = invoices.find(row => linked.billing === 'visit' && row.visit === linked.visit) || invoices[invoices.length - 1];
    const ids = extras.map(extra => extra.id);
    const linesOf = list => list.map(extra => ({ description: `Extra: ${extra.description}`.slice(0, 200), qty: extra.qty, unit_price: extra.unit_price }));
    // The job's draft invoice takes the extras only while it is still a draft: the extras are
    // claimed and the invoice changed in one step, or neither happens.
    if (target && target.status === 'draft') {
      let billed = null;
      try {
        await db().transaction(async tx => {
          const claimed = (await tx.execute(sql`UPDATE legacy_job_extras SET billed_on=${target.target}::uuid WHERE id IN ${ids} AND billed_on IS NULL RETURNING *`)).rows;
          if (!claimed.length) { billed = 'none'; return; }
          const changed = (await tx.execute(sql`UPDATE legacy_owner_documents SET items=COALESCE(items,'[]'::jsonb) || ${JSON.stringify(linesOf(claimed))}::jsonb, version=version+1 WHERE id=${target.target}::uuid AND status='draft' RETURNING id`)).rows;
          // The invoice left draft (it is being sent): undo the claim and bill them separately.
          if (!changed.length) throw Object.assign(new Error('invoice no longer a draft'), { notDraft: true });
          billed = target.target;
        });
      } catch (error) { if (!error?.notDraft) throw error; }
      if (billed === 'none') return null;
      if (billed) return billed;
    }
    const doc = await getDoc((await one(sql`SELECT quote FROM legacy_quote_acceptances WHERE id=${linked.acceptance}::uuid`)).quote);
    const billedOn = await draftInvoice(`extras-${jobUuid}-${extras[0].id}`, doc, { title: `Extra work for ${quoteName(doc)}`, content: `Extra work found on the job for ${quoteName(doc)}.`, items: linesOf(extras) });
    const claimed = (await db().execute(sql`UPDATE legacy_job_extras SET billed_on=${billedOn}::uuid WHERE id IN ${ids} AND billed_on IS NULL RETURNING *`)).rows;
    // Another request billed them meanwhile. The same request makes the same draft, so the
    // draft is cancelled only when no extra at all is billed on it.
    if (!claimed.length) { await db().execute(sql`UPDATE legacy_owner_documents SET status='cancelled' WHERE id=${billedOn}::uuid AND status='draft' AND NOT EXISTS (SELECT 1 FROM legacy_job_extras WHERE billed_on=${billedOn}::uuid)`); return null; }
    // Some went elsewhere: the draft lists only the extras billed on it.
    if (claimed.length < ids.length) {
      const mine = await rows(sql`SELECT * FROM legacy_job_extras WHERE billed_on=${billedOn}::uuid ORDER BY created_at`);
      await db().execute(sql`UPDATE legacy_owner_documents SET items=${JSON.stringify(linesOf(mine))}::jsonb, version=version+1 WHERE id=${billedOn}::uuid AND status='draft'`);
    }
    await db().execute(sql`INSERT INTO legacy_quote_links(root,kind,target,plan_key) VALUES (${linked.root}::uuid,'difference',${billedOn}::uuid,'extras') ON CONFLICT DO NOTHING`);
    return billedOn;
  }

  // ---- A job is done --------------------------------------------------------------

  // With "invoices go out by themselves when the job is done", the job's invoice is sent:
  // per visit, that visit's; otherwise all of the quote's invoices once every visit is done.
  async function jobDone(jobUuid) {
    await ensure();
    const linked = await jobRoot(jobUuid);
    if (!linked) return { ok: true, sent: [] };
    const billing = await readBilling(db());
    if (billing.bill !== 'completion' || !billing.autoSend.invoices) return { ok: true, sent: [] };
    const links = await linksFor(linked.root);
    const jobs = links.filter(link => link.kind === 'job' && link.job_status !== 'cancelled');
    const due = links.filter(link => link.kind === 'invoice' && link.doc_status === 'draft' && (linked.billing === 'visit' ? link.visit === linked.visit : jobs.every(job => job.job_status === 'done')));
    const sent = [];
    for (const invoice of due) { const result = await send(invoice.target, { by: 'billing setting' }); sent.push(result.ok ? result.text : `${invoice.doc_title} was not sent: ${result.error}`); }
    if (sent.length) await tellOwner(`Job done: ${sent.length === 1 ? 'its invoice' : 'its invoices'}`, [...sent, '', 'Your billing setting sends invoices when a job is done.', workspace()].join('\n'));
    return { ok: true, sent };
  }

  // ---- What the workspace shows --------------------------------------------------------

  async function list() {
    await ensure();
    const accepted = await rows(sql`SELECT a.*, d.reference, d.title, d.recipient, d.fields FROM legacy_quote_acceptances a JOIN legacy_owner_documents d ON d.id=a.quote WHERE a.status IN ('active','awaiting_honour') ORDER BY a.accepted_at DESC LIMIT 100`);
    const out = [];
    for (const acc of accepted) {
      const links = await linksFor(acc.root);
      const extras = await rows(sql`SELECT e.id, e.description, e.qty, e.unit_price, e.added_by, e.status, j.job_id FROM legacy_job_extras e JOIN legacy_jobs j ON j.id=e.job WHERE e.job IN (SELECT target FROM legacy_quote_links WHERE root=${acc.root}::uuid AND kind='job') ORDER BY e.created_at`);
      // The newest credit offer on each sent invoice, less any credit given on it since.
      const offers = new Map();
      for (const row of await rows(sql`SELECT detail, created_at FROM legacy_quote_events WHERE root=${acc.root}::uuid AND action='credit_due' ORDER BY id`)) { const [document, cents] = String(row.detail).split(':'); offers.set(document, { cents: Number(cents), at: row.created_at }); }
      const credits = [];
      for (const [document, offer] of offers) {
        const given = Number((await one(sql`SELECT COALESCE(sum(amount_cents),0)::bigint AS n FROM legacy_invoice_payments WHERE document=${document}::uuid AND method='credit' AND paid_at >= ${offer.at}::timestamptz`))?.n || 0);
        if (offer.cents - given > 0) credits.push({ document, cents: offer.cents - given });
      }
      out.push({
        quote: acc.quote, root: acc.root, reference: acc.reference || '', title: acc.title, customer: acc.fields?.client?.name || acc.fields?.client?.company || acc.recipient || '', recipient: acc.recipient || '',
        revision: acc.revision, status: acc.status, acceptedBy: acc.accepted_by, via: acc.via, signer: acc.signer, acceptedAt: acc.accepted_at, expired: acc.expired, validThrough: acc.fields?.until || null,
        totalCents: Number(acc.total_cents), choice: acc.selection?.choice || null, extrasChosen: acc.selection?.extras || [], pricing: acc.pricing, billing: acc.billing, visits: acc.visits,
        jobs: links.filter(link => link.kind === 'job').map(link => ({ id: link.target, jobId: link.job_id, status: link.job_status, scheduledAt: link.scheduled_at, visit: link.visit })),
        invoices: links.filter(link => link.kind !== 'job').map(link => ({ id: link.target, kind: link.kind, label: link.doc_title, reference: link.doc_reference, status: link.doc_status, invoiceStatus: link.invoice_status || null, visit: link.visit, amountCents: link.amount_cents === null ? itemsTotalCents(link.doc_items || []) : Number(link.amount_cents), paidCents: Number(link.paid_cents || 0) })),
        extras: extras.map(extra => ({ id: extra.id, jobId: extra.job_id, description: extra.description, cents: lineCents(extra), addedBy: extra.added_by, status: extra.status })),
        credits,
      });
    }
    return out;
  }

  // What came in since Monday, Indiana time, for the money line in the workspace.
  async function paidThisWeek() {
    const at = new Date(now()).toISOString();
    const monday = (await one(sql`SELECT date_trunc('week', ${at}::timestamptz AT TIME ZONE 'America/Indiana/Indianapolis') AT TIME ZONE 'America/Indiana/Indianapolis' AS at`)).at;
    return (await quoteMoney(db(), { start: monday, end: new Date(now() + 1000).toISOString() })).paidCents;
  }

  // The owner workspace's endpoint: GET lists accepted quotes and the billing sentence;
  // POST takes one action.
  const handler = ({ requireOwner }) => async request => {
    try {
      if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      await ensure();
      if (request.method === 'GET') { const billing = await readBilling(db()); return json({ accepted: await list(), billing, sentence: billingSentence(billing), paidThisWeekCents: await paidThisWeek() }); }
      let input;
      try { input = await request.json(); } catch { return json({ error: 'The request could not be read. Refresh and try again.' }, 400); }
      const action = String(input?.action || ''), id = String(input?.id || '');
      const answer = result => json(result.ok ? { ok: true, text: result.text, ...(result.already ? { already: true } : {}) } : { error: result.error, ...(result.needsConfirm ? { needsConfirm: true } : {}), ...(result.needsHonour ? { needsHonour: true } : {}), ...(result.options ? { options: result.options } : {}) }, result.ok ? 200 : result.status || 400);
      if (action === 'billing') {
        const parsed = parseBilling(input?.words, await readBilling(db()));
        if (!parsed.understood.length) return json({ error: `I could not tell what to change from "${bounded(String(input?.words || ''), 200)}". Try words like: "Take a 25% deposit", "Bill when the quote is accepted", "Send my invoices when a job is done", or "Don't send anything automatically".`, sentence: billingSentence(await readBilling(db())) }, 400);
        await writeBilling(db(), parsed.setting);
        return json({ ok: true, text: `Saved: ${parsed.understood.join('; ')}. ${parsed.sentence}`, sentence: parsed.sentence, billing: parsed.setting });
      }
      if (['accept', 'honour', 'revise', 'reopen'].includes(action) && !UUID.test(id)) return json({ error: 'That quote was not found.' }, 404);
      if (action === 'accept') return answer(await accept(id, { by: 'owner', via: 'workspace', selection: input?.selection || {}, honour: input?.honour === true }));
      if (action === 'honour') return answer(await honour(id));
      if (action === 'revise') return answer(await changeOrder(id));
      if (action === 'reopen') return answer(await reopen(id, { confirm: input?.confirm === true }));
      if (!UUID.test(id)) return json({ error: 'That item was not found.' }, 404);
      if (action === 'schedule') return answer(await schedule(id, { at: input?.at, minutes: input?.minutes }));
      if (action === 'send') return answer(await send(id));
      if (action === 'discard') return answer(await discard(input?.kind === 'job' ? 'job' : 'document', id));
      if (action === 'extra') return answer(await addExtra(id, { description: input?.description, qty: input?.qty, unitPrice: input?.unitPrice, by: 'owner' }));
      if (action === 'approve-extra' || action === 'decline-extra') return answer(await decideExtra(id, action === 'approve-extra'));
      if (action === 'payment' || action === 'credit') return answer(await recordPayment(db(), { document: id, cents: Math.round(Number(input?.amount) * 100), method: action === 'credit' ? 'credit' : String(input?.method || 'cash'), note: input?.note, env, stripeFetch }));
      return json({ error: 'That action is not one this page offers. Refresh and try again.' }, 400);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : status === 400 && error?.message ? error.message : 'That could not be done just now. Nothing was changed; try again.' }, status);
    }
  };

  return { ensure, accept, honour, changeOrder, reopen, schedule, send, discard, addExtra, decideExtra, jobDone, list, report: range => quoteMoney(db(), range), handler, recordPayment: input => recordPayment(db(), { env, stripeFetch, ...input }) };
}
