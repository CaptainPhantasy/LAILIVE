import { z } from 'zod';
import { normalizeDocument, InputError } from './contract.js';
import { renderStationery } from './layout.js';
import { emailPage, summaryTable, button, esc, bodyBlocks, themeOf } from './email.js';
import { brandColors, brandLogoUrl, contactLines, fileStem, signerOf } from '../brand.js';

// Owner documents (quote, invoice, letter, field report, Board memo) are stored
// as a dictated record plus the kit's own fields. This module is the one place
// that turns a stored owner document into the Legacy AI kit contract and renders
// it on the v2 stationery, so the review download, the customer copy and the
// signed copy are always the same page.

// The kit fields an owner document may carry beyond its title, dictated content,
// customer email and line items. Every field is optional: a draft dictated with
// only a title and text still renders, and the review page fills the rest in.
const text = max => z.string().trim().max(max);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.');
const money = z.preprocess(value => value === undefined || value === null || value === '' ? undefined : String(value),
  z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Use a plain amount like 250 or 19.99.').optional());
export const documentFieldsSchema = z.object({
  client: z.object({
    name: text(120).optional(),
    company: text(160).optional(),
    address: z.array(text(160).min(1)).max(4).optional(),
  }).strict().optional(),
  subject: text(200).optional(),
  intro: text(4000).optional(),
  sections: z.array(z.object({ heading: text(160).optional(), body: z.array(text(4000).min(1)).min(1).max(20) }).strict()).max(20).optional(),
  terms: z.array(text(600).min(1)).max(10).optional(),
  next_step: text(600).optional(),
  payment: text(600).optional(),
  until: isoDate.optional(),
  tax: money,
  paid: money,
  // The part of paid that is a quote's deposit, put there at sending (lib/quote-work.js), so a
  // payment the owner entered stays apart from it. Not printed on its own.
  depositApplied: money,
  credit: money,
  salutation: text(160).optional(),
  signoff: z.object({ closing: text(60).optional(), name: text(120).optional(), role: text(160).optional() }).strict().optional(),
  // How an accepted quote turns into work (lib/quote-work.js): a fixed price or time and
  // materials, how many visits, and whether it is billed once at the end, per visit or per
  // stage. A change to an accepted quote is a new quote that revises the first one.
  pricing: z.enum(['fixed', 'time_and_materials']).optional(),
  visits: z.preprocess(value => value === undefined || value === null || value === '' ? undefined : Number(value), z.number().int().min(1).max(20).optional()),
  billing: z.enum(['end', 'visit', 'stage']).optional(),
  revises: z.string().regex(/^[0-9a-f-]{36}$/).optional(),
  revision: z.number().int().min(2).max(99).optional(),
}).strict();

export const OWNER_KINDS = ['field_report', 'quote', 'invoice', 'letter', 'board_request'];
export const KIND_LABELS = { quote: 'quote', invoice: 'invoice', letter: 'letter', field_report: 'field report', board_request: 'Board memo' };

// Legacy AI's own signature, as the kit's sample letter and blank letter carry it.
export const OWNER_SIGNOFF = { closing: 'Sincerely,', name: 'Douglas Talley', role: 'Founder, Legacy AI' };

// The stationery is tenant-scoped: it belongs to Legacy AI and no other company
// may inherit it (tenants/legacy-ai/templates/README.md).
export const usesLegacyStationery = (env = process.env) => (env.TENANT_SLUG || 'legacy-ai') === 'legacy-ai';

const paragraphs = value => String(value ?? '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
const plainAmount = value => value === undefined || value === null || value === '' ? undefined : String(value);

// Lay out a Board memo: the question is the intro, each Markdown heading of
// the analysis starts a section, and each line of text is a paragraph.
export function boardMemoLayout(content) {
  // Markdown marks never print. A code span keeps its contents exactly; bold, then
  // single-mark emphasis (also inside a word, as in *pay*ing) lose their marks, while
  // bare snake_case and spaced maths such as 2 * 3 stay as written.
  const clean = line => {
    const spans = [];
    let text = line.replace(/`([^`]*)`/g, (_, code) => `\u0000${spans.push(code) - 1}\u0000`);
    text = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/^\s*[-*]\s+/, '- ');
    text = text.replace(/(^|[^*\\])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, '$1$2');
    text = text.replace(/(^|[^\w])_(?=[^\s_])(.*?[^\s_])_(?!\w)/g, '$1$2');
    return text.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]).trim();
  };
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  let intro = '';
  const sections = [];
  let current = null;
  let inQuestion = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^question:$/i.test(line)) { inQuestion = true; continue; }
    if (/^board analysis:$/i.test(line)) { inQuestion = false; continue; }
    if (inQuestion) { intro = intro ? `${intro} ${clean(line)}` : clean(line); continue; }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      // The report's own title ("YOUR BOARD REPORT") is the page title already.
      if (heading[1].length === 1) continue;
      current = { heading: clean(heading[2]).slice(0, 160), body: [] };
      sections.push(current);
      continue;
    }
    if (!current) { current = { body: [] }; sections.push(current); }
    if (current.body.length < 20) current.body.push(clean(line).slice(0, 4000));
    else current.body[19] = `${current.body[19]} ${clean(line)}`.slice(0, 4000);
  }
  return { intro, sections: sections.filter(section => section.body.length).slice(0, 20).map(section => section.heading ? section : { body: section.body }) };
}

// An invoice's default next step is how to pay it, never a sign-off. Once
// Stripe is set up, approval puts the invoice's own pay link in its payment
// line (lib/stripe-payments.js paymentLine), so the step points to it; with
// the owner's own payment wording it points to that; with neither it asks the
// customer to reply to arrange payment.
export const invoiceNextStep = payment => {
  const line = String(payment || '');
  if (/^Pay online by card: https:\/\//.test(line)) return 'Pay online by card with the link under How to pay, or with the Pay button in the email this invoice came with.';
  if (line.trim()) return 'Pay the amount due by the due date, as shown under How to pay.';
  return 'Pay the amount due by the due date. Reply to the email this invoice came with to arrange payment.';
};

// Map a stored owner document to the kit's JSON contract.
//   issued   YYYY-MM-DD issue date
//   due      YYYY-MM-DD invoice due date (Net 7 from the register)
//   status   'draft' marks the page as a review copy
const lineCents = item => Math.round(Number(item.qty || 0) * Math.round(Number(item.unit_price || 0) * 100));
const dollars = cents => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// The parts of a quote: lines always included, options (one is chosen; lines sharing a
// choice name form one option) and optional extras. `priced` is what the PDF's total
// covers: the included lines and the first option.
export function quoteOffer(items) {
  const lines = (Array.isArray(items) ? items : []).filter(item => item && typeof item === 'object');
  const options = [...new Set(lines.filter(item => item.choice && !item.optional).map(item => String(item.choice)))];
  const extras = lines.map((item, index) => ({ item, index })).filter(({ item }) => item.optional);
  const included = lines.filter(item => !item.choice && !item.optional);
  const mixed = options.length > 0 || extras.length > 0;
  const priced = [...included, ...lines.filter(item => options[0] && item.choice === options[0] && !item.optional)];
  const optionCents = name => lines.filter(item => item.choice === name && !item.optional).reduce((sum, item) => sum + lineCents(item), 0);
  const section = {
    heading: 'Your choices',
    body: [
      ...(options.length > 1 ? [`Choose one option. The total above includes ${options[0]}.`, ...options.map(name => `${name}: ${lines.filter(item => item.choice === name && !item.optional).map(item => item.description).join(', ')} (${dollars(optionCents(name))})`)] : []),
      ...(extras.length ? [`Optional extras, added only if you tick them: ${extras.map(({ item }) => `${item.description} (${dollars(lineCents(item))})`).join('; ')}.`] : []),
      'Pick on the sign-off page; your total follows what you choose.',
    ],
  };
  return { options, extras, included, priced, mixed, section, optionCents };
}

// `brand` is the client company the document is from (lib/brand.js); left out, it is Legacy AI's.
export function ownerDocumentToKit(doc, { issued, due, brand } = {}) {
  const signer = brand ? { closing: 'Sincerely,', ...signerOf(brand) } : OWNER_SIGNOFF;
  const fields = doc.fields && typeof doc.fields === 'object' ? doc.fields : {};
  const kind = doc.kind;
  const allItems = (Array.isArray(doc.items) ? doc.items : []).filter(item => item && typeof item === 'object');
  // A quote with options or optional extras prices what is included plus its first option;
  // the other options and the extras are listed below the table with their prices, and the
  // customer picks on the sign-off page.
  const offer = kind === 'quote' ? quoteOffer(allItems) : null;
  const items = (offer?.mixed ? offer.priced : allItems).map(item => ({
    description: String(item.description ?? ''),
    ...(item.detail || item.choice ? { detail: [item.choice, item.detail].filter(Boolean).map(String).join(': ') } : {}),
    qty: String(item.qty ?? ''),
    ...(item.unit ? { unit: String(item.unit) } : {}),
    unit_price: String(item.unit_price ?? ''),
  }));
  const body = paragraphs(doc.content);
  // A Board memo's analysis arrives as Markdown; its headings become the
  // memo's sections and its marks are dropped, so none of them print raw.
  const memo = kind === 'board_request' && !fields.intro && !fields.sections ? boardMemoLayout(doc.content) : null;
  // The dictated text is the document's body unless the owner supplied the kit's
  // structured intro and sections; then the structured fields lead.
  const intro = memo ? memo.intro : fields.intro ?? (fields.sections ? '' : body[0] || '');
  const sections = [...(memo ? memo.sections : fields.sections ?? (fields.intro ? (body.length ? [{ body }] : []) : (body.length > 1 ? [{ body: body.slice(1) }] : []))), ...(offer?.mixed ? [offer.section] : [])];
  const recipient = String(doc.recipient || '').trim();
  const client = {
    name: fields.client?.name || '',
    company: fields.client?.company || '',
    address: fields.client?.address || [],
  };
  // A customer named only by email still has a "Prepared for" line.
  // A Board memo is written for the owner; any other document names its customer.
  if (!client.name && !client.company && kind === 'board_request') { client.name = signer.name; client.company = brand ? (brand.signer?.name ? brand.name : '') : 'Legacy AI'; }
  if (!client.name && !client.company) client.name = recipient || 'Customer to be confirmed';
  const reference = doc.reference ? String(doc.reference) : '';
  const base = {
    date: issued,
    client,
    subject: fields.subject || String(doc.title || ''),
    intro,
    sections: sections.map(section => ({ heading: section.heading || '', body: section.body })),
    next_step: fields.next_step || '',
  };
  const financial = (kind === 'quote' || kind === 'invoice') && items.length;
  if (financial) {
    const isInvoice = kind === 'invoice';
    return {
      kind,
      reference: reference || 'Draft',
      ...base,
      currency: 'USD',
      items,
      // Owner instruction recorded in the phone prompt: no service tax unless the
      // owner enters an amount on the review page.
      tax: plainAmount(fields.tax) ?? '0.00',
      ...(isInvoice && fields.paid !== undefined ? { paid: plainAmount(fields.paid) } : {}),
      ...(isInvoice && fields.credit !== undefined ? { credit: plainAmount(fields.credit) } : {}),
      ...(isInvoice && fields.payment ? { payment: fields.payment } : {}),
      until: isInvoice ? (due || fields.until || '') : (fields.until || ''),
      terms: fields.terms ?? (isInvoice ? ['Payment is due within 7 days of the invoice date.'] : []),
      next_step: base.next_step || (kind === 'quote'
        ? 'To approve this quote, open the sign-off link in the email it came with and type your name.'
        : invoiceNextStep(fields.payment)),
      ...(fields.signoff ? { signoff: fields.signoff } : {}),
    };
  }
  if (kind === 'letter') {
    const firstName = (fields.client?.name || '').split(/\s+/)[0];
    return {
      kind: 'letter',
      ...(reference ? { reference } : {}),
      ...base,
      subject: fields.subject || String(doc.title || ''),
      salutation: fields.salutation || (firstName ? `Dear ${firstName},` : ''),
      signoff: { ...signer, ...(fields.signoff || {}) },
    };
  }
  const titles = { field_report: 'Field report', board_request: 'Board memo', quote: 'Quote', invoice: 'Invoice' };
  return {
    kind: 'brief',
    title: titles[kind] || 'Project brief',
    ...(reference ? { reference } : {}),
    ...base,
    ...(fields.signoff ? { signoff: fields.signoff } : {}),
  };
}

// The amount a quote or invoice asks the customer for, in cents, from the same
// arithmetic the PDF prints: an invoice's "Amount due" (items plus tax, less
// paid and credit, never below zero), a quote's "Quote total". The registered
// invoice and every notice that states an amount use this one figure.
// Undefined for a document with no priced lines (its PDF prints no total).
export function ownerDocumentAmountCents(doc, { issued } = {}) {
  if (!doc || !['quote', 'invoice'].includes(doc.kind)) return undefined;
  const kit = ownerDocumentToKit(doc, { issued: issued || new Date().toISOString().slice(0, 10) });
  if (!kit.items?.length) return undefined;
  const { figures } = normalizeDocument(kit);
  return Number((doc.kind === 'invoice' ? figures.due : figures.total) / 10000n);
}

// An amount in cents written the way the PDF prints it: "$1,250.00".
export const formatCents = cents => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// How a client company's brand reaches the page (lib/brand.js holds what each part means).
export const stationeryBrand = brand => {
  if (!brand) return undefined;
  const lines = contactLines(brand);
  return { name: brand.name, colors: brandColors(brand), logo: brand.logo?.bytes ? brand.logo : null, footer: { website: lines.website || brand.name, contact: [lines.email, lines.phone].filter(Boolean).join('    ·    '), place: lines.place } };
};
export const emailTheme = (brand, origin) => {
  if (!brand) return null;
  const url = brandLogoUrl(brand, origin);
  return themeOf({ name: brand.name, colors: brandColors(brand), logo: url ? { url, width: brand.logo.width, height: brand.logo.height } : null, contact: contactLines(brand) });
};

// Render a stored owner document on the company's stationery: Legacy AI's own, or a client's.
//   acceptance  lines describing the customer's typed signature, for signed copies
export async function renderOwnerDocument(doc, { issued, due, draft = false, acceptance, brand } = {}) {
  const kit = ownerDocumentToKit(doc, { issued, due, brand });
  const data = normalizeDocument(kit);
  if (acceptance) data.acceptance = acceptance;
  const pdf = await renderStationery(data, { labelText: draft ? 'Draft for review' : '', brand: stationeryBrand(brand) });
  return { pdf, data };
}

export { InputError };

// The customer's delivery email for an approved document: the document's own
// summary in the stationery's system, the PDF attached, a download link and the
// sign-off link. Returns the plain-text body, the HTML page and the subject.
export function customerDocumentEmail({ doc, data, pdfUrl, signoffUrl, origin, payUrl, brand }) {
  const theme = emailTheme(brand, origin) || undefined, signer = brand ? signerOf(brand) : { name: 'Douglas Talley', role: 'Founder, Legacy AI' };
  const pay = /^https:\/\//.test(String(payUrl || '')) ? String(payUrl) : '';
  const kindLabel = KIND_LABELS[doc.kind] || 'document';
  const reference = doc.reference ? ` ${doc.reference}` : '';
  const total = data.totals?.length ? data.totals[data.totals.length - 1] : null;
  const name = (doc.fields?.client?.name || '').split(/\s+/)[0];
  const subjectLine = data.subject || doc.title;
  const subject = `${capitalize(kindLabel)}${reference} from ${brand ? brand.name : 'Legacy AI'}: ${subjectLine}`;
  const summary = [
    [capitalize(kindLabel), (doc.reference || '').trim()],
    ['Issued', data.date],
    ...(data.until ? [[doc.kind === 'quote' ? 'Valid through' : 'Payment due', data.until]] : []),
    // What was already paid or credited shows above the amount due, as the PDF prints it.
    ...(data.totals || []).filter(row => ['Invoice total', 'Credit applied', 'Payment received'].includes(row.label)).map(row => [row.label, row.amount]),
    ...(total ? [[`${total.label}${data.currency ? ` (${data.currency})` : ''}`, total.amount]] : []),
  ];
  // A letter's subject is a sentence of its own; other documents are named by their title.
  const named = String(subjectLine).trim().replace(/[.!?]+$/, '');
  const opening = doc.kind === 'letter' ? 'Here is our letter. The PDF is attached.' : `Here is your ${kindLabel} for ${named}. The PDF is attached.`;
  const nextStep = data.next_step || '';
  const signoffLine = `Sign off on this ${kindLabel} (type your name to accept):`;
  // The document's own words travel in the email too, for reading on a phone.
  // The email carries the same wording the PDF prints: its intro and sections.
  const text = [data.intro, ...(data.sections || []).flatMap(section => [section.heading, ...section.body])].filter(Boolean).join('\n\n').trim()
    || String(doc.content ?? '').replace(/\r\n/g, '\n').trim();
  const body = [
    name ? `Hi ${name},` : 'Hello,',
    opening,
    summary.filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`).join('\n'),
    text,
    nextStep,
    pay ? `Pay this invoice online by card:\n${pay}` : '',
    `Download the PDF:\n${pdfUrl}`,
    signoffUrl ? `${signoffLine}\n${signoffUrl}` : '',
    brand ? [signer.name, signer.role].filter(Boolean).join('\n') : 'Douglas Talley\nLegacy AI',
  ].filter(Boolean).join('\n\n');
  const content = [
    `<p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1D2822">${esc(name ? `Hi ${name},` : 'Hello,')}</p>`,
    `<p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1D2822">${esc(opening)}</p>`,
    summaryTable(summary, theme),
    text ? `<div style="margin:0 0 6px 0;padding:14px 16px;background:#F7F8F5;border-left:3px solid ${theme ? theme.accent : '#244337'}">${bodyBlocks(text, theme)}</div>` : '',
    nextStep ? `<p style="margin:0 0 18px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1D2822">${esc(nextStep)}</p>` : '',
    pay ? button(`Pay ${total ? total.amount : 'this invoice'} online`, pay, { theme }) : '',
    // On an invoice, paying is the step; its sign-off link stays available but is never the main button.
    signoffUrl ? button(doc.kind === 'quote' ? 'Approve this quote' : `Sign off on this ${kindLabel}`, signoffUrl, { secondary: Boolean(pay) || doc.kind === 'invoice', theme }) : '',
    button('Download the PDF', pdfUrl, { secondary: Boolean(signoffUrl || pay), theme }),
    `<p style="margin:18px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1D2822"><b>${esc(signer.name)}</b>${signer.role ? `<br><span style="font-size:13px;color:#4C5C51">${esc(signer.role)}</span>` : ''}</p>`,
  ].join('');
  const html = emailPage({ origin, theme, label: `${capitalize(kindLabel)}${reference}`, heading: subjectLine, content, preheader: opening });
  return { subject, body, html, filename: `${brand ? fileStem(brand) : 'Legacy-AI'}-${capitalize(kindLabel).replace(/\s+/g, '-')}${doc.reference ? `-${doc.reference}` : ''}.pdf` };
}
const capitalize = value => value.charAt(0).toUpperCase() + value.slice(1);

// A priced photo quote as a kit quote: the owner's quote text is the body and
// the owner's price is the single line it covers.
export function photoQuoteToKit(row, { issued, reference }) {
  const cents = Number(row.price_cents);
  const text = String(row.quote || '').replace(/\r\n/g, '\n').trim();
  // The quote's own first sentence names the work, shortened at a word.
  let headline = (text.split(/(?<=[.!?])\s|\n/)[0] || 'Quoted work').replace(/[.!?]+$/, '');
  if (headline.length > 90) headline = headline.slice(0, 90).replace(/\s+\S*$/, '');
  return {
    kind: 'quote',
    reference: reference || 'Draft',
    date: issued,
    client: { name: String(row.customer_email || '') || 'Customer to be confirmed' },
    subject: headline,
    intro: '',
    sections: [{ heading: '', body: text.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean) }],
    currency: 'USD',
    items: [{ description: headline, qty: '1', unit_price: (cents / 100).toFixed(2) }],
    tax: '0.00',
    next_step: 'To go ahead, or with any question, reply to the email this quote came with.',
  };
}
