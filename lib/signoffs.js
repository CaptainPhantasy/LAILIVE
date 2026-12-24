import { createHmac, createHash } from 'node:crypto';
import { ownerRecipients, loadCompanyRecord, companyBrand } from './company-record.js';
import { sql } from 'drizzle-orm';
import { signOwnerToken } from './owner-documents-core.js';
import { readLink } from './administrator-visits.js';
import { buildStationeryPdf } from './document-stationery.js';
import { renderOwnerDocument, usesLegacyStationery } from './stationery/owner-documents.js';
import { net7Due } from './document-records.js';
import { localParts } from './assistant.js';
import { listJobPhotos, jobPhotoResponse, photoGallery, PHOTO_STYLES } from './job-photos.js';
import { quoteOffer } from './stationery/owner-documents.js';
import { itemsTotalCents } from './document-records.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (html, status = 200) => new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Legacy AI sign-off</title><style>body{font:18px system-ui;max-width:720px;margin:24px auto;padding:16px}h1{font-size:1.4em}pre{white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:8px}input[type=text]{box-sizing:border-box;width:100%;padding:12px;font:18px system-ui;margin:8px 0}button,a.button{display:block;width:100%;box-sizing:border-box;padding:16px;margin:8px 0;font:18px system-ui;border-radius:8px;border:1px solid #ccc;background:#fff}label{display:block;margin:12px 0}p{overflow-wrap:anywhere}${PHOTO_STYLES}</style>${html}</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'" } });

// The customer types their name to accept a delivered document. This records a
// signature receipt and a signed PDF; it does not use a third-party signing service.
const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// On a quote with options or optional extras, the customer picks here, as part of signing.
// No script runs on this page, so each option shows its own price and the extras theirs.
function choicesForm(doc, chosen = {}) {
  const offer = quoteOffer(doc.items);
  if (!offer.mixed) return '';
  const cents = items => money(itemsTotalCents(items));
  const base = itemsTotalCents(offer.included);
  const options = offer.options.length > 1 ? `<fieldset><legend><b>Choose one option</b></legend>${offer.options.map(name => `<label><input type="radio" name="choice" value="${esc(name)}" required${chosen.choice === name ? ' checked' : ''}> <b>${esc(name)}</b>: ${esc(doc.items.filter(item => item.choice === name && !item.optional).map(item => item.description).join(', '))} (${money(base + offer.optionCents(name))} in all)</label>`).join('')}</fieldset>` : '';
  const extras = offer.extras.length ? `<fieldset><legend><b>Optional extras</b> (tick any you want)</legend>${offer.extras.map(({ item, index }) => `<label><input type="checkbox" name="optional" value="${index}"${(chosen.optional || []).includes(index) ? ' checked' : ''}> ${esc(item.description)} (adds ${cents([item])})</label>`).join('')}</fieldset>` : '';
  return options + extras;
}

export function createSignoffHandler({ getDb, mail, env = process.env, now = Date.now, quoteWork = null } = {}) {
  const owners = ownerRecipients({ getDb, env, now });
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= (async () => {
    await db().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_document_signatures (document uuid PRIMARY KEY, signer_name text NOT NULL, signed_at timestamptz NOT NULL DEFAULT now(), signature_hash text NOT NULL, user_agent text NOT NULL DEFAULT '')`));
    await db().execute(sql.raw('ALTER TABLE legacy_document_signatures ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  const getDocument = async id => (await db().execute(sql`SELECT * FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
  const getSignature = async id => (await db().execute(sql`SELECT * FROM legacy_document_signatures WHERE document=${id}::uuid`)).rows[0];
  const itemsText = doc => Array.isArray(doc.items) && doc.items.length ? '\n\nLine items:\n' + doc.items.map(i => `${String(i.qty)} x ${String(i.unit_price)} - ${String(i.description)}`).join('\n') : '';
  // What the customer reads: a quote's option and optional lines are named as such, so no
  // one takes every line for work they are buying. (The signature hash keeps itemsText.)
  const itemsShown = doc => Array.isArray(doc.items) && doc.items.length ? '\n\nLine items:\n' + doc.items.map(i => `${i.choice ? `${String(i.choice)} (choose one): ` : i.optional ? 'Optional extra: ' : ''}${String(i.qty)} x ${String(i.unit_price)} - ${String(i.description)}`).join('\n') : '';
  // The page the customer accepts is the delivered document itself.
  const deliveredPdf = async doc => {
    const issued = localParts(new Date(doc.delivered_at || doc.created_at)).date;
    let due;
    if (doc.kind === 'invoice') {
      try {
        const invoice = (await db().execute(sql`SELECT due_date FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
        due = invoice?.due_date ? (typeof invoice.due_date === 'string' ? invoice.due_date.slice(0, 10) : new Date(invoice.due_date).toISOString().slice(0, 10)) : undefined;
      } catch { /* the invoice table may not exist in a sign-off-only deployment */ }
      due ||= net7Due(new Date(doc.delivered_at || doc.created_at));
    }
    return renderOwnerDocument(doc, { issued, due });
  };
  const signedPdf = async (doc, signature) => {
    const issued = localParts(new Date(doc.delivered_at || doc.created_at)).date;
    let due = null;
    if (doc.kind === 'invoice') {
      try {
        const invoice = (await db().execute(sql`SELECT due_date FROM legacy_invoices WHERE document=${doc.id}::uuid`)).rows[0];
        due = invoice?.due_date ? (typeof invoice.due_date === 'string' ? invoice.due_date : new Date(invoice.due_date).toISOString().slice(0, 10)) : null;
      } catch { /* the invoice table may not exist in a sign-off-only deployment */ }
      due ||= net7Due(new Date(doc.delivered_at || doc.created_at));
    }
    // A quote with options or extras: the signed copy keeps the quote as offered and says
    // what the customer chose and the total they accepted.
    let chosen = '';
    if (doc.kind === 'quote') {
      try {
        const present = (await db().execute(sql`SELECT to_regclass('public.legacy_quote_acceptances') IS NOT NULL AS present`)).rows[0]?.present;
        const accepted = present ? (await db().execute(sql`SELECT selection, total_cents FROM legacy_quote_acceptances WHERE quote=${doc.id}::uuid AND status <> 'reopened'`)).rows[0] : null;
        chosen = acceptedChoiceLine(accepted);
      } catch { /* no acceptance record on this deployment: the signature alone stands */ }
    }
    if (usesLegacyStationery(env)) {
      // The signed copy is the delivered page with the customer's acceptance
      // recorded under it.
      const signedAt = new Date(signature.signed_at);
      const acceptance = [
        `Accepted by ${signature.signer_name}, who typed their name on ${signedAt.toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}.`,
        ...(chosen ? [chosen] : []),
        `Signature record ${String(signature.signature_hash).slice(0, 16)}`,
      ];
      return (await renderOwnerDocument(doc, { issued, due: due || undefined, acceptance })).pdf;
    }
    const body = `${doc.content}\n\nSigned by ${signature.signer_name} on ${new Date(signature.signed_at).toISOString()}${chosen ? `\n${chosen}` : ''}\nSignature record ${String(signature.signature_hash).slice(0, 16)}`;
    return buildStationeryPdf({ kind: doc.kind, title: doc.title, recipient: doc.recipient, reference: doc.reference, issued, due, items: doc.items, body, brand: doc.brand || undefined });
  };

  // The job behind a document, when the document is an invoice registered to one. Its before and
  // after photos are shown to the customer on the sign-off page; a document with no job, or a job
  // with no photos, shows nothing extra.
  // Registering an invoice to a job is bookkeeping; it is not permission to show one customer another
  // customer's photos. The photos are shared only when the job was made for the same customer the
  // document is addressed to: the job's customer email and the document's recipient must both be set
  // and be the same address. The gallery and every single picture go through this one check.
  const jobFor = async doc => {
    const to = String(doc.recipient || '').trim().toLowerCase();
    if (!to) return null;
    try { return (await db().execute(sql`SELECT j.id FROM legacy_invoices i JOIN legacy_jobs j ON j.id=i.job WHERE i.document=${doc.id}::uuid AND NULLIF(to_jsonb(j)->>'customer_email','') IS NOT NULL AND lower(to_jsonb(j)->>'customer_email')=${to}`)).rows[0]?.id || null; }
    catch { return null; }
  };
  const galleryFor = async (doc, tokenValue) => { const job = await jobFor(doc); if (!job) return ''; let photos = []; try { photos = await listJobPhotos(db(), job); } catch { /* the page still opens without them */ } return photoGallery({ photos, href: id => `?token=${encodeURIComponent(tokenValue)}&amp;photo=${id}` }); };
  const signedPage = (doc, tokenValue, gallery = '', said = '') => page(`<h1>Signed</h1><p><b>${esc(doc.title)}</b></p><p>${said ? esc(said) : 'This document was signed by the customer on record. Nothing else is required.'}</p><p><a class="button" href="?token=${encodeURIComponent(tokenValue)}&amp;pdf=1">Download the signed PDF</a></p>${gallery}`);
  const signPage = (doc, tokenValue, data, company = '', gallery = '', problem = '') => page(`${problem ? `<p><b>${esc(problem)}</b></p>` : ''}` + `<h1>${esc(doc.title)}</h1>${company ? `<p>${esc(company)}</p>` : ''}${gallery}${data ? `<p><a class="button" href="?token=${encodeURIComponent(tokenValue)}&amp;pdf=1">Read the full ${esc(doc.kind.replaceAll('_', ' '))} (PDF)</a></p>${data.totals?.length ? `<table>${data.totals.map(row => `<tr><td>${esc(row.label)}</td><td style="text-align:right">${esc(row.amount)}</td></tr>`).join('')}</table>` : ''}${data.until ? `<p>${doc.kind === 'quote' ? 'Valid through' : 'Payment due'}: ${esc(data.until)}</p>` : ''}${data.terms?.length ? `<p><b>Terms</b></p>${data.terms.map(term => `<p>${esc(term)}</p>`).join('')}` : ''}` : ''}<pre>${esc(doc.content + itemsShown(doc))}</pre>
    <form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="action" value="sign">${doc.kind === 'quote' ? choicesForm(doc) : ''}${doc.kind === 'quote' && doc.fields?.until && String(doc.fields.until) < new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Indiana/Indianapolis' }).format(new Date(now())) ? `<p>This quote was valid through ${esc(doc.fields.until)}. You can still accept it; the price will be confirmed with you before any work is booked.</p>` : ''}
    <label>Type your full name to sign <input type="text" name="name" maxlength="120" autocomplete="name" required></label>
    <label><input type="checkbox" name="agree" value="yes" required> I approve this work and accept this document.</label>
    <button>Sign this document</button></form>
    <p><small>Your name and the time are recorded as the signature. This page is not a notary service.</small></p>`);

  return async request => {
    try {
      await ensure();
      const url = new URL(request.url);
      if (request.method === 'GET') {
        const access = await readLink(url.searchParams.get('token'), { getDb, env, now });
        if (!access || access.scope !== 'signoff' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
        const doc = await getDocument(access.id);
        if (!doc) return page('<h1>Document not found</h1>', 404);
        // A photo from the job this document bills, for the customer who holds this link. Only once the
        // owner has delivered the document, and only that job's photos.
        if (url.searchParams.has('photo')) {
          const job = ['sent', 'signed'].includes(doc.status) ? await jobFor(doc) : null;
          return (job && await jobPhotoResponse(db(), { jobId: job, photoId: url.searchParams.get('photo') })) || page('<h1>Photo not found</h1>', 404);
        }
        const signature = await getSignature(doc.id);
        if (signature) {
          if (url.searchParams.get('pdf') !== '1') return signedPage(doc, url.searchParams.get('token'), await galleryFor(doc, url.searchParams.get('token')));
          try { return new Response(await signedPdf(doc, signature), { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="LegacyAI-signed-${doc.id}.pdf"`, 'Cache-Control': 'no-store' } }); }
          catch { return page('<h1>The signed PDF cannot be rendered</h1>', 400); }
        }
        if (doc.status !== 'sent') return page('<h1>This document is not ready to sign</h1><p>The owner has not delivered it yet.</p>', 409);
        if (usesLegacyStationery(env)) {
          let delivered = null;
          try { delivered = await deliveredPdf(doc); } catch { /* the page still shows the wording */ }
          if (url.searchParams.get('pdf') === '1') {
            if (!delivered) return page('<h1>The document PDF cannot be rendered</h1>', 400);
            return new Response(delivered.pdf, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="Legacy-AI-${doc.reference || doc.kind}.pdf"`, 'Cache-Control': 'no-store' } });
          }
          return signPage(doc, url.searchParams.get('token'), delivered?.data, companyBrand(await loadCompanyRecord({ getDb, env })).name, await galleryFor(doc, url.searchParams.get('token')));
        }
        return signPage(doc, url.searchParams.get('token'), undefined, companyBrand(await loadCompanyRecord({ getDb, env })).name, await galleryFor(doc, url.searchParams.get('token')));
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 16000) return json({ error: 'Too large.' }, 413);
      const form = await request.formData();
      const access = await readLink(form.get('token'), { getDb, env, now });
      if (!access || access.scope !== 'signoff' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
      if (form.get('action') !== 'sign') return page('<h1>Unknown action</h1>', 400);
      const doc = await getDocument(access.id);
      if (!doc) return page('<h1>Document not found</h1>', 404);
      if (await getSignature(doc.id)) return signedPage(doc, form.get('token'));
      if (doc.status !== 'sent') return page('<h1>This document is not ready to sign</h1>', 409);
      const name = bounded(form.get('name'), 120);
      if (name.length < 2 || form.get('agree') !== 'yes') return page('<h1>A name and the approval checkbox are required</h1>', 400);
      if (/[^\x09\x0a\x0d\x20-\xff]/.test(name)) return page('<h1>Use Latin characters in the signature name</h1>', 400);
      // A quote's option and extras are checked before anything is signed, so a missing
      // choice sends the customer back to pick, with nothing recorded.
      const selection = { choice: String(form.get('choice') || ''), optional: form.getAll('optional').map(Number).filter(Number.isInteger) };
      if (doc.kind === 'quote' && quoteWork) {
        const { selectLines, newerAcceptedRevision } = await import('./quote-work.js');
        // A newer version of this quote was already accepted: this older one is not signed.
        if (await newerAcceptedRevision(db(), doc)) return page('<h1>A newer version of this quote was already accepted</h1><p>This older version cannot be signed, and nothing was changed. If something looks wrong, reply to the email the quote came with.</p>', 409);
        const picked = selectLines(doc.items, selection);
        if (picked.error && quoteOffer(doc.items).mixed) return signPage(doc, form.get('token'), undefined, '', '', picked.error.replace('Say which one was chosen.', 'Choose one, then sign.'));
      }
      const signedAt = new Date(now()).toISOString();
      const hash = createHmac('sha256', env.RECEPTIONIST_SESSION_SECRET).update(`${doc.id}:${name}:${signedAt}:${createHash('sha256').update(String(doc.content + itemsText(doc)) + (doc.fields ? JSON.stringify(doc.fields) : '')).digest('hex')}`).digest('hex');
      const agent = bounded(request.headers.get('user-agent'), 200);
      // The status change and the signature row commit together. A partial commit
      // would leave the document marked signed with no signature to show for it,
      // and no later attempt could repair it because the status is no longer 'sent'.
      let signed = true;
      await db().transaction(async tx => {
        const claimed = await tx.execute(sql`UPDATE legacy_owner_documents SET status='signed', delivered_at=coalesce(delivered_at, now()) WHERE id=${doc.id}::uuid AND status='sent' RETURNING id`);
        if (!claimed.rows.length) { signed = false; return; }
        await tx.execute(sql`INSERT INTO legacy_document_signatures(document,signer_name,signed_at,signature_hash,user_agent) VALUES (${doc.id}::uuid,${name},${signedAt}::timestamptz,${hash},${agent})`);
      });
      if (!signed) return page('<h1>This document changed</h1><p>It may already be signed or was updated by the owner.</p>', 409);
      try { await Promise.all((await owners()).map(to => mail({ to, subject: `Signed: ${doc.title}`, body: `${doc.title}\n\n${name} signed this document at ${signedAt}.\nSignature record: ${hash.slice(0, 16)}\n\nSigned PDF:\n${url.href.split('?')[0]}?token=${encodeURIComponent(form.get('token'))}&pdf=1`, ...(usesLegacyStationery(env) ? { attachment: { url: `${url.href.split('?')[0]}?token=${encodeURIComponent(form.get('token'))}&pdf=1`, filename: `Legacy-AI-signed-${doc.reference || doc.kind}.pdf` } } : {}) }))); } catch { /* the signature is stored even when mail fails */ }
      // Signing a quote accepts it: the owner's job and invoice are drafted from what was chosen.
      let said = '';
      if (doc.kind === 'quote' && quoteWork) {
        try {
          const accepted = await quoteWork.accept(doc.id, { by: 'customer', via: 'link', signer: name, selection });
          said = accepted.status === 'awaiting_honour' ? accepted.text : accepted.ok ? `Thank you. You accepted this quote${accepted.acceptance?.total_cents ? ` for ${money(accepted.acceptance.total_cents)}` : ''}. We have been told and will be in touch to schedule the work. Nothing more is needed from you now.` : '';
        } catch { /* the signature stands; the owner can accept it from the workspace */ }
      }
      return signedPage({ ...doc, status: 'signed' }, form.get('token'), '', said);
    } catch { return json({ error: 'The sign-off could not be completed.' }, 500); }
  };
}

// The line a signed quote carries when the customer chose an option or extras.
export function acceptedChoiceLine(accepted) {
  if (!accepted || !(accepted.selection?.choice || accepted.selection?.extras?.length)) return '';
  const parts = [accepted.selection.choice, accepted.selection.extras?.length ? `with ${accepted.selection.extras.join(', ')}` : ''].filter(Boolean).join(', ');
  return `Chose ${parts}. Accepted total: ${(Number(accepted.total_cents) / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' })}.`;
}
