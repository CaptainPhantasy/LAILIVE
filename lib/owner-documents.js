import { ownerPinHash } from './owner-pin.js';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { localParts, secretMatches } from './assistant.js';
import { signOwnerToken, readOwnerToken, verifyOwnerPin, documentPdf, pinDigits } from './owner-documents-core.js';
import { readBounded } from './owner-login.js';
import { buildStationeryPdf } from './document-stationery.js';
import { loadCompanyRecord, companyBrand, ownerFacts } from './company-record.js';
import { ensureInvoiceSchema } from './invoices.js';
import { draftItemsSchema, ensureQuoteInquiryRecord, itemsTotalCents, net7Due, nextReference, registerDraftInvoice } from './document-records.js';
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
// JSONB does not preserve object key order, so compare line items by value.
const sameItems = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => ['description', 'qty', 'unit_price'].every(key => String(item?.[key] ?? '') === String(right[index]?.[key] ?? '')));
const swml = text => json({ version: '1.0.0', sections: { main: [{ play: { url: `say:${text}` } }, { hangup: {} }] } });
export async function ensureOwnerDocumentSchema(database) {
  await database.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_documents (id uuid PRIMARY KEY, call_id text NOT NULL, kind text NOT NULL, title text NOT NULL, content text NOT NULL, recipient text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'draft', version integer NOT NULL DEFAULT 1, notified_to text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz)`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS notified_to text[] NOT NULL DEFAULT '{}'`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS items jsonb`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS reference text`));
  await database.execute(sql.raw(`ALTER TABLE legacy_owner_documents ADD COLUMN IF NOT EXISTS brand jsonb`));
  await database.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_pin_attempts (call_id text PRIMARY KEY, attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now())`));
  // scheme 1 counted every attempt; scheme 2 counts wrong attempts only. Old rows
  // keep their history but no longer count against the owner.
  await database.execute(sql.raw('ALTER TABLE legacy_owner_pin_attempts ADD COLUMN IF NOT EXISTS scheme integer NOT NULL DEFAULT 1'));
  await database.execute(sql.raw('ALTER TABLE legacy_owner_documents ENABLE ROW LEVEL SECURITY'));
  await database.execute(sql.raw('ALTER TABLE legacy_owner_pin_attempts ENABLE ROW LEVEL SECURITY'));
}
export function createOwnerDocumentHandler({ getDb, mail, env = process.env, now = Date.now, generateBoard } = {}) {
  let ready;
  const db = () => getDb();
  const ensure = async () => ready ||= ensureOwnerDocumentSchema(db()).catch(error => { ready = null; throw error; });
  const brandFor = async () => { const record = await loadCompanyRecord({ getDb: db, env }); return record.source === 'record' ? companyBrand(record) : undefined; };
  const ownerFor = async () => ownerFacts(await loadCompanyRecord({ getDb: db, env }));
  const token = (payload, ttl) => signOwnerToken({ ...payload, exp: now() + ttl }, env.RECEPTIONIST_SESSION_SECRET);
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const documentUrl = (id, scope = 'review') => `${origin()}/api/frontdesk/document?token=${token({ id, scope }, 7 * 86400000)}`;
  const signoffUrl = id => `${origin()}/api/frontdesk/signoff?token=${token({ id, scope: 'signoff' }, 30 * 86400000)}`;
  const getDocument = async id => (await db().execute(sql`SELECT * FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
  return {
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
          if (!configuredPin || !callId || caller !== owner.mobile) return swml('Owner access is unavailable. Please call Douglas directly.');
          // Keypad presses reach this handler as words when the outer prompt has any
          // speech parameter set. pinDigits accepts either form.
          const digits = pinDigits(input.vars.prompt_value);
          const prior = (await db().execute(sql`SELECT attempts FROM legacy_owner_pin_attempts WHERE call_id=${callId} AND scheme=2`)).rows[0]?.attempts || 0;
          const daily = (await db().execute(sql`SELECT coalesce(sum(attempts),0)::integer AS attempts FROM legacy_owner_pin_attempts WHERE scheme=2 AND created_at > now() - interval '1 day'`)).rows[0]?.attempts || 0;
          // A wrong PIN is what counts against the limits. A correct one ends the
          // call, so it neither consumes the daily budget nor locks the owner out.
          if (prior >= 3 || daily >= 20) return swml('Too many PIN attempts. Try again tomorrow or call Douglas directly.');
          if (!verifyOwnerPin(digits, configuredPin)) {
            await db().execute(sql`INSERT INTO legacy_owner_pin_attempts(call_id,attempts,scheme) VALUES (${callId},1,2) ON CONFLICT(call_id) DO UPDATE SET attempts=legacy_owner_pin_attempts.attempts+1,scheme=2`);
            return swml('Owner access was not verified. Please call Douglas directly.');
          }
          await db().execute(sql`DELETE FROM legacy_owner_pin_attempts WHERE call_id=${callId}`);
          const session = token({ callId, scope: 'dictate' }, 10 * 60000);
          return json({ version: '1.0.0', sections: { main: [{ unset: ['prompt_value', 'prompt_value_raw'] }, { record_call: { format: 'mp3', stereo: true, beep: true, max_length: 360 } }, { ai: {
            languages: [{ name: 'English', code: 'en-US', voice: 'openai.alloy' }],
            prompt: { text: 'You are Darla speaking to verified owner Douglas. Collect a field report, quote, invoice draft, or question for The Board. Do not add facts or prices. Confirm dictated wording and intended customer email. Invoices are MANUAL: draft only, Net 7, no service tax per owner instructions. For a quote or invoice you may also list the confirmed line items exactly as Douglas stated them; never invent prices. Call save_owner_draft once after confirmation. Tell Douglas the result accurately. A Board request is captured for review; the review page can generate the analysis.' },
            SWAIG: { functions: [{ function: 'save_owner_draft', description: 'Save confirmed owner dictation as a draft and email owner review link. Does not send to customer.', web_hook_url: `${origin()}/api/frontdesk/owner?session=${session}`, parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['field_report', 'quote', 'invoice', 'board_request'] }, title: { type: 'string' }, content: { type: 'string' }, recipient: { type: 'string' }, items: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object', properties: { description: { type: 'string' }, qty: { type: 'number' }, unit_price: { type: 'number' } }, required: ['description', 'qty', 'unit_price'] } } }, required: ['kind', 'title', 'content'] } }] },
          } }] } });
        }
        const session = requestSession;
        const callId = bounded(input.call_id || input.call?.call_id, 120);
        if (!session || session.scope !== 'dictate' || session.callId !== callId) return json({ response: 'Owner verification is required. No draft was saved.' }, 401);
        const args = input.argument?.parsed?.[0] || input.argument?.parsed || input.argument || input.arguments || {};
        if (!['field_report', 'quote', 'invoice', 'board_request'].includes(args.kind)) return json({ response: 'A valid document type is required.' }, 400);
        // Optional structured items for quote/invoice dictation. A bad items field
        // rejects that field only; a prose-only draft always keeps saving.
        let items = null;
        if (args.items !== undefined && args.items !== null) {
          if (!['quote', 'invoice'].includes(args.kind)) return json({ response: 'Line items can only be saved with a quote or an invoice.' }, 400);
          let candidate = args.items;
          if (typeof candidate === 'string') { try { candidate = JSON.parse(candidate); } catch { candidate = null; } }
          const parsed = candidate ? draftItemsSchema.safeParse(candidate) : null;
          if (!parsed?.success) return json({ response: 'The line items could not be read. Each item needs a description, a quantity, and a price — or save the draft without items.' }, 400);
          items = parsed.data;
          if (['quote', 'invoice'].includes(args.kind)) {
            const totalCents = itemsTotalCents(items);
            if (totalCents > 100000000) return json({ response: 'The line items total exceeds the $1,000,000.00 register cap. Split the document into smaller invoices and save again.' }, 400);
          }
        }
        const content = bounded(args.content, 10000), title = bounded(args.title, 160), recipient = bounded(args.recipient, 254);
        if (!title || !content || (recipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))) return json({ response: 'The title, dictation, or recipient is invalid.' }, 400);
        try { documentPdf(title, ''); } catch { return json({ response: 'The title contains characters the PDF cannot render. Use Latin-1 characters and save again.' }, 400); }
        if (items) try {
          // Preflight against the actual delivery renderer: the branded stationery
          // rejects glyphs its embedded fonts cannot print, before the draft exists.
          await buildStationeryPdf({ kind: args.kind, title, recipient: recipient || undefined, reference: undefined, issued: net7Due(new Date()), due: args.kind === 'invoice' ? net7Due(new Date()) : undefined, items, body: content, brand: await brandFor() });
        } catch (error) {
          if (error?.status === 400) return json({ response: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
          return json({ response: 'The branded preview could not be generated right now. Save again, or approve from the review page.' }, 500);
        }
        // Stable call+content identity prevents repeated SWAIG submissions duplicating a draft.
        // Validated items join the digest in canonical key order, so identical retries
        // dedupe while differing items create distinct drafts.
        const digest = createHash('sha256').update(`${callId}:${args.kind}:${title}:${content}:${recipient}${items ? `:${JSON.stringify(items)}` : ''}`).digest('hex');
        const id = `${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
        const created = await db().execute(sql`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,items) VALUES (${id}::uuid,${callId},${args.kind},${title},${content},${recipient},${items ? JSON.stringify(items) : null}::jsonb) ON CONFLICT DO NOTHING RETURNING id`);
        const doc = await getDocument(id);
        const missing = owner.addresses.filter(to => !doc.notified_to?.includes(to));
        const url = documentUrl(id);
        const deliveries = await Promise.all(missing.map(async to => {
          // Claim the address atomically before sending so concurrent identical
          // requests cannot email the same owner twice.
          const claim = await db().execute(sql`UPDATE legacy_owner_documents SET notified_to=array_append(notified_to,${to}) WHERE id=${id}::uuid AND NOT (${to}=ANY(notified_to)) RETURNING id`);
          if (!claim.rows.length) return false;
          try {
            await mail({ to, subject: `Draft for approval: ${title}`, replyTo: `reply+${id}@${env.FRONTDESK_REPLY_DOMAIN || 'legacyai.space'}`, body: `Your ${args.kind.replaceAll('_', ' ')} was saved.\n\n${content}\n\nReview, edit, download PDF, or approve customer delivery:\n${url}\n\nReply to this email to request an edit.\n\nNothing has been sent to a customer.${args.kind === 'board_request' ? '\nOpen the review link and choose Generate Board analysis.' : ''}` });
            return true;
          } catch {
            try { await db().execute(sql`UPDATE legacy_owner_documents SET notified_to=array_remove(notified_to,${to}) WHERE id=${id}::uuid`); } catch { /* the claim stays; a retry will not resend this address */ }
            return false;
          }
        }));
        const notifiedCount = owner.addresses.length - missing.length + deliveries.filter(delivered => delivered).length;
        return json({ response: `${created.rows.length ? 'Your draft was saved.' : 'This draft was already saved; no duplicate was created.'}${notifiedCount === owner.addresses.length ? ' The review link was emailed.' : ' Review email is incomplete; repeat the dictation to retry notification.'} Nothing was sent to the customer.` });
      } catch { return json({ response: 'The owner action failed. No customer delivery is confirmed.' }, 500); }
    },
    document: async request => {
      try {
        const url = new URL(request.url), access = readOwnerToken(url.searchParams.get('token'), env.RECEPTIONIST_SESSION_SECRET, now());
        if (!access || !['review', 'download'].includes(access.scope) || !/^[a-f0-9-]{36}$/.test(access.id || '')) return json({ error: 'Review link is invalid or expired.' }, 401);
        await ensure(); let doc = await getDocument(access.id);
        if (!doc) return json({ error: 'Document not found.' }, 404);
        if (request.method === 'POST') {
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
              const descriptions = form.getAll('item_description'), quantities = form.getAll('item_qty'), prices = form.getAll('item_unit_price');
              const zipped = descriptions.map((d, i) => ({ description: String(d ?? '').trim(), qty: String(quantities[i] ?? '').trim(), unit_price: String(prices[i] ?? '').trim() })).filter(row => row.description !== '');
              if (zipped.length) {
                const parsedItems = draftItemsSchema.safeParse(zipped);
                if (!parsedItems.success) return json({ error: 'A line item is invalid: ' + parsedItems.error.issues[0].message }, 400);
                items = parsedItems.data;
              } else {
                // Every description was cleared: save the document as prose-only.
                items = null;
              }
            }
            // The dictation path caps the total and preflights the branded renderer;
            // an edit must meet the same two checks before it is stored.
            if (itemsSubmitted && items) {
              if (itemsTotalCents(items) > 100000000) return json({ error: 'The line items total exceeds the $1,000,000.00 register cap. Split the document into smaller invoices and save again.' }, 400);
              try {
                await buildStationeryPdf({ kind: doc.kind, title, recipient: doc.recipient || undefined, reference: undefined, issued: net7Due(new Date()), due: doc.kind === 'invoice' ? net7Due(new Date()) : undefined, items, body: content, brand: await brandFor() });
              } catch (error) {
                if (error?.status === 400) return json({ error: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
                return json({ error: 'The branded preview could not be generated right now. Save again, or approve from the review page.' }, 500);
              }
            }
            try { documentPdf(title, ''); } catch { return json({ error: 'The title contains characters the PDF cannot render. Use Latin-1 characters and save again.' }, 400); }
            const storedItems = itemsSubmitted ? (items ? JSON.stringify(items) : null) : (doc.items == null ? null : JSON.stringify(doc.items));
            const updated = await db().execute(sql`UPDATE legacy_owner_documents SET title=${title},content=${content},items=${storedItems}::jsonb,version=version+1 WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
            if (!updated.rows.length) return json({ error: 'This review page is out of date. Reload the draft before continuing.' }, 409);
          } else if (form.get('action') === 'approve') {
            if (!doc.recipient || doc.kind === 'board_request') return json({ error: 'Customer email is required; Board requests are owner-only.' }, 400);
            // Browsers submit textarea values with CRLF; stored dictated content uses LF.
            if (bounded(form.get('content'), 10000).replace(/\r\n/g, '\n') !== doc.content || bounded(form.get('title'), 160) !== doc.title) return json({ error: 'Save your reviewed title and content before approving.' }, 409);
            // The review form submits the line-item inputs. Approval must use the items
            // the owner is looking at, so refuse when they differ from the stored draft.
            if (['quote', 'invoice'].includes(doc.kind) && form.getAll('item_description').length) {
              const descriptions = form.getAll('item_description'), quantities = form.getAll('item_qty'), prices = form.getAll('item_unit_price');
              const zipped = descriptions.map((d, i) => ({ description: String(d ?? '').trim(), qty: String(quantities[i] ?? '').trim(), unit_price: String(prices[i] ?? '').trim() })).filter(row => row.description !== '');
              const parsedItems = zipped.length ? draftItemsSchema.safeParse(zipped) : { success: true, data: [] };
              if (!parsedItems.success) return json({ error: 'A line item is invalid: ' + parsedItems.error.issues[0].message }, 400);
              const storedForCheck = Array.isArray(doc.items) ? doc.items : [];
              if (!sameItems(parsedItems.data, storedForCheck)) return json({ error: 'Save your reviewed line items before approving.' }, 409);
            }
            // Approval must validate exactly what delivery renders: the branded
            // stationery, including the line items. The plain draft preview has its
            // own fallback and is not the delivery format.
            try { await buildStationeryPdf({ kind: doc.kind, title: doc.title, recipient: doc.recipient || undefined, reference: doc.reference || undefined, issued: net7Due(new Date()), due: doc.kind === 'invoice' ? net7Due(new Date()) : undefined, items: doc.items, body: doc.content, brand: await brandFor() }); }
            catch (error) {
              if (error?.status === 400) return json({ error: 'A line item or character cannot be printed in the branded document: ' + error.message }, 400);
              return json({ error: 'The branded document cannot be generated right now. Edit the draft and try again.' }, 500);
            }
            const approvalBrand = await brandFor();
            const claim = await db().execute(sql`UPDATE legacy_owner_documents SET status='sending',brand=${approvalBrand ? JSON.stringify(approvalBrand) : null}::jsonb WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
            if (!claim.rows.length) return json({ error: 'Delivery already started.' }, 409);
            try {
              // A structured-record validation failure happens before any customer
              // email; the catch below returns the draft to editable instead of
              // leaving it locked in 'sending'.
              if (['quote', 'invoice'].includes(doc.kind)) {
                if (doc.kind === 'invoice') await registerDraftInvoice(db(), { document: doc.id, items: doc.items });
                if (doc.kind === 'quote') await ensureQuoteInquiryRecord(db(), { sourceId: doc.id, email: doc.recipient, message: `${doc.title}\n${doc.content}` });
                const reference = await nextReference(db(), doc.kind);
                await db().execute(sql`UPDATE legacy_owner_documents SET reference=${reference} WHERE id=${doc.id}::uuid`);
              }
              await mail({ to: doc.recipient, subject: doc.title, body: `${doc.title}\nLegacy AI LLC\n\n${doc.content}\n\nDownload PDF: ${documentUrl(doc.id, 'download')}\n\nSign off on this ${doc.kind.replaceAll('_', ' ')} (type your name to accept):\n${signoffUrl(doc.id)}` });
              await db().execute(sql`UPDATE legacy_owner_documents SET status='sent',delivered_at=now() WHERE id=${doc.id}::uuid`);
            } catch (error) {
              // A validation failure happens before any customer email. Return the
              // draft to editable instead of leaving it locked in 'sending'.
              if (error?.status) {
                try { await db().execute(sql`UPDATE legacy_owner_documents SET status='draft' WHERE id=${doc.id}::uuid AND status='sending'`); } catch { /* stays locked; a retry cannot double-send */ }
                return json({ error: error.message || 'The reviewed details must be corrected before delivery.' }, error.status);
              }
              return json({ error: 'Delivery outcome is uncertain. The draft is preserved and locked against duplicate sends; inspect the email provider before retrying.' }, 502);
            }
          } else if (form.get('action') === 'board') {
            if (doc.kind !== 'board_request') return json({ error: 'Board analysis is only available for a Board question.' }, 400);
            if (typeof generateBoard !== 'function') return json({ error: 'Board generation is not connected.' }, 503);
            let analysis;
            try { analysis = bounded(await generateBoard(doc.content), 20000); } catch { return json({ error: 'Board analysis could not be generated. The question is preserved.' }, 502); }
            if (!analysis) return json({ error: 'Board analysis was empty. The question is preserved.' }, 502);
            // The PDF renderer is Latin-1 only; replace unsupported characters
            // before storing so the memo can always be downloaded later.
            const memo = `Question:\n${doc.content}\n\nBoard analysis:\n${analysis}`.replace(/[^\x09\x0a\x0d\x20-\xff]/g, '?');
            try { documentPdf(doc.title, memo); } catch { return json({ error: 'Board analysis cannot be rendered as a PDF. Edit the question and try again.' }, 400); }
            const updated = await db().execute(sql`UPDATE legacy_owner_documents SET content=${memo},version=version+1 WHERE id=${doc.id}::uuid AND status='draft' AND version=${version} RETURNING id`);
            if (!updated.rows.length) return json({ error: 'This review page is out of date. Reload the draft before continuing.' }, 409);
            let emailed = true;
            try {
              const boardOwner = await ownerFor();
              await Promise.all(boardOwner.addresses.map(to => mail({ to, subject: `Board memo: ${doc.title}`, body: `${memo}\n\nDownload PDF: ${documentUrl(doc.id, 'download')}` })));
            } catch { emailed = false; }
            return Response.redirect(`${url.href}${emailed ? '' : '&email=failed'}`, 303);
          } else return json({ error: 'Invalid action.' }, 400);
          return Response.redirect(url.href, 303);
        }
        if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
        const itemsInputs = Array.isArray(doc.items) && doc.items.length
          ? `<label>Line items</label>${doc.items.map((i, index) => `<div style="display:flex;gap:8px"><input name="item_description" maxlength="200" value="${esc(i.description)}" aria-label="Item ${index + 1} description"><input name="item_qty" maxlength="20" value="${esc(String(i.qty))}" aria-label="Item ${index + 1} quantity" style="width:90px"><input name="item_unit_price" maxlength="20" value="${esc(String(i.unit_price))}" aria-label="Item ${index + 1} unit price" style="width:120px"></div>`).join('')}<div style="display:flex;gap:8px"><input name="item_description" maxlength="200" placeholder="New item description" aria-label="New item description"><input name="item_qty" maxlength="20" placeholder="Qty" aria-label="New item quantity" style="width:90px"><input name="item_unit_price" maxlength="20" placeholder="Unit price" aria-label="New item unit price" style="width:120px"></div>`
          : '';
        const itemsTable = Array.isArray(doc.items) && doc.items.length
          ? `<table style="width:100%;border-collapse:collapse;margin:8px 0">${doc.items.map(i => `<tr><td style="padding:4px 8px 4px 0">${esc(i.description)}</td><td style="padding:4px;text-align:right">${esc(String(i.qty))}</td><td style="padding:4px;text-align:right">${esc(String(i.unit_price))}</td></tr>`).join('')}</table>`
          : '';
        const editableItems = doc.status === 'draft' && ['quote', 'invoice'].includes(doc.kind) && Array.isArray(doc.items) && doc.items.length > 0;
        let invoiceState = '';
        if (doc.kind === 'invoice') {
          try {
            const registered = (await db().execute(sql`SELECT 1 AS one FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
            invoiceState = registered ? 'Registered for payment reminders.' : 'Not registered \u2014 approving without line items keeps this out of payment reminders.';
          } catch { invoiceState = 'Registration status is unavailable right now.'; }
        }
        if (url.searchParams.get('pdf') === '1' || access.scope === 'download') {
          try {
            // Structured drafts use the same branded renderer as delivery, so an item
            // the renderer accepts can always be downloaded for review. Drafts without
            // line items keep the plain review copy.
            if (doc.status === 'draft') {
              if (Array.isArray(doc.items) && doc.items.length) {
                const brandedDraft = await buildStationeryPdf({ kind: doc.kind, title: doc.title, recipient: doc.recipient, reference: doc.reference || undefined, issued: localParts(new Date(doc.created_at)).date, due: doc.kind === 'invoice' ? net7Due(new Date(doc.created_at)) : undefined, items: doc.items, body: doc.content, brand: await brandFor() });
                return new Response(brandedDraft, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="LegacyAI-${doc.kind}-${doc.id}.pdf"`, 'Cache-Control': 'no-store' } });
              }
              try {
                return new Response(documentPdf(doc.title, doc.content), { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="LegacyAI-${doc.kind}-${doc.id}.pdf"`, 'Cache-Control': 'no-store' } });
              } catch {
                // The plain renderer is Latin-1 only; fall back to the branded
                // renderer so any content dictation accepted can still be reviewed.
                const brandedDraft = await buildStationeryPdf({ kind: doc.kind, title: doc.title, recipient: doc.recipient, reference: doc.reference || undefined, issued: localParts(new Date(doc.created_at)).date, due: doc.kind === 'invoice' ? net7Due(new Date(doc.created_at)) : undefined, items: doc.items, body: doc.content, brand: await brandFor() });
                return new Response(brandedDraft, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="LegacyAI-${doc.kind}-${doc.id}.pdf"`, 'Cache-Control': 'no-store' } });
              }
            }
            const issued = localParts(new Date(doc.delivered_at || doc.created_at)).date;
            let due = null;
            if (doc.kind === 'invoice') {
              await ensureInvoiceSchema(db());
              const invoice = (await db().execute(sql`SELECT due_date FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
              due = invoice?.due_date ? (typeof invoice.due_date === 'string' ? invoice.due_date : new Date(invoice.due_date).toISOString().slice(0, 10)) : net7Due(new Date(doc.delivered_at || doc.created_at));
            }
            const branded = await buildStationeryPdf({ kind: doc.kind, title: doc.title, recipient: doc.recipient, reference: doc.reference, issued, due, items: doc.items, body: doc.content, brand: doc.brand || undefined });
            return new Response(branded, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="LegacyAI-${doc.kind}-${doc.id}.pdf"`, 'Cache-Control': 'no-store' } });
          }
          catch (error) { return json({ error: 'PDF cannot be generated. Edit the draft to use supported characters: ' + error.message }, 400); }
        }
        return new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Legacy AI draft review</title><style>body{font:18px system-ui;max-width:800px;margin:32px auto;padding:16px}input,textarea{box-sizing:border-box;width:100%;font:16px system-ui;margin:8px 0}textarea{min-height:400px}button,a{display:inline-block;padding:12px;margin:8px 4px}p{overflow-wrap:anywhere}</style><h1>${esc(doc.title)}</h1><p>Legacy AI LLC · ${esc(doc.kind)} · ${esc(doc.status)}</p><p>Customer: ${esc(doc.recipient || 'Not supplied')}</p><form method="post">${editableItems ? itemsInputs : itemsTable}${doc.kind === 'invoice' ? `<p>${esc(invoiceState)}</p>` : ''}<input type="hidden" name="version" value="${doc.version}"><label>Title <input name="title" maxlength="160" value="${esc(doc.title)}"></label><label>Content <textarea name="content" maxlength="10000">${esc(doc.content)}</textarea></label><button name="action" value="edit" ${doc.status !== 'draft' ? 'disabled' : ''}>Save changes</button><button name="action" value="board" ${doc.status !== 'draft' || doc.kind !== 'board_request' || typeof generateBoard !== 'function' ? 'disabled' : ''}>Generate Board analysis</button><button name="action" value="approve" ${doc.status !== 'draft' || !doc.recipient || doc.kind === 'board_request' ? 'disabled' : ''}>Approve and email customer</button></form><a href="${esc(url.href)}&amp;pdf=1">Download PDF</a><p>Invoices are manual drafts; no Stripe invoice or payment is created.</p></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
      } catch { return json({ error: 'Document action failed; no customer delivery is confirmed.' }, 500); }
    },
  };
}
