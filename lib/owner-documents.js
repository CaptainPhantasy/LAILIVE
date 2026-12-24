import { ownerPinHash } from './owner-pin.js';
import { inVisit, readLink } from './administrator-visits.js';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { localParts, secretMatches } from './assistant.js';
import { signOwnerToken, readOwnerToken, verifyOwnerPin, documentPdf, pinDigits, canSendDraft, sendRefusal } from './owner-documents-core.js';
export { canSendDraft, sendRefusal, boardAnalysed } from './owner-documents-core.js';
import { readBounded } from './owner-login.js';
import { waitUntil } from '@vercel/functions';
import { ownerModeSwml, darlaNextGen, trustedOwnerNumbers } from './darla-owner-agent.js';
import { createServiceRunner, SERVICES, SERVICE_IDS } from './darla-services.js';
import { renderOwnerDocument, ownerDocumentToKit, documentFieldsSchema, customerDocumentEmail, ownerDocumentAmountCents, OWNER_KINDS, KIND_LABELS } from './stationery/owner-documents.js';
import { normalizeDocument } from './stationery/contract.js';
import { companyBrand, loadCompanyRecord, verifiedOwnerFacts } from './company-record.js';
import { brandColors, brandLogoUrl, fileStem, keptBrand, loadBrand, ownDeployment, replyDomain, signerOf } from './brand.js';
import { pageTitle } from './page-title.js';
import { ensureInvoiceSchema } from './invoices.js';
import { attachPaymentLink, paymentLine } from './stripe-payments.js';
import { draftItemsSchema, ensureQuoteInquiryRecord, itemsTotalCents, net7Due, nextReference, registerDraftInvoice } from './document-records.js';
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The review page posts an ordinary form. When the browser gets a refusal back, it
// sees a page that says what happened and leads back, not raw data.
async function formAnswer(request, response, back) {
  if (response.status < 400 || !/text\/html/.test(request.headers.get('accept') || '') || !/json/.test(response.headers.get('content-type') || '')) return response;
  const message = String((await response.clone().json().catch(() => ({})))?.error || 'That could not be done.');
  return new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${pageTitle('draft review')}</title><style>body{font:17px/1.5 Arial,Helvetica,sans-serif;color:#1D2822;max-width:640px;margin:0 auto;padding:32px 18px}h1{font:400 28px/1.2 Georgia,serif}a{display:inline-block;margin:6px 14px 0 0;font-weight:bold;color:#244337}</style><h1>That did not go through</h1><p>${esc(message)}</p><p><a href="${esc(back)}">Back to the review page</a><a href="/owner/">Your workspace</a></p></html>`, { status: response.status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" } });
}
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
// The top of the owner's document pages: Legacy AI's own lockup, or the client's logo and name.
const pageFace = brand => {
  if (!brand) return { name: 'Legacy AI LLC', color: '#244337', mark: '<img src="/brand/legacy-ai-lockup-email.png" alt="Legacy AI">', title: own => own };
  const logo = brand.logo?.version ? `<img src="${esc(new URL(brandLogoUrl(brand, 'https://x.invalid')).pathname)}?v=${esc(brand.logo.version)}" alt="${esc(brand.name)}" style="width:auto;height:auto;max-width:200px;max-height:64px">` : `<b>${esc(brand.name || 'Your company')}</b>`;
  return { name: brand.name || 'Your company', color: brandColors(brand).primary, mark: logo, title: (own, plain) => plain };
};
// JSONB does not preserve object key order, so compare line items by value.
const sameItems = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => ['description', 'detail', 'qty', 'unit', 'unit_price', 'choice', 'optional', 'stage'].every(key => String(item?.[key] ?? '') === String(right[index]?.[key] ?? '')));
// Key order is not preserved by JSONB either; compare details by canonical form.
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const sameFields = (left, right) => JSON.stringify(canonical(left && Object.keys(left).length ? left : null)) === JSON.stringify(canonical(right && Object.keys(right).length ? right : null));
// Line items as the review form submits them: parallel inputs per column.
// On a quote a line is included, one of several options (named by its option), or an
// optional extra the customer may tick; any line can also name a stage for billing in
// stages. An invoice's lines are plain.
const formItems = (form, kind = 'quote') => {
  const descriptions = form.getAll('item_description'), quantities = form.getAll('item_qty'), prices = form.getAll('item_unit_price');
  const details = form.getAll('item_detail'), units = form.getAll('item_unit'), kinds = form.getAll('item_kind'), groups = form.getAll('item_group');
  const zipped = descriptions.map((d, i) => {
    const line = { description: String(d ?? '').trim(), detail: String(details[i] ?? '').trim(), qty: String(quantities[i] ?? '').trim(), unit: String(units[i] ?? '').trim(), unit_price: String(prices[i] ?? '').trim() };
    if (kind !== 'quote') return line;
    const what = String(kinds[i] ?? 'included'), group = String(groups[i] ?? '').trim().slice(0, 60);
    if (what === 'choice') return { ...line, choice: group || 'Option' };
    if (what === 'optional') return { ...line, optional: true, ...(group ? { stage: group } : {}) };
    return group ? { ...line, stage: group } : line;
  }).filter(row => row.description !== '');
  return zipped.length ? draftItemsSchema.safeParse(zipped) : { success: true, data: [] };
};
// Document details from the review form. Edited content becomes the body, so a
// dictated intro and sections give way to the owner's reviewed text.
const formFields = (form, doc) => {
  const value = name => bounded(form.get(name), 4000).replace(/\r\n/g, '\n');
  const lines = name => value(name).split('\n').map(line => line.trim()).filter(Boolean);
  const candidate = {
    client: { name: value('f_client_name'), company: value('f_client_company'), address: lines('f_client_address') },
    subject: value('f_subject'), next_step: value('f_next_step'),
    // Terms, validity and tax print only on quotes and invoices, and only those
    // review pages show them, so other kinds never read them from a form.
    ...(doc.kind === 'quote' || doc.kind === 'invoice' ? { terms: lines('f_terms'), until: value('f_until'), tax: value('f_tax') } : {}),
    ...(doc.kind === 'quote' ? { pricing: value('f_pricing'), visits: value('f_visits'), billing: value('f_billing') } : {}),
    ...(doc.kind === 'invoice' ? { paid: value('f_paid'), credit: value('f_credit'), payment: value('f_payment') } : {}),
    ...(doc.kind === 'letter' ? { salutation: value('f_salutation'), signoff: { closing: value('f_signoff_closing'), name: value('f_signoff_name'), role: value('f_signoff_role') } } : {}),
  };
  if (doc.kind === 'invoice') delete candidate.until; // the register owns the due date
  // Stored details this page has no control for are kept as they are (a
  // dictated sign-off on a quote, for example); intro and sections follow the
  // wording and are handled by the caller.
  for (const [key, value] of Object.entries(doc.fields || {})) {
    if (!(key in candidate) && !['intro', 'sections'].includes(key)) candidate[key] = value;
  }
  return documentFieldsSchema.safeParse(dropBlankFields(candidate));
};
// An empty string, empty list or empty group means a detail was not given: the
// workspace form leaves its boxes empty, and the phone tool sends "" for what
// Douglas did not say (live line, 2026-12-24). Both drop them before checking.
function dropBlankFields(object) {
  return Object.fromEntries(Object.entries(object).map(([key, entry]) => [key, entry && typeof entry === 'object' && !Array.isArray(entry) ? dropBlankFields(entry) : entry]).filter(([, entry]) => entry !== '' && entry !== undefined && entry !== null && !(Array.isArray(entry) && !entry.length) && !(entry && typeof entry === 'object' && !Array.isArray(entry) && !Object.keys(entry).length)));
}
// The kit fields the phone tool may fill, as Douglas states them.
const DICTATION_FIELDS_SCHEMA = { type: 'object', description: 'Document details Douglas states. Omit any he did not say.', properties: {
  client: { type: 'object', properties: { name: { type: 'string' }, company: { type: 'string' }, address: { type: 'array', items: { type: 'string' } } } },
  subject: { type: 'string', description: 'Short line naming the work.' },
  terms: { type: 'array', items: { type: 'string' } },
  next_step: { type: 'string', description: 'What the customer should do next.' },
  until: { type: 'string', description: 'Quote valid-through date, YYYY-MM-DD.' },
  tax: { type: 'string' }, paid: { type: 'string' }, credit: { type: 'string' }, payment: { type: 'string', description: 'How the customer pays.' },
  salutation: { type: 'string' },
} };
const swml = text => json({ version: '1.0.0', sections: { main: [{ play: { url: `say:${text}` } }, { hangup: {} }] } });
export async function ensureOwnerDocumentSchema(database) {
  await database.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_documents (id uuid PRIMARY KEY, call_id text NOT NULL, kind text NOT NULL, title text NOT NULL, content text NOT NULL, recipient text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'draft', version integer NOT NULL DEFAULT 1, notified_to text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz)`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS notified_to text[] NOT NULL DEFAULT '{}'`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS items jsonb`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS reference text`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS brand jsonb`));
  // The Legacy AI kit's structured fields (client, subject, intro, sections,
  // terms, next step, tax and payments, letter salutation and sign-off).
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS fields jsonb`));
  await database.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_pin_attempts (call_id text PRIMARY KEY, attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())`));
  // scheme 1 counted every attempt; scheme 2 counts wrong attempts only. Old rows
  // keep their history but no longer count against the owner.
  await database.execute(sql.raw('ALTER TABLE legacy_owner_pin_attempts ADD COLUMN IF NOT EXISTS scheme integer NOT NULL DEFAULT 1'));
  await database.execute(sql.raw('ALTER TABLE legacy_owner_documents ENABLE ROW LEVEL SECURITY'));
  await database.execute(sql.raw('ALTER TABLE legacy_owner_pin_attempts ENABLE ROW LEVEL SECURITY'));
  // When each email Darla sends the owner about a draft actually went out
  // (review emails, including ones sent again on a retry; "Reply applied"
  // emails; notices), so a quoted Sent:/Date: line in his reply can be checked
  // against a real send time, not the time the draft was saved.
  await database.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_document_emails (document uuid NOT NULL, kind text NOT NULL, sent_at timestamptz NOT NULL DEFAULT now())`));
  await database.execute(sql.raw('CREATE INDEX IF NOT EXISTS legacy_owner_document_emails_document ON legacy_owner_document_emails (document)'));
  await database.execute(sql.raw('ALTER TABLE legacy_owner_document_emails ENABLE ROW LEVEL SECURITY'));
}
// Records that an email about this draft was just sent ('review', 'applied' or
// 'notice'). A record that cannot be written is not an error: without it a
// reply quoting that email's time is held, never sent.
export async function recordOwnerDocumentEmail(database, id, kind) {
  try { await database.execute(sql`INSERT INTO legacy_owner_document_emails(document,kind) VALUES (${id}::uuid,${kind})`); return true; } catch { return false; }
}
// A short, stable tag in owner notice subjects that names the draft, so an
// emailed reply can be matched to it without plus-addressing.
export const draftTag = (id, version = 1) => `[Draft ${String(id).slice(0, 8)} v${Number(version) || 1}]`;
// The review email's text. The email intake rebuilds it to check that what
// a reply quotes is this email and nothing he typed (owner-email-gate.js).
export const reviewNoticeBody = ({ kind, content, recipient, url, attachDraft, legacyStationery, intake }) => `Your ${(KIND_LABELS[kind] || kind.replaceAll('_', ' '))} was saved.${attachDraft ? ' The draft PDF on your letterhead is attached.' : (legacyStationery ? ' Some of its text cannot be printed on the letterhead yet; edit it on the review page.' : '')}\n\n${content}\n\nReview, edit, download PDF, or approve customer delivery:\n${url}\n\n${intake && canSendDraft({ kind, recipient, content }) ? `Reply APPROVE to email it to ${recipient}, or reply with the changes you want.` : 'Reply to this email to request an edit.'}\n\nNothing has been sent to a customer.${kind === 'board_request' && !/\nBoard analysis:\n/.test(content) ? '\nOpen the review link and choose Generate Board analysis.' : ''}`;
export function createOwnerDocumentHandler({ getDb, mail, env = process.env, now = Date.now, generateBoard, requireOwner, stripeFetch = fetch, background = waitUntil, services } = {}) {
  let serviceRunner = services;
  const runService = (id, text, options) => (serviceRunner ||= createServiceRunner({ getDb, mail, env, now }))(id, text, options);
  const PHONE_SERVICES = SERVICE_IDS.map(id => ({ id, when: SERVICES[id].when }));
  let ready;
  const db = () => getDb();
  const ensure = async () => ready ||= ensureOwnerDocumentSchema(db()).catch(error => { ready = null; throw error; });
  // The client company the documents are from, with its logo; undefined on Legacy AI's own.
  const brandFor = () => loadBrand({ getDb: db, env, withLogo: true });
  const stem = brand => brand ? fileStem(brand) : 'Legacy-AI';
  const ownerFor = async () => verifiedOwnerFacts(await loadCompanyRecord({ getDb: db, env }));
  const token = (payload, ttl) => signOwnerToken({ ...payload, exp: now() + ttl }, env.RECEPTIONIST_SESSION_SECRET);
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const documentUrl = (id, scope = 'review', visit = {}) => `${origin()}/api/frontdesk/document?token=${token({ id, scope, ...visit }, 7 * 86400000)}`;
  const signoffUrl = id => `${origin()}/api/frontdesk/signoff?token=${token({ id, scope: 'signoff' }, 30 * 86400000)}`;
  const getDocument = async id => (await db().execute(sql`SELECT * FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
  // Ask The Board about a saved Board question, store the memo on the draft and
  // email it to the owner. Used by the review page's button and, once the
  // owner-line changes are on, right after a Board question is dictated by phone.
  const boardMemo = async (doc, version) => {
    let analysis;
    try { analysis = bounded(await generateBoard(doc.content), 20000); } catch { return { error: 'Board analysis could not be generated. The question is preserved.', status: 502 }; }
    if (!analysis) return { error: 'Board analysis was empty. The question is preserved.', status: 502 };
    // The PDF renderer is Latin-1 only; replace unsupported characters
    // before storing so the memo can always be downloaded later.
    const memo = `Question:\n${doc.content}\n\nBoard analysis:\n${analysis}`.replace(/[^\x09\x0a\x0d\x20-\xff]/g, '?');
    try { documentPdf(doc.title, memo); } catch { return { error: 'Board analysis cannot be rendered as a PDF. Edit the question and try again.', status: 400 }; }
    const updated = await db().execute(sql`UPDATE legacy_owner_documents SET content=${memo},fields=CASE WHEN fields IS NULL THEN NULL ELSE nullif(fields - 'intro' - 'sections', '{}'::jsonb) END,version=version+1 WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
    if (!updated.rows.length) return { error: 'This review page is out of date. Reload the draft before continuing.', status: 409 };
    let emailed = true;
    try {
      const boardOwner = await ownerFor(), memoBrand = await brandFor();
      await Promise.all(boardOwner.addresses.map(to => mail({ to, subject: `Board memo: ${doc.title}`, body: `${memo}\n\nDownload PDF: ${documentUrl(doc.id, 'download')}`, attachment: { url: documentUrl(doc.id, 'download'), filename: `${stem(memoBrand)}-Board-memo-draft.pdf` } })));
    } catch { emailed = false; }
    return { emailed };
  };
  // One renderer for every copy of a document: Legacy AI's own stationery, or the same page
  // in a client company's name, colors and logo. `brand` is the look kept with an issued
  // document; what it lacks (its logo, and anything a record from before had no room for)
  // comes from the company's details as they are now.
  const renderPdf = async (doc, { issued, due, draft = false, brand } = {}) => {
    const look = ownDeployment(env) ? undefined : { ...(brand?.logo !== undefined ? {} : await brandFor()), ...(brand || {}) };
    return (await renderOwnerDocument(doc, { issued, due, draft, brand: look })).pdf;
  };
  const draftDates = created => ({ issued: localParts(created).date, due: net7Due(created) });
  // The registered due date of an approved invoice, or Net 7 from the given day.
  const invoiceDue = async (doc, fallbackFrom) => {
    try {
      await ensureInvoiceSchema(db());
      const invoice = (await db().execute(sql`SELECT due_date FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
      if (invoice?.due_date) return typeof invoice.due_date === 'string' ? invoice.due_date.slice(0, 10) : new Date(invoice.due_date).toISOString().slice(0, 10);
    } catch { /* fall back to Net 7 below */ }
    return net7Due(fallbackFrom);
  };
  // The balance an invoice asks for, from the same arithmetic the PDF prints.
  const invoiceDueCents = doc => ownerDocumentAmountCents(doc, { issued: localParts(new Date()).date });
  // Save an owner draft: the phone's dictation callback and the workspace form
  // both arrive here, so a draft is the same record whichever way it was made.
  // Replies to an owner notice go to the intake mailbox when one is set up;
  // the subject tag names the draft the reply is about.
  const intake = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(env.OWNER_INTAKE_ADDRESS || '')) ? String(env.OWNER_INTAKE_ADDRESS).toLowerCase() : '';
  // notify: false saves the draft without emailing the review notice; the
  // email intake uses it when the owner's own request says to send the
  // document, and emails the notice itself if that send cannot go out.
  // owner: a caller that has already resolved who the owner is (the email
  // intake, which verifies the company record before acting) passes it in, so
  // the review notice can never fall back to another company's addresses.
  const saveDraft = async (callId, args, { notify = true, owner: resolvedOwner } = {}) => {
    const owner = resolvedOwner || await ownerFor();
    let id;
    const reply = (body, status = 200) => ({ body, status, id });
    if (!OWNER_KINDS.includes(args.kind)) return reply({ response: 'A valid document type is required.' }, 400);
    // Optional structured items for quote/invoice dictation. A bad items field
    // rejects that field only; a prose-only draft always keeps saving.
    let items = null;
    if (args.items !== undefined && args.items !== null) {
      if (!['quote', 'invoice'].includes(args.kind)) return reply({ response: 'Line items can only be saved with a quote or an invoice.' }, 400);
      let candidate = args.items;
      if (typeof candidate === 'string') { try { candidate = JSON.parse(candidate); } catch { candidate = null; } }
      const parsed = candidate ? draftItemsSchema.safeParse(candidate) : null;
      if (!parsed?.success) return reply({ response: 'The line items could not be read. Each item needs a description, a quantity, and a price — or save the draft without items.' }, 400);
      items = parsed.data;
      if (['quote', 'invoice'].includes(args.kind)) {
        const totalCents = itemsTotalCents(items);
        if (totalCents > 100000000) return reply({ response: 'The line items total exceeds the $1,000,000.00 register cap. Split the document into smaller invoices and save again.' }, 400);
      }
    }
    const content = bounded(args.content, 10000), title = bounded(args.title, 160), recipient = bounded(args.recipient, 254);
    if (!title || !content || (recipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))) return reply({ response: 'The title, dictation, or recipient is invalid.' }, 400);
    try { documentPdf(title, ''); } catch { return reply({ response: 'The title contains characters the PDF cannot render. Use Latin-1 characters and save again.' }, 400); }
    // Optional kit fields (client, subject, terms, next step, letter details).
    // Like items, an unreadable field set is refused with a reason.
    let fields = null;
    if (args.fields !== undefined && args.fields !== null) {
      let candidate = args.fields;
      if (typeof candidate === 'string') { try { candidate = JSON.parse(candidate); } catch { candidate = null; } }
      const parsed = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? documentFieldsSchema.safeParse(dropBlankFields(candidate)) : null;
      if (!parsed?.success) return reply({ response: 'The document details could not be read' + (parsed?.error ? ': ' + parsed.error.issues[0].message : '.') + ' Save again with the corrected details, or without them.' }, 400);
      fields = Object.keys(parsed.data).length ? parsed.data : null;
    }
    if (items || fields) try {
      // Preflight against the actual delivery renderer: the branded stationery
      // rejects glyphs its embedded fonts cannot print, before the draft exists.
      const now = new Date();
      await renderPdf({ kind: args.kind, title, content, recipient, items, fields }, { ...draftDates(now), draft: true, brand: await brandFor() });
    } catch (error) {
      if (error?.status === 400) return reply({ response: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
      return reply({ response: 'The branded preview could not be generated right now. Save again, or approve from the review page.' }, 500);
    }
    // Stable call+content identity prevents repeated SWAIG submissions duplicating a draft.
    // Validated items join the digest in canonical key order, so identical retries
    // dedupe while differing items create distinct drafts.
    const digest = createHash('sha256').update(`${callId}:${args.kind}:${title}:${content}:${recipient}${items ? `:${JSON.stringify(items)}` : ''}${fields ? `:${JSON.stringify(fields)}` : ''}`).digest('hex');
    id = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
    const created = await db().execute(sql`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,items,fields) VALUES (${id}::uuid,${callId},${args.kind},${title},${content},${recipient},${items ? JSON.stringify(items) : null}::jsonb,${fields ? JSON.stringify(fields) : null}::jsonb) ON CONFLICT DO NOTHING RETURNING id`);
    const doc = await getDocument(id);
    const missing = notify ? owner.addresses.filter(to => !doc.notified_to?.includes(to)) : [];
    // The draft PDF is attached only when it renders; a draft with text the
    // stationery cannot print is still saved and flagged for editing.
    let attachDraft = false;
    const noticeBrand = await brandFor();
    try { await renderPdf(doc, { ...draftDates(new Date(doc.created_at || Date.now())), draft: true, brand: noticeBrand }); attachDraft = true; } catch { attachDraft = false; }
    const url = documentUrl(id);
    // Claim each address atomically before sending so concurrent identical
    // requests cannot email the same owner twice; the claimed addresses share
    // one email.
    // The outstanding addresses are claimed together in one statement, so
    // concurrent saves cannot split them into separate emails; if any of them
    // was claimed meanwhile, this save sends nothing.
    let claimed = [];
    if (missing.length) {
      try {
        const set = JSON.stringify(missing);
        const claim = await db().execute(sql`UPDATE legacy_owner_documents SET notified_to=notified_to || ARRAY(SELECT jsonb_array_elements_text(${set}::jsonb)) WHERE id=${id}::uuid AND NOT (notified_to && ARRAY(SELECT jsonb_array_elements_text(${set}::jsonb))) RETURNING id`);
        if (claim.rows.length) claimed = missing;
      } catch { claimed = []; }
    }
    const release = async () => {
      const set = JSON.stringify(claimed);
      try { await db().execute(sql`UPDATE legacy_owner_documents SET notified_to=ARRAY(SELECT address FROM unnest(notified_to) AS address WHERE NOT address = ANY(ARRAY(SELECT jsonb_array_elements_text(${set}::jsonb)))) WHERE id=${id}::uuid`); } catch { /* the claim stays; a retry will not resend these addresses */ }
    };
    let delivered = 0;
    if (claimed.length) {
      try {
        await mail({ to: claimed.length === 1 ? claimed[0] : claimed, idempotencyKey: `draft-notice:${id}:v${doc.version || 1}:${[...claimed].sort().join(',')}`, subject: `Draft for approval: ${title} ${draftTag(id, doc.version)}`, replyTo: intake || (replyDomain(env) ? `reply+${id}@${replyDomain(env)}` : undefined), body: reviewNoticeBody({ kind: args.kind, content, recipient, url, attachDraft, legacyStationery: true, intake: Boolean(intake) }), ...(attachDraft ? { attachment: { url: documentUrl(id, 'download'), filename: `${stem(noticeBrand)}-${args.kind.replaceAll('_', '-')}-draft.pdf` } } : {}) });
        delivered = claimed.length;
        await recordOwnerDocumentEmail(db(), id, 'review');
      } catch {
        await release();
      }
    }
    if (!notify) return { ...reply({ response: `${created.rows.length ? 'Your draft was saved.' : 'This draft was already saved; no duplicate was created.'} No review email was sent.` }), notified: null, unnotified: 0 };
    const notifiedCount = owner.addresses.length - missing.length + delivered;
    return { ...reply({ response: `${created.rows.length ? 'Your draft was saved.' : 'This draft was already saved; no duplicate was created.'}${notifiedCount === owner.addresses.length ? ' The review link was emailed.' : ' Review email is incomplete; repeat the dictation to retry notification.'} Nothing was sent to the customer.` }), notified: notifiedCount === owner.addresses.length, unnotified: owner.addresses.length - notifiedCount };
  };
  // Send an approved draft to its customer: render exactly what delivery
  // prints, claim the draft against a second send, register quotes and
  // invoices, then email the branded copy. Returns null when the customer
  // email went out, or the error response to show.
  // copyTo: owner addresses that get a copy of exactly what the customer got
  // (used when the owner's own request said to send it, so he still sees it);
  // onCopied(true|false) reports whether that copy went out.
  const deliverDraft = async (doc, version, { copyTo = [], onCopied = () => {} } = {}) => {
    // An accepted quote's invoice: held while its deposit is open, else it takes off what the
    // deposit paid. Every way of sending an invoice goes through here.
    if (doc.kind === 'invoice') {
      const { quoteInvoiceGate } = await import('./quote-work.js');
      const gated = await quoteInvoiceGate(db(), doc);
      if (gated.refuse) return json({ error: gated.refuse.error }, gated.refuse.status);
      doc = gated.doc;
    }
    // Approval must validate exactly what delivery renders: the branded
    // stationery, including the line items and document details.
    const issuedToday = localParts(new Date()).date;
    const approvalBrand = await brandFor();
    try { await renderPdf(doc, { issued: issuedToday, due: net7Due(new Date()), brand: approvalBrand }); }
    catch (error) {
      if (error?.status === 400) return json({ error: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
      return json({ error: 'The branded document cannot be generated right now. Edit the draft and try again.' }, 500);
    }
    // The company's look as it is today is kept with the document, on every deployment.
    const issuedBrand = keptBrand(approvalBrand) || await (async () => { const record = await loadCompanyRecord({ getDb: db, env }); return record.source === 'record' ? companyBrand(record) : undefined; })();
    // A customer never gets a document from nobody.
    if (approvalBrand && !approvalBrand.name) return json({ error: 'Add your company name under Company details first. Your documents are sent in that name.' }, 409);
    const claim = await db().execute(sql`UPDATE legacy_owner_documents SET status='sending',brand=${issuedBrand ? JSON.stringify(issuedBrand) : null}::jsonb WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
    if (!claim.rows.length) return json({ error: 'Delivery already started.' }, 409);
    try {
      // A structured-record validation failure happens before any customer
      // email; the catch below returns the draft to editable instead of
      // leaving it locked in 'sending'.
      if (['quote', 'invoice'].includes(doc.kind)) {
        if (doc.kind === 'invoice') {
          // The register holds what the invoice asks for: items plus tax, less what was paid
          // (a deposit on an accepted quote) and any credit, as the PDF prints it.
          await registerDraftInvoice(db(), { document: doc.id, items: doc.items, amountCents: invoiceDueCents(doc) });
          // With Stripe set up, the invoice carries a pay link for its exact
          // balance, printed under "How to pay" and as a button in the email.
          // No link, no send: a Stripe failure returns the draft to editable.
          let link = null;
          try { link = await attachPaymentLink(db(), { env, fetcher: stripeFetch, document: doc.id, title: doc.title }); }
          catch (error) {
            // The draft goes back to editable, so its amount may change: drop the
            // unsent registration so the next approval registers the new balance.
            try { await db().execute(sql`DELETE FROM legacy_invoices WHERE document=${doc.id}::uuid AND status='open' AND stripe_link_id IS NULL`); } catch { /* the next approval reuses the row */ }
            throw Object.assign(new Error(`Stripe could not create the pay link (${error.message}). Nothing was sent; approve again to retry.`), { status: error.status || 502 }); }
          if (link) {
            const fields = { ...(doc.fields || {}), payment: paymentLine(link.url, doc.fields?.payment) };
            await db().execute(sql`UPDATE legacy_owner_documents SET fields=${JSON.stringify(fields)}::jsonb WHERE id=${doc.id}::uuid`);
            doc = { ...doc, fields, payUrl: link.url };
          }
        }
        if (doc.kind === 'quote') await ensureQuoteInquiryRecord(db(), { sourceId: doc.id, email: doc.recipient, name: doc.fields?.client?.name || '', company: doc.fields?.client?.company || '', message: `${doc.title}\n${doc.content}` });
        const reference = await nextReference(db(), doc.kind);
        await db().execute(sql`UPDATE legacy_owner_documents SET reference=${reference} WHERE id=${doc.id}::uuid`);
        doc = { ...doc, reference };
      }
      // A Board memo is advice to read, not something to accept, so it carries
      // no sign-off link.
      const signoff = doc.kind === 'board_request' ? '' : signoffUrl(doc.id);
      let message;
      {
        const due = doc.kind === 'invoice' ? await invoiceDue(doc, new Date()) : undefined;
        const { data } = await renderOwnerDocument(doc, { issued: issuedToday, due, brand: approvalBrand });
        const letter = customerDocumentEmail({ doc, data, pdfUrl: documentUrl(doc.id, 'download'), signoffUrl: signoff, origin: origin(), payUrl: doc.payUrl, brand: approvalBrand });
        message = { subject: letter.subject, body: letter.body, html: letter.html, attachment: { url: documentUrl(doc.id, 'download'), filename: letter.filename } };
      }
      await mail({ to: doc.recipient, idempotencyKey: `deliver:${doc.id}:v${doc.version || 1}`, ...message });
      await db().execute(sql`UPDATE legacy_owner_documents SET status='sent',delivered_at=now() WHERE id=${doc.id}::uuid`);
      // The owner's copy is best effort: the customer already has the document,
      // and the caller tells the owner by another email if the copy fails.
      if (copyTo.length) {
        try { await mail({ to: copyTo.length === 1 ? copyTo[0] : copyTo, idempotencyKey: `deliver-copy:${doc.id}:v${doc.version || 1}`, ...message, subject: `Sent to ${doc.recipient}: ${message.subject}`, body: `Your copy. This was emailed to ${doc.recipient} as your request asked.\n\n${message.body}` }); onCopied(true); await recordOwnerDocumentEmail(db(), doc.id, 'copy'); }
        catch { onCopied(false); }
      }
    } catch (error) {
      // A validation failure happens before any customer email. Return the
      // draft to editable instead of leaving it locked in 'sending'.
      if (error?.status) {
        try { await db().execute(sql`UPDATE legacy_owner_documents SET status='draft' WHERE id=${doc.id}::uuid AND status='sending'`); } catch { /* stays locked; a retry cannot double-send */ }
        return json({ error: error.message || 'The reviewed details must be corrected before delivery.' }, error.status);
      }
      return json({ error: 'Delivery outcome is uncertain. The draft is preserved and locked against duplicate sends; inspect the email provider before retrying.' }, 502);
    }
    return null;
  };
  // The owner workspace's "New document" form: the same draft the phone makes,
  // typed at a desk. Owner session only; nothing goes to a customer from here.
  // A saved draft whose review email did not reach every owner address comes
  // back to this page with the same form key, so pressing Save again retries
  // only the email and never makes a second draft.
  // Served with Referrer-Policy "same-origin", not "no-referrer": under no-referrer a
  // browser posts this page's form with "Origin: null" and the save is refused. The
  // form's address carries no token, so naming the site to itself reveals nothing.
  const formPage = async (values = {}, message = '', saved = null) => {
    const face = pageFace(await brandFor());
    const v = name => esc(values[name] ?? '');
    const kinds = OWNER_KINDS.map(kind => `<option value="${kind}"${values.kind === kind ? ' selected' : ''}>${esc(KIND_LABELS[kind] || kind)}</option>`).join('');
    const rows = Array.from({ length: 6 }, (_, i) => `<div class="item"><input name="item_description" value="${esc(values.item_description?.[i] ?? '')}" placeholder="Item" aria-label="Item ${i + 1}"><input name="item_detail" value="${esc(values.item_detail?.[i] ?? '')}" placeholder="What it covers (optional)" aria-label="Item ${i + 1} detail" class="wide"><input name="item_qty" value="${esc(values.item_qty?.[i] ?? '')}" placeholder="Qty" aria-label="Item ${i + 1} quantity" class="num"><input name="item_unit" value="${esc(values.item_unit?.[i] ?? '')}" placeholder="Unit" aria-label="Item ${i + 1} unit" class="num"><input name="item_unit_price" value="${esc(values.item_unit_price?.[i] ?? '')}" placeholder="Unit price" aria-label="Item ${i + 1} unit price" class="num"><select name="item_kind" aria-label="Item ${i + 1} kind"><option value="included">Included</option><option value="choice"${values.item_kind?.[i] === 'choice' ? ' selected' : ''}>One of the options</option><option value="optional"${values.item_kind?.[i] === 'optional' ? ' selected' : ''}>Optional extra</option></select><input name="item_group" value="${esc(values.item_group?.[i] ?? '')}" maxlength="60" placeholder="Option name or stage" aria-label="Item ${i + 1} option name or stage"></div>`).join('');
    return new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${face.title('New document — Legacy AI', 'New document')}</title><style>
:root{--forest:${face.color};--ink:#1D2822;--muted:#4C5C51;--rule:#ABB7AC}body{font:17px/1.5 Arial,Helvetica,sans-serif;color:var(--ink);max-width:860px;margin:0 auto;padding:24px 18px 64px}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--rule);padding-bottom:12px;margin-bottom:22px}header img{width:150px}.tag{font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:var(--muted)}
h1{font:400 34px/1.15 Georgia,serif;margin:0 0 12px}fieldset{border:0;border-top:1px solid var(--rule);margin:18px 0 0;padding:12px 0 0}legend{font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:var(--muted)}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 0}input,textarea,select{box-sizing:border-box;width:100%;font:16px Arial,Helvetica,sans-serif;margin:4px 0 0;padding:9px 10px;border:1px solid #C9D1C6;border-radius:3px}textarea{min-height:200px}textarea.short{min-height:70px}
.item{display:grid;grid-template-columns:2fr 3fr .8fr .8fr 1fr 1.3fr 1.2fr;gap:6px;margin:6px 0}.item input{margin:0}@media(max-width:640px){.item{grid-template-columns:1fr 1fr}.item .wide{grid-column:1/-1}}
button{font:bold 15px Arial,Helvetica,sans-serif;padding:11px 18px;border-radius:3px;border:1px solid var(--forest);background:var(--forest);color:#fff;margin-top:18px;cursor:pointer}.msg{border-left:3px solid #9a3b2e;padding:8px 12px;background:#fbf3f1}.note{font-size:13px;color:var(--muted)}</style>
<header>${face.mark}<span class="tag">New document</span></header><p class="note"><a href="/owner/">Back to your workspace</a></p><h1>New document</h1>${message ? `<p class="msg">${esc(message)}${saved ? ` <a href="${esc(documentUrl(saved))}">Open the saved draft</a>.` : ''}</p>` : ''}
<form method="post"><input type="hidden" name="form_key" value="${esc(/^[0-9a-f-]{36}$/.test(values.form_key || '') ? values.form_key : randomUUID())}"><label>Type<select name="kind">${kinds}</select></label><label>Title<input name="title" maxlength="160" required value="${v('title')}"></label>
<fieldset><legend>Customer</legend><label>Customer email<input name="recipient" type="email" maxlength="254" value="${v('recipient')}"></label><label>Name<input name="f_client_name" maxlength="120" value="${v('f_client_name')}"></label><label>Company<input name="f_client_company" maxlength="160" value="${v('f_client_company')}"></label><label>Address (one line each)<textarea class="short" name="f_client_address">${v('f_client_address')}</textarea></label></fieldset>
<fieldset><legend>Wording</legend><label>Subject line under the title<input name="f_subject" maxlength="200" value="${v('f_subject')}"></label><label>Content<textarea name="content" maxlength="10000" required>${v('content')}</textarea></label><label>Greeting (letters)<input name="f_salutation" maxlength="160" value="${v('f_salutation')}" placeholder="Dear …,"></label></fieldset>
<fieldset><legend>Line items (quotes and invoices)</legend>${rows}<label>Quote valid through<input name="f_until" type="date" value="${v('f_until')}"></label><label>Pricing<select name="f_pricing"><option value="fixed">Fixed price</option><option value="time_and_materials"${String(values['f_pricing'] ?? '') === 'time_and_materials' ? ' selected' : ''}>Time and materials</option></select></label><label>Visits<input name="f_visits" type="number" min="1" max="20" value="${esc(String(values['f_visits'] ?? '') || '')}" placeholder="1"></label><label>Billing for more than one visit<select name="f_billing"><option value="end">Once, at the end</option><option value="visit"${String(values['f_billing'] ?? '') === 'visit' ? ' selected' : ''}>Per visit</option><option value="stage"${String(values['f_billing'] ?? '') === 'stage' ? ' selected' : ''}>Per stage (name the stage on each line)</option></select></label><label>Tax amount<input name="f_tax" inputmode="decimal" value="${v('f_tax')}" placeholder="0.00"></label><label>Payment already received (invoices)<input name="f_paid" inputmode="decimal" value="${v('f_paid')}"></label><label>How to pay (invoices)<textarea class="short" name="f_payment">${v('f_payment')}</textarea></label><label>Terms (one per line)<textarea class="short" name="f_terms">${v('f_terms')}</textarea></label></fieldset>
<fieldset><legend>Next step</legend><label>What the customer should do next<textarea class="short" name="f_next_step">${v('f_next_step')}</textarea></label></fieldset>
<button>${saved ? 'Retry the review email' : 'Save draft and open review'}</button></form><p class="note">This saves a draft and emails you its review link. Nothing goes to the customer until you approve it on the review page.</p></html>`, { status: message ? 400 : 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
  };
  const create = async request => {
    try {
      if (typeof requireOwner !== 'function') return json({ error: 'Owner sign-in is not connected.' }, 503);
      let who;
      try { who = await requireOwner(request); } catch { return Response.redirect(`${origin()}/owner/`, 303); }
      // The workspace's Start something opens the form on the kind the owner picked.
      if (request.method === 'GET') { const kind = new URL(request.url).searchParams.get('kind'); return await formPage({ kind: OWNER_KINDS.includes(kind) ? kind : 'quote' }); }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const sameOrigin = request.headers.get('origin');
      // A browser sends "Origin: null" for this page's own form when the page was served
      // with a no-referrer policy (pages loaded before that policy changed still are).
      // Sec-Fetch-Site is set by the browser and cannot be set by page script, so
      // "same-origin" there identifies the owner's own form; any other opaque origin is refused.
      const ownForm = sameOrigin === 'null' && request.headers.get('sec-fetch-site') === 'same-origin';
      if (sameOrigin && !ownForm && sameOrigin !== origin() && sameOrigin !== new URL(request.url).origin) return json({ error: 'Cross-site form refused.' }, 403);
      const raw = await readBounded(request, 60000); if (raw === null) return json({ error: 'Too large.' }, 413);
      const form = await new Response(raw, { headers: { 'content-type': request.headers.get('content-type') || '' } }).formData();
      const values = Object.fromEntries([...form.keys()].map(key => [key, key.startsWith('item_') ? form.getAll(key).map(String) : String(form.get(key) ?? '')]));
      await ensure();
      const kind = String(form.get('kind') || '');
      const parsedItems = formItems(form, kind);
      if (!parsedItems.success) return await formPage(values, 'A line item is invalid: ' + parsedItems.error.issues[0].message);
      // Details that only print on another kind of document are refused, not
      // dropped, so nothing typed here disappears between the form and the PDF.
      const printedOn = { f_terms: ['Terms', ['quote', 'invoice']], f_tax: ['Tax amount', ['quote', 'invoice']], f_until: ['Quote valid through', ['quote']], f_visits: ['Visits', ['quote']], f_paid: ['Payment already received', ['invoice']], f_payment: ['How to pay', ['invoice']], f_salutation: ['Greeting', ['letter']] };
      const misplaced = Object.entries(printedOn).filter(([name, [, kinds]]) => !kinds.includes(kind) && String(form.get(name) || '').trim()).map(([, [label]]) => label);
      if (misplaced.length) return await formPage(values, `${misplaced.join(', ')} ${misplaced.length === 1 ? 'is' : 'are'} not printed on a ${KIND_LABELS[kind] || kind}. Move that text into Content or clear it.`);
      const parsedFields = formFields(form, { kind, fields: null });
      if (!parsedFields.success) return await formPage(values, 'A document detail is invalid: ' + parsedFields.error.issues[0].message);
      const args = {
        kind, title: String(form.get('title') || ''), content: String(form.get('content') || '').replace(/\r\n/g, '\n'), recipient: String(form.get('recipient') || '').trim().toLowerCase(),
        ...(parsedItems.data.length ? { items: parsedItems.data } : {}),
        ...(Object.keys(parsedFields.data).length ? { fields: parsedFields.data } : {}),
      };
      // The form key is minted when the page is served, so a resubmitted form
      // (a retry after a lost response) lands on the same draft.
      const formKey = String(form.get('form_key') || '');
      const callId = `web-${createHash('sha256').update(/^[0-9a-f-]{36}$/.test(formKey) ? `key:${formKey}` : `args:${JSON.stringify(args)}`).digest('hex').slice(0, 24)}`;
      const saved = await saveDraft(callId, args);
      if (saved.status !== 200 || !saved.id) return await formPage(values, saved.body?.response || 'The draft could not be saved.');
      if (!saved.notified) return await formPage(values, `The draft was saved, but its review email did not reach ${saved.unnotified === 1 ? 'one of your addresses' : `${saved.unnotified} of your addresses`}. Press the button below to retry the email.`, saved.id);
      // The owner's own mail carries a link of its own; this one belongs to whoever pressed the button.
      return Response.redirect(documentUrl(saved.id, 'review', inVisit(who)), 303);
    } catch { return json({ error: 'The draft could not be saved.' }, 500); }
  };
  return {
    create,
    saveDraft: async (callId, args, options) => { await ensure(); return saveDraft(callId, args, options); },
    deliverDraft: async (id, reviewedVersion, options) => { await ensure(); const doc = await getDocument(id); if (!doc || doc.status !== 'draft') return json({ error: 'That draft is not waiting for approval.' }, 409); if (Number(reviewedVersion) !== Number(doc.version)) return json({ error: `the draft changed after that email (it is now revision ${doc.version}). Reply APPROVE to the newest email about it` }, 409); if (!canSendDraft(doc)) return json({ error: sendRefusal(doc) }, 400); return deliverDraft(doc, doc.version, options); },
    getDocument: async id => { await ensure(); return getDocument(id); },
    owner: async request => {
      try {
        if (request.method !== 'POST') return json({ error: 'POST required.' }, 405);
        const requestSession = readOwnerToken(new URL(request.url).searchParams.get('session'), env.RECEPTIONIST_SESSION_SECRET, now());
        // The dictation callback proves itself with the signed session in the query string,
        // so it is authenticated before its body is read. A SWML transfer may instead pass
        // the shared secret inside the body's params object; that fallback is only readable
        // after the bounded read below, which caps what an unauthenticated caller can send.
        const headerSecretOk = frontdeskSecret(request).some(value => secretMatches(value, env.RECEPTIONIST_WEBHOOK_SECRET));
        if (Number(request.headers.get('content-length') || 0) > 40000) return json({ error: 'Too large.' }, 413);
        const raw = await readBounded(request, 40000); if (raw === null) return json({ error: 'Too large.' }, 413);
        const input = JSON.parse(raw);
        const secretOk = headerSecretOk || secretMatches(input?.params?.secret, env.RECEPTIONIST_WEBHOOK_SECRET);
        if (!requestSession && !secretOk) return json({ error: 'Not authorized.' }, 401);
        await ensure();
        const owner = await ownerFor();
        // Native prompt digits arrive directly from SWML; never expose this value
        // in an AI prompt, call summary, document, response, or application log.
        if (input.vars?.prompt_value !== undefined) {
          if (!secretOk) return json({ error: 'Not authorized.' }, 401);
          const callId = bounded(input.call?.call_id || input.call?.id, 120);
          const caller = bounded(input.call?.from, 40);
          const configuredPin = (await ownerPinHash(db())) || env.FRONTDESK_OWNER_PIN_HASH;
          // The owner mobile, plus any trusted numbers once the owner-line changes are on.
          const ownerNumbers = [owner.mobile, ...trustedOwnerNumbers(env)].filter(Boolean);
          if (!configuredPin || !callId || !ownerNumbers.includes(caller)) return swml(`Owner access is unavailable. Please call ${ownDeployment(env) ? 'Douglas' : 'the owner'} directly.`);
          // Keypad presses reach this handler as words when the outer prompt has any
          // speech parameter set. pinDigits accepts either form.
          const digits = pinDigits(input.vars.prompt_value);
          const prior = (await db().execute(sql`SELECT attempts FROM legacy_owner_pin_attempts WHERE call_id=${callId} AND scheme=2`)).rows[0]?.attempts || 0;
          const daily = (await db().execute(sql`SELECT coalesce(sum(attempts),0)::integer AS attempts FROM legacy_owner_pin_attempts WHERE scheme=2 AND created_at > now() - interval '1 day'`)).rows[0]?.attempts || 0;
          // A wrong PIN is what counts against the limits. A correct one ends the
          // call, so it neither consumes the daily budget nor locks the owner out.
          if (prior >= 3 || daily >= 20) return swml(`Too many PIN attempts. Try again tomorrow or call ${ownDeployment(env) ? 'Douglas' : 'the owner'} directly.`);
          if (!verifyOwnerPin(digits, configuredPin)) {
            await db().execute(sql`INSERT INTO legacy_owner_pin_attempts(call_id,attempts,scheme) VALUES (${callId},1,2) ON CONFLICT(call_id) DO UPDATE SET attempts=legacy_owner_pin_attempts.attempts+1,scheme=2`);
            return swml(`Owner access was not verified. Please call ${ownDeployment(env) ? 'Douglas' : 'the owner'} directly.`);
          }
          await db().execute(sql`DELETE FROM legacy_owner_pin_attempts WHERE call_id=${callId}`);
          const callBrand = await brandFor();
          const session = token({ callId, scope: 'dictate' }, (darlaNextGen(env) ? 30 : 10) * 60000);
          // Darla's owner mode is built with the SignalWire SDK: the save tool carries
          // its full schema and the call names its model (lib/darla-owner-agent.js).
          return json(ownerModeSwml({ webhookUrl: `${origin()}/api/frontdesk/owner?session=${session}`, kinds: OWNER_KINDS, fieldsSchema: DICTATION_FIELDS_SCHEMA, services: PHONE_SERVICES, env, ...(ownDeployment(env) ? {} : { company: callBrand?.name, owner: callBrand?.signer?.name }) }));
        }
        const session = requestSession;
        const callId = bounded(input.call_id || input.call?.call_id, 120);
        if (!session || session.scope !== 'dictate' || session.callId !== callId) return json({ response: 'Owner verification is required. No draft was saved.' }, 401);
        const args = input.argument?.parsed?.[0] || input.argument?.parsed || input.argument || input.arguments || {};
        // A service he asked for on the call: the service saves its draft and
        // emails him its approval link, exactly as an emailed request does.
        if (input.function === 'request_service') {
          const id = SERVICE_IDS.includes(args.service) ? args.service : '';
          const text = bounded(args.request, 4000);
          if (!id || text.length < 3) return json({ response: 'I did not catch which service or what to do. Nothing was started.' });
          const result = await runService(id, text, { channel: 'phone' });
          const label = SERVICES[id].label;
          return json({ response: result.ok ? (result.message || `Done. The ${label} is started, and its approval link is on its way to your email. Nothing goes to a customer until you approve it.`) : result.message });
        }
        const saved = await saveDraft(callId, args);
        // Owner line (switch on): a Board question dictated by phone gets The
        // Board's memo by email without a second step. The call isn't held up:
        // the answer is written after the tool replies.
        if (darlaNextGen(env) && args.kind === 'board_request' && saved.status === 200 && saved.id && typeof generateBoard === 'function') {
          background((async () => {
            const doc = await getDocument(saved.id);
            if (doc?.status === 'draft') await boardMemo(doc, doc.version);
          })().catch(() => {}));
          return json({ ...saved.body, response: `${saved.body.response} The Board is answering it now; the memo arrives by email in a few minutes.` }, saved.status);
        }
        return json(saved.body, saved.status);
      } catch { return json({ response: 'The owner action failed. No customer delivery is confirmed.' }, 500); }
    },
    document: async request => {
      try {
        const url = new URL(request.url), access = await readLink(url.searchParams.get('token'), { getDb, env, now });
        if (!access || !['review', 'download'].includes(access.scope) || !/^[a-f0-9-]{36}$/.test(access.id || '')) return json({ error: 'Review link is invalid or expired.' }, 401);
        await ensure(); let doc = await getDocument(access.id);
        if (!doc) return json({ error: 'Document not found.' }, 404);
        if (request.method === 'POST') {
          const answered = await (async () => {
          if (access.scope !== 'review' || doc.status !== 'draft') return json({ error: 'Document is not editable.' }, 409);
          if (Number(request.headers.get('content-length') || 0) > 40000) return json({ error: 'Too large.' }, 413);
          const contentType = request.headers.get('content-type') || '';
          const rawBody = await readBounded(request, 40000);
          if (rawBody === null) return json({ error: 'Too large.' }, 413);
          const form = await new Response(rawBody, { headers: { 'content-type': contentType } }).formData();
          const version = Number(form.get('version'));
          if (!Number.isSafeInteger(version) || version !== doc.version) return json({ error: 'This review page is out of date. Reload the draft before continuing.' }, 409);
          if (form.get('action') === 'edit') {
            const content = bounded(form.get('content'), 10000).replace(/\r\n/g, '\n'), title = bounded(form.get('title'), 160);
            if (!content || !title) return json({ error: 'A title and content are required.' }, 400);
            let items = doc.items, itemsSubmitted = false;
            if (['quote', 'invoice'].includes(doc.kind) && form.getAll('item_description').length) {
              itemsSubmitted = true;
              const parsedItems = formItems(form, doc.kind);
              if (!parsedItems.success) return json({ error: 'A line item is invalid: ' + parsedItems.error.issues[0].message }, 400);
              // Every description cleared saves the document as prose-only.
              items = parsedItems.data.length ? parsedItems.data : null;
            }
            let fields = doc.fields ?? null, fieldsSubmitted = false;
            if (form.get('fields_form') === '1') {
              fieldsSubmitted = true;
              const parsedFields = formFields(form, doc);
              if (!parsedFields.success) return json({ error: 'A document detail is invalid: ' + parsedFields.error.issues[0].message }, 400);
              // A dictated intro and sections stay while the dictated wording does;
              // once the owner edits the wording, that wording is the body.
              const kept = content === doc.content && doc.fields ? Object.fromEntries(['intro', 'sections'].filter(key => doc.fields[key] !== undefined).map(key => [key, doc.fields[key]])) : {};
              const merged = { ...parsedFields.data, ...kept };
              fields = Object.keys(merged).length ? merged : null;
            }
            // The dictation path caps the total and preflights the branded renderer;
            // an edit must meet the same two checks before it is stored.
            if (itemsSubmitted && items && itemsTotalCents(items) > 100000000) return json({ error: 'The line items total exceeds the $1,000,000.00 register cap. Split the document into smaller invoices and save again.' }, 400);
            if ((itemsSubmitted && items) || fieldsSubmitted) {
              try {
                await renderPdf({ ...doc, title, content, items, fields }, { ...draftDates(new Date(doc.created_at || Date.now())), draft: true, brand: await brandFor() });
              } catch (error) {
                if (error?.status === 400) return json({ error: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
                return json({ error: 'The branded preview could not be generated right now. Save again, or approve from the review page.' }, 500);
              }
            }
            try { documentPdf(title, ''); } catch { return json({ error: 'The title contains characters the PDF cannot render. Use Latin-1 characters and save again.' }, 400); }
            const storedItems = itemsSubmitted ? (items ? JSON.stringify(items) : null) : (doc.items == null ? null : JSON.stringify(doc.items));
            const storedFields = fields == null ? null : JSON.stringify(fields);
            const updated = await db().execute(sql`UPDATE legacy_owner_documents SET title=${title},content=${content},items=${storedItems}::jsonb,fields=${storedFields}::jsonb,version=version+1 WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
            if (!updated.rows.length) return json({ error: 'This review page is out of date. Reload the draft before continuing.' }, 409);
          } else if (form.get('action') === 'approve') {
            if (!canSendDraft(doc)) return json({ error: sendRefusal(doc) }, 400);
            // Browsers submit textarea values with CRLF; stored dictated content uses LF.
            if (bounded(form.get('content'), 10000).replace(/\r\n/g, '\n') !== doc.content || bounded(form.get('title'), 160) !== doc.title) return json({ error: 'Save your reviewed title and content before approving.' }, 409);
            // The review form submits the line-item inputs. Approval must use the items
            // the owner is looking at, so refuse when they differ from the stored draft.
            if (['quote', 'invoice'].includes(doc.kind) && form.getAll('item_description').length) {
              const parsedItems = formItems(form, doc.kind);
              if (!parsedItems.success) return json({ error: 'A line item is invalid: ' + parsedItems.error.issues[0].message }, 400);
              const storedForCheck = Array.isArray(doc.items) ? doc.items : [];
              if (!sameItems(parsedItems.data, storedForCheck)) return json({ error: 'Save your reviewed line items before approving.' }, 409);
            }
            // The same holds for the document details shown on the page.
            if (form.get('fields_form') === '1') {
              const parsedFields = formFields(form, doc);
              const { intro, sections, ...reviewable } = doc.fields || {};
              // A quote's pricing and billing boxes always show a choice; one the draft
              // never set reads as the first choice, so an untouched page still matches.
              const shown = fields => doc.kind === 'quote' && fields ? { pricing: 'fixed', billing: 'end', ...fields } : fields;
              if (!parsedFields.success || !sameFields(shown(parsedFields.data), shown(reviewable))) return json({ error: 'The page shows details that differ from the saved draft. Press Save changes first, check the draft, then press Approve and email customer.' }, 409);
            }
            const failed = await deliverDraft(doc, version);
            if (failed) return failed;
          } else if (form.get('action') === 'board') {
            if (doc.kind !== 'board_request') return json({ error: 'Board analysis is only available for a Board question.' }, 400);
            if (typeof generateBoard !== 'function') return json({ error: 'Board generation is not connected.' }, 503);
            const result = await boardMemo(doc, version);
            if (result.error) return json({ error: result.error }, result.status);
            return Response.redirect(`${url.href}${result.emailed ? '' : '&email=failed'}`, 303);
          } else return json({ error: 'Invalid action.' }, 400);
          return Response.redirect(url.href, 303);
          })();
          return formAnswer(request, answered, url.href);
        }
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
        const draft = doc.status === 'draft';
        const financial = ['quote', 'invoice'].includes(doc.kind);
        const itemRow = (i = {}, index = null) => `<div class="item"><input name="item_description" maxlength="200" value="${esc(i.description ?? '')}" placeholder="${index === null ? 'New item' : 'Item'}" aria-label="${index === null ? 'New item description' : `Item ${index + 1} description`}"><input name="item_detail" maxlength="300" value="${esc(i.detail ?? '')}" placeholder="What it covers (optional)" aria-label="${index === null ? 'New item detail' : `Item ${index + 1} detail`}" class="wide"><input name="item_qty" maxlength="20" value="${esc(i.qty === undefined ? '' : String(i.qty))}" placeholder="Qty" aria-label="${index === null ? 'New item quantity' : `Item ${index + 1} quantity`}" class="num"><input name="item_unit" maxlength="20" value="${esc(i.unit ?? '')}" placeholder="Unit" aria-label="${index === null ? 'New item unit' : `Item ${index + 1} unit`}" class="num"><input name="item_unit_price" maxlength="20" value="${esc(i.unit_price === undefined ? '' : String(i.unit_price))}" placeholder="Unit price" aria-label="${index === null ? 'New item unit price' : `Item ${index + 1} unit price`}" class="num">${doc.kind === 'quote' ? `<select name="item_kind" aria-label="${index === null ? 'New item kind' : `Item ${index + 1} kind`}"><option value="included">Included</option><option value="choice"${i.choice ? ' selected' : ''}>One of the options</option><option value="optional"${i.optional ? ' selected' : ''}>Optional extra</option></select><input name="item_group" maxlength="60" value="${esc(i.choice || i.stage || '')}" placeholder="Option name or stage" aria-label="${index === null ? 'New item option name or stage' : `Item ${index + 1} option name or stage`}">` : ''}</div>`;
        const itemsInputs = `<fieldset><legend>Line items</legend>${(Array.isArray(doc.items) ? doc.items : []).map((i, index) => itemRow(i, index)).join('')}${itemRow()}</fieldset>`;
        const itemsTable = Array.isArray(doc.items) && doc.items.length
          ? `<table class="ledger">${doc.items.map(i => `<tr><td>${esc(i.description)}${i.choice ? ` <small>(${esc(i.choice)})</small>` : ''}${i.optional ? ' <small>(optional extra)</small>' : ''}${i.stage ? ` <small>(stage: ${esc(i.stage)})</small>` : ''}${i.detail ? `<br><small>${esc(i.detail)}</small>` : ''}</td><td class="r">${esc(String(i.qty))}${i.unit ? ` ${esc(i.unit)}` : ''}</td><td class="r">${esc(String(i.unit_price))}</td></tr>`).join('')}</table>`
          : '';
        const editableItems = draft && financial;
        const f = doc.fields || {};
        const input = (name, label, value, attrs = '') => `<label>${label}<input name="${name}" value="${esc(value ?? '')}" ${attrs}></label>`;
        const area = (name, label, value, attrs = '') => `<label>${label}<textarea name="${name}" class="short" ${attrs}>${esc(value ?? '')}</textarea></label>`;
        const signer = ownDeployment(env) ? { name: 'Douglas Talley', role: 'Founder, Legacy AI' } : signerOf(await brandFor());
        const detailsForm = draft ? `<input type="hidden" name="fields_form" value="1"><fieldset><legend>Document details</legend>
${input('f_client_name', 'Customer name', f.client?.name, 'maxlength="120"')}${input('f_client_company', 'Customer company', f.client?.company, 'maxlength="160"')}${area('f_client_address', 'Customer address (one line each)', (f.client?.address || []).join('\n'), 'maxlength="700"')}
${input('f_subject', 'Subject line under the title', f.subject, 'maxlength="200" placeholder="Defaults to the title"')}
${financial ? `${doc.kind === 'quote' ? input('f_until', 'Quote valid through', f.until, 'type="date"') + `<label>Pricing<select name="f_pricing"><option value="fixed">Fixed price</option><option value="time_and_materials"${String(f.pricing ?? '') === 'time_and_materials' ? ' selected' : ''}>Time and materials</option></select></label><label>Visits<input name="f_visits" type="number" min="1" max="20" value="${esc(String(f.visits ?? '') || '')}" placeholder="1"></label><label>Billing for more than one visit<select name="f_billing"><option value="end">Once, at the end</option><option value="visit"${String(f.billing ?? '') === 'visit' ? ' selected' : ''}>Per visit</option><option value="stage"${String(f.billing ?? '') === 'stage' ? ' selected' : ''}>Per stage (name the stage on each line)</option></select></label>` : ''}${input('f_tax', 'Tax amount', f.tax, 'maxlength="12" inputmode="decimal" placeholder="0.00"')}` : ''}
${doc.kind === 'invoice' ? `${input('f_paid', 'Payment already received', f.paid, 'maxlength="12" inputmode="decimal"')}${input('f_credit', 'Credit applied', f.credit, 'maxlength="12" inputmode="decimal"')}${area('f_payment', 'How to pay', f.payment, 'maxlength="600"')}` : ''}
${financial ? area('f_terms', 'Terms (one per line)', (f.terms || []).join('\n'), 'maxlength="3000"') : ''}
${doc.kind === 'letter' ? `${input('f_salutation', 'Greeting', f.salutation, 'maxlength="160" placeholder="Dear …,"')}${input('f_signoff_closing', 'Closing', f.signoff?.closing, 'maxlength="60" placeholder="Sincerely,"')}${input('f_signoff_name', 'Signed by', f.signoff?.name, `maxlength="120" placeholder="${esc(signer.name)}"`)}${input('f_signoff_role', 'Role', f.signoff?.role, `maxlength="160" placeholder="${esc(signer.role)}"`)}` : ''}
${area('f_next_step', 'Next step for the customer', f.next_step, 'maxlength="600"')}
</fieldset>` : '';
        let invoiceState = '';
        if (doc.kind === 'invoice') {
          try {
            const registered = (await db().execute(sql`SELECT 1 AS one FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
            invoiceState = registered ? 'Registered for payment reminders.' : 'Not registered \u2014 approving without line items keeps this out of payment reminders.';
          } catch { invoiceState = 'Registration status is unavailable right now.'; }
        }
        if (url.searchParams.get('pdf') === '1' || access.scope === 'download') {
          try {
            const brand = await brandFor();
            const filename = `${stem(brand)}-${(KIND_LABELS[doc.kind] || doc.kind).replace(/\s+/g, '-').replace(/^./, c => c.toUpperCase())}${doc.reference ? `-${doc.reference}` : (doc.status === 'draft' ? '-draft' : '')}.pdf`;
            const pdfResponse = bytes => new Response(bytes, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `${url.searchParams.get('inline') === '1' ? 'inline' : 'attachment'}; filename="${filename}"`, 'Cache-Control': 'no-store' } });
            // Drafts render on the same stationery as delivery, marked as a review copy.
            if (doc.status === 'draft') {
              const created = new Date(doc.created_at || Date.now());
              return pdfResponse(await renderPdf(doc, { ...draftDates(created), draft: true, brand }));
            }
            // An approved document is issued on its delivery day; while the
            // delivery email is going out, that day is today.
            const issuedAt = new Date(doc.delivered_at || (doc.status === 'sending' ? Date.now() : doc.created_at));
            const issued = localParts(issuedAt).date;
            const due = doc.kind === 'invoice' ? await invoiceDue(doc, issuedAt) : undefined;
            return pdfResponse(await renderPdf(doc, { issued, due, brand: doc.brand || undefined }));
          }
          catch (error) { return json({ error: 'PDF cannot be generated. Edit the draft to use supported characters: ' + error.message }, 400); }
        }
        const face = pageFace(await brandFor());
        const kindName = KIND_LABELS[doc.kind] || doc.kind;
        const pdfHref = `${url.href}&pdf=1`;
        return new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${pageTitle('draft review', env)}</title><style>
:root{--forest:${face.color};--ink:#1D2822;--muted:#4C5C51;--rule:#ABB7AC;--pale:#E9EDE6}
body{font:17px/1.5 Arial,Helvetica,sans-serif;color:var(--ink);max-width:860px;margin:0 auto;padding:24px 18px 64px;background:#fff}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--rule);padding-bottom:12px;margin-bottom:22px}
header img{width:150px;height:auto}.tag{font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:var(--muted)}
h1{font:400 34px/1.15 Georgia,'Times New Roman',serif;margin:0 0 6px}.status{color:var(--muted);margin:0 0 18px}p{overflow-wrap:anywhere}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 22px}.btn,button{display:inline-block;font:bold 15px Arial,Helvetica,sans-serif;padding:11px 18px;border-radius:3px;border:1px solid var(--forest);background:#fff;color:var(--forest);text-decoration:none;cursor:pointer}
.primary{background:var(--forest);color:#fff}button:disabled{opacity:.45;cursor:not-allowed}
fieldset{border:0;border-top:1px solid var(--rule);margin:18px 0 0;padding:12px 0 0}legend{font-size:11px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:var(--muted);padding-right:8px}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 0}input,textarea{box-sizing:border-box;width:100%;font:16px Arial,Helvetica,sans-serif;color:var(--ink);margin:4px 0 0;padding:9px 10px;border:1px solid #C9D1C6;border-radius:3px}
textarea{min-height:320px}textarea.short{min-height:70px}.item{display:grid;grid-template-columns:2fr 3fr .8fr .8fr 1fr 1.3fr 1.2fr;gap:6px;margin:6px 0}.item input{margin:0}
@media(max-width:640px){.item{grid-template-columns:1fr 1fr}.item .wide{grid-column:1/-1}}
table.ledger{width:100%;border-collapse:collapse;margin:8px 0}table.ledger td{padding:8px 6px;border-bottom:1px solid var(--rule)}.r{text-align:right}small{color:var(--muted)}
.note{font-size:13px;color:var(--muted)}</style>
<header>${face.mark}<span class="tag">${esc(kindName)}${doc.reference ? ` ${esc(doc.reference)}` : ''}</span></header><p class="note"><a href="/owner/">Back to your workspace</a></p>
<h1>${esc(doc.title)}</h1><p class="status">${esc(face.name)} · ${esc(doc.kind)} · ${esc(doc.status)} · Customer: ${esc(doc.recipient || 'Not supplied')}</p>
<div class="actions"><a class="btn primary" href="${esc(pdfHref)}&amp;inline=1">View the PDF</a><a class="btn" href="${esc(pdfHref)}">Download PDF</a></div>
<form method="post">${editableItems ? itemsInputs : itemsTable}${doc.kind === 'invoice' ? `<p class="note">${esc(invoiceState)}</p>` : ''}<input type="hidden" name="version" value="${doc.version}">${detailsForm}<fieldset><legend>Wording</legend><label>Title <input name="title" maxlength="160" value="${esc(doc.title)}"${draft ? '' : ' readonly'}></label><label>Content <textarea name="content" maxlength="10000"${draft ? '' : ' readonly'}>${esc(doc.content)}</textarea></label></fieldset>
${draft ? `<div class="actions" style="margin-top:16px"><button name="action" value="edit">Save changes</button>${doc.kind === 'board_request' ? `<button name="action" value="board" ${typeof generateBoard !== 'function' ? 'disabled' : ''}>Generate Board analysis</button>` : ''}<button class="primary" name="action" value="approve" ${!canSendDraft(doc) ? 'disabled' : ''}>${doc.kind === 'board_request' ? 'Approve and email the memo' : 'Approve and email customer'}</button></div>` : ''}</form>
<p class="note">${draft ? `Save changes before you approve; the customer receives exactly the saved PDF.${doc.kind === 'invoice' ? ' When payments are switched on in your workspace, the invoice email and PDF also carry a card pay link.' : ''}` : `This ${esc(kindName.toLowerCase())} ${doc.status === 'cancelled' ? 'was discarded and was not sent' : doc.status === 'sending' ? 'is being sent now' : `was sent${doc.delivered_at ? ` on ${esc(new Date(doc.delivered_at).toLocaleDateString('en-US', { timeZone: 'America/Indianapolis', month: 'long', day: 'numeric', year: 'numeric' }))}` : ''}`}, so it can no longer be changed here.${doc.kind === 'invoice' && doc.status !== 'cancelled' ? ' Payments, voiding and reminders are under Invoices in your workspace.' : ''}</p>`}</html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
      } catch { return json({ error: 'Document action failed; no customer delivery is confirmed.' }, 500); }
    },
  };
}
