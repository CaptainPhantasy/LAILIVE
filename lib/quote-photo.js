import { randomUUID } from 'node:crypto';
import { ownerRecipients, loadCompanyRecord, trustedCompanyName } from './company-record.js';
import { generateText } from 'ai';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { ownerNoticeAddresses } from './company-record.js';
import { secretMatches } from './assistant.js';
import { signOwnerToken, readOwnerToken } from './owner-documents-core.js';
import { ensureQuoteInquiryRecord, nextReference } from './document-records.js';
import { usesLegacyStationery, photoQuoteToKit, customerDocumentEmail } from './stationery/owner-documents.js';
import { normalizeDocument } from './stationery/contract.js';
import { renderStationery } from './stationery/layout.js';
import { localParts } from './assistant.js';
import { createAppGateway, gatewayProviderOptions } from './gateway.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (html, status = 200) => new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Legacy AI photo quote</title><style>body{font:18px system-ui;max-width:720px;margin:24px auto;padding:16px}h1{font-size:1.4em}img{max-width:100%;border-radius:8px}textarea{box-sizing:border-box;width:100%;min-height:160px;font:16px system-ui}input[type=text]{box-sizing:border-box;width:100%;padding:12px;font:18px system-ui;margin:8px 0}button{display:block;width:100%;box-sizing:border-box;padding:16px;margin:10px 0;font:18px system-ui;border-radius:8px;border:1px solid #ccc;background:#fff}pre{white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:8px}p{overflow-wrap:anywhere}</style>${html}</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
const MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

// A photo and the owner's note become a draft the owner must price. The optional
// vision description never states measurements, quantities, or prices.
export function createPhotoDescriber({ env = process.env, generate = generateText, gateway = createAppGateway(env) } = {}) {
  return async function describe({ mime, base64, note }) {
    if (!env.QUOTE_VISION_MODEL) throw new Error('No vision model is configured.');
    const result = await generate({
      model: gateway(env.QUOTE_VISION_MODEL),
      maxOutputTokens: 400,
      maxRetries: 0,
      timeout: 45000,
      providerOptions: gatewayProviderOptions(),
      instructions: 'Describe only the conditions visible in the photo for a contractor preparing a quote. Never state measurements, quantities, material specifications, prices, or a diagnosis you cannot see. If the photo is unclear, say so plainly. Return plain text under 120 words.',
      messages: [{ role: 'user', content: [{ type: 'text', text: `Owner note: ${note || '(none)'}` }, { type: 'image', image: Buffer.from(base64, 'base64'), mediaType: mime }] }],
    });
    const text = String(result.text || '').trim();
    if (!text) throw new Error('The description was empty.');
    return text;
  };
}

export function createQuotePhotoHandler({ getDb, mail, env = process.env, now = Date.now, describe = createPhotoDescriber({ env }) } = {}) {
  const owners = ownerRecipients({ getDb, env, now });
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= (async () => {
    await db().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_quote_photos (id uuid PRIMARY KEY, filename text NOT NULL, mime text NOT NULL, photo text NOT NULL, note text NOT NULL DEFAULT '', description text NOT NULL DEFAULT '', quote text NOT NULL DEFAULT '', price_cents integer, customer_email text NOT NULL DEFAULT '', sent_at timestamptz, status text NOT NULL DEFAULT 'draft', created_at timestamptz NOT NULL DEFAULT now())`));
    await db().execute(sql.raw(`ALTER TABLE legacy_quote_photos ADD COLUMN IF NOT EXISTS customer_email text NOT NULL DEFAULT ''`));
    await db().execute(sql.raw('ALTER TABLE legacy_quote_photos ADD COLUMN IF NOT EXISTS sent_at timestamptz'));
    await db().execute(sql.raw('ALTER TABLE legacy_quote_photos ADD COLUMN IF NOT EXISTS reference text'));
    await db().execute(sql.raw('ALTER TABLE legacy_quote_photos ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const link = id => `${origin()}/api/frontdesk/quote-photo?token=${signOwnerToken({ id, scope: 'quote-photo', exp: now() + 14 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET)}`;
  // The customer's copy is reachable only as a PDF: its token cannot open the
  // owner's pricing page.
  const pdfLink = id => `${origin()}/api/frontdesk/quote-photo?token=${signOwnerToken({ id, scope: 'quote-photo-pdf', exp: now() + 60 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET)}&pdf=1`;
  const quotePdf = async row => {
    const issued = localParts(new Date(row.sent_at || now())).date;
    const data = normalizeDocument(photoQuoteToKit(row, { issued, reference: row.reference }));
    return { data, pdf: await renderStationery(data) };
  };
  const getRow = async id => (await db().execute(sql`SELECT * FROM legacy_quote_photos WHERE id=${id}::uuid`)).rows[0];
  const money = cents => cents === null || cents === undefined ? 'Not priced' : `$${(Number(cents) / 100).toFixed(2)}`;
  const view = (row, tokenValue, message = '') => page(`<h1>Photo quote draft</h1>${message ? `<p><b>${esc(message)}</b></p>` : ''}
    <p><b>Owner note:</b> ${esc(row.note || '(none)')}</p>
    ${row.description ? `<p><b>Visible conditions:</b></p><pre>${esc(row.description)}</pre>` : '<p><small>No photo description was generated. Describe what you see in the quote.</small></p>'}
    <p><img alt="Job photo" src="?token=${encodeURIComponent(tokenValue)}&amp;photo=1"></p>
    ${row.status === 'sent' ? `<p><b>Sent to ${esc(row.customer_email)}</b></p><pre>${esc(row.quote)}</pre><p>${esc(money(row.price_cents))}</p>` : `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="action" value="save">
    <label>Quote text <textarea name="quote" maxlength="4000">${esc(row.quote)}</textarea></label>
    <label>Price in dollars <input type="text" name="price" value="${row.price_cents === null ? '' : (row.price_cents / 100).toFixed(2)}" placeholder="0.00"></label>
    <button>Save priced quote</button></form>`}
    ${row.status === 'priced' ? `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="action" value="send">
    <label>Customer email <input type="text" name="customer_email" value="${esc(row.customer_email)}" placeholder="customer@example.com"></label>
    <button>Send this quote to the customer</button></form>` : ''}
    <p>Status: <b>${esc(row.status)}</b> · ${esc(money(row.price_cents))}</p>
    <p><small>You set every price. The customer sees only the approved quote text. No payment is taken.</small></p>`);

  return async request => {
    try {
      await ensure();
      const url = new URL(request.url);
      if (request.method === 'GET') {
        const access = readOwnerToken(url.searchParams.get('token'), env.RECEPTIONIST_SESSION_SECRET, now());
        if (!access || !['quote-photo', 'quote-photo-pdf'].includes(access.scope) || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
        const row = await getRow(access.id);
        if (!row) return page('<h1>Draft not found</h1>', 404);
        if (url.searchParams.get('pdf') === '1') {
          if (!usesLegacyStationery(env) || row.price_cents === null || row.price_cents === undefined) return page('<h1>No priced quote yet</h1>', 404);
          try { const { pdf } = await quotePdf(row); return new Response(pdf, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="Legacy-AI-Quote${row.reference ? `-${row.reference}` : ''}.pdf"`, 'Cache-Control': 'no-store' } }); }
          catch (error) { return page(`<h1>The quote PDF cannot be made</h1><p>${esc(error?.message || '')}</p>`, error?.status || 500); }
        }
        if (access.scope !== 'quote-photo') return page('<h1>This link is not valid</h1>', 401);
        if (url.searchParams.get('photo') === '1') {
          try { return new Response(Buffer.from(row.photo, 'base64'), { headers: { 'Content-Type': row.mime, 'Cache-Control': 'private, max-age=60', 'X-Content-Type-Options': 'nosniff' } }); }
          catch { return page('<h1>Photo unavailable</h1>', 404); }
        }
        return view(row, url.searchParams.get('token'));
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 3600000) return json({ error: 'Too large.' }, 413);
      if (request.headers.get('content-type')?.includes('application/json')) {
        if (!env.QUOTE_SECRET && !env.RECEPTIONIST_WEBHOOK_SECRET) return json({ error: 'Not authorized.' }, 401);
        if (!frontdeskSecret(request).some(value => secretMatches(value, env.QUOTE_SECRET || env.RECEPTIONIST_WEBHOOK_SECRET))) return json({ error: 'Not authorized.' }, 401);
        const raw = await request.text();
        if (Buffer.byteLength(raw) > 3600000) return json({ error: 'Too large.' }, 413);
        const input = JSON.parse(raw);
        if (input.action && input.action !== 'upload') return json({ error: 'Unknown action.' }, 400);
        const filename = bounded(input.filename, 120) || 'photo', mime = bounded(input.mime, 40), note = bounded(input.note, 2000);
        if (!MIME[mime]) return json({ error: 'Use a JPEG, PNG, or WebP photo.' }, 400);
        const base64 = String(input.data || '').replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return json({ error: 'The photo data is not valid base64.' }, 400);
        const bytes = Buffer.from(base64, 'base64').length;
        if (bytes < 100) return json({ error: 'The photo is empty.' }, 400);
        if (bytes > 2500000) return json({ error: 'The photo must be 2.5 MB or smaller.' }, 413);
        const customerEmail = bounded(input.customer_email, 254).toLowerCase();
        if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return json({ error: 'That customer email is not valid.' }, 400);
        // A caller that holds the secret may name the draft (so the same request
        // made again finds its one draft instead of making another) and may send
        // the owner's notice itself (notify: false), to the owner it has verified.
        const givenId = typeof input.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.id) ? input.id : '';
        if (givenId) {
          const existing = await getRow(givenId);
          if (existing) return json({ ok: true, id: givenId, status: existing.status, described: Boolean(existing.description), description: existing.description || '', existing: true, notified: null });
        }
        let description = '', described = false;
        try { description = bounded(await describe({ mime, base64, note }), 4000); described = Boolean(description); }
        catch (error) { try { console.info(JSON.stringify({ event: 'quote_photo_description_failed', name: error?.name || 'Error', message: String(error?.message || '').slice(0, 160) })); } catch { /* logging must not block the upload */ } }
        const id = givenId || randomUUID();
        await db().execute(sql`INSERT INTO legacy_quote_photos(id,filename,mime,photo,note,description,customer_email) VALUES (${id}::uuid,${filename},${mime},${base64},${note},${description},${customerEmail}) ON CONFLICT (id) DO NOTHING`);
        if (input.notify === false) return json({ ok: true, id, status: 'draft', described, description, notified: null });
        const photoLink = link(id);
        // notified tells the caller whether the draft link reached the owner, so
        // a caller that can retry (the email intake) sends it again itself.
        let notified = true;
        try { await Promise.all((await ownerNoticeAddresses({ getDb, env })).map(to => mail({ to, subject: `Photo quote draft: ${filename}`, body: `A photo quote draft is ready to price.\n\nNote: ${note || '(none)'}\n${description ? `\nVisible conditions:\n${description}\n` : '\nNo description was generated.\n'}\nOpen the draft:\n${photoLink}\n\nSet every price yourself. Nothing was sent to a customer.` }))); } catch { notified = false; /* the draft stands even when mail fails */ }
        return json({ ok: true, id, status: 'draft', described, notified });
      }
      const form = await request.formData();
      const access = readOwnerToken(form.get('token'), env.RECEPTIONIST_SESSION_SECRET, now());
      if (!access || access.scope !== 'quote-photo' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
      const action = form.get('action');
      if (!['save', 'send'].includes(action)) return page('<h1>Unknown action</h1>', 400);
      const row = await getRow(access.id);
      if (!row) return page('<h1>Draft not found</h1>', 404);
      if (action === 'save') {
        if (row.status === 'sent') return view(row, form.get('token'), 'This quote was already sent and cannot be edited.');
        const quote = bounded(form.get('quote'), 4000), priceText = bounded(form.get('price'), 12);
        if (quote.length < 10) return page('<h1>Write the quote before saving</h1>', 400);
        if (!/^\d{1,7}(\.\d{1,2})?$/.test(priceText)) return page('<h1>Enter a price like 450.00</h1>', 400);
        const cents = Math.round(Number(priceText) * 100);
        await db().execute(sql`UPDATE legacy_quote_photos SET quote=${quote},price_cents=${cents},status='priced' WHERE id=${row.id}::uuid`);
        try { await Promise.all((await ownerNoticeAddresses({ getDb, env })).map(to => mail({ to, subject: `Quote priced: ${row.filename}`, body: `The photo quote is priced at ${money(cents)}.\n\n${quote}\n\nNothing was sent to a customer.` }))); } catch { /* the saving stands even when mail fails */ }
        return view({ ...row, quote, price_cents: cents, status: 'priced' }, form.get('token'), 'Quote saved.');
      }
      if (row.status === 'sent' || row.sent_at) return view(row, form.get('token'), 'This quote was already sent.');
      if (row.status !== 'priced') return page('<h1>Price the quote before sending</h1>', 409);
      const customerEmail = bounded(form.get('customer_email'), 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return page('<h1>Enter a valid customer email</h1>', 400);
      // The letterhead copy must render before the quote is marked sent, so a
      // character the stationery cannot print leaves the quote editable.
      if (usesLegacyStationery(env)) {
        try { await quotePdf({ ...row, customer_email: customerEmail }); }
        catch (error) { return view(row, form.get('token'), `The quote cannot be printed on the letterhead: ${error?.message || 'unknown error'} Edit the quote text and save it again.`); }
      }
      const claimed = await db().execute(sql`UPDATE legacy_quote_photos SET status='sent',sent_at=now(),customer_email=${customerEmail} WHERE id=${row.id}::uuid AND status='priced' AND sent_at IS NULL RETURNING id`);
      if (!claimed.rows.length) return view(await getRow(row.id), form.get('token'), 'This quote was already sent.');
      // A sent quote becomes a real inquiry record so the digest and followups act
      // on it. The send stands even when the record fails; the derived uuid keeps
      // replays idempotent.
      try { await ensureQuoteInquiryRecord(db(), { sourceId: row.id, email: customerEmail, name: '', company: '', message: `Photo quote ${row.filename}: ${row.quote}` }); }
      catch { /* the send stands even when the record fails */ }
      try {
        if (usesLegacyStationery(env)) {
          // The customer receives a numbered quote on the letterhead, never the
          // photo's file name.
          const reference = await nextReference(db(), 'quote');
          await db().execute(sql`UPDATE legacy_quote_photos SET reference=${reference} WHERE id=${row.id}::uuid`);
          const sentRow = { ...row, reference, customer_email: customerEmail, sent_at: new Date(now()).toISOString() };
          const { data } = await quotePdf(sentRow);
          const letter = customerDocumentEmail({ doc: { kind: 'quote', title: data.subject, content: row.quote, reference }, data, pdfUrl: pdfLink(row.id), origin: origin() });
          await mail({ to: customerEmail, subject: letter.subject, body: letter.body, html: letter.html, attachment: { url: pdfLink(row.id), filename: letter.filename } });
        } else {
          // A client's quote is signed by the business in its subject line.
          const company = trustedCompanyName(await loadCompanyRecord({ getDb, env }));
          await mail({ to: customerEmail, subject: `${company ? `Quote from ${company}` : 'Your quote'}: ${row.filename}`, body: `Hello,\n\n${row.quote}\n\nTotal: ${money(row.price_cents)}\n\nReply to this email with any questions.${company ? `\n\n${company}` : ''}` });
        }
      }
      catch { return page('<h1>The email failed</h1><p>The quote is marked sent so a duplicate cannot go out. Check the mail provider.</p>', 502); }
      try { await Promise.all((await ownerNoticeAddresses({ getDb, env })).map(to => mail({ to, subject: `Quote sent: ${row.filename}`, body: `The quote was emailed to ${customerEmail}.\n\n${row.quote}\n\nTotal: ${money(row.price_cents)}` }))); } catch { /* the send stands even when mail fails */ }
      return view(await getRow(row.id), form.get('token'), `Quote sent to ${customerEmail}.`);
    } catch { return json({ error: 'The photo quote could not be completed.' }, 500); }
  };
}
