import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { documentPdf, signOwnerToken, canSendDraft } from './owner-documents-core.js';
import { recordOwnerDocumentEmail } from './owner-documents.js';
import { loadCompanyRecord, verifiedOwnerFacts } from './company-record.js';
import { applyOwnerReplyEdit, applyPriceCorrection, itemLines, wordingStates, restatePrice } from './owner-reply-edit.js';
import { draftItemsSchema, itemsTotalCents } from './document-records.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

// Keep the owner's new text and drop the quoted original from the reply.
// A mail client's attribution line opens with "On" and a date: a weekday
// ("On Thu, Dec 3, 2026 at 5:00 PM"), a month ("On Dec 3, 2026, at 5:00 PM")
// or a numeric date ("On 12/3/2026 5:00 PM", "On 3 Dec 2026"); a wrapped
// one also carries a time or a year. His own "On second thought make it
// 450", "On hold for now" or "On Dec 15 send it" does not.
const ATTRIBUTION_START = /^On\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\d{4}-\d{1,2}-\d{1,2}\b|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)/i;
const DATE_OR_TIME = /\b\d{1,2}:\d{2}\b|\b(?:19|20)\d{2}\b/;
// Where his own words end and quoted history begins: an attribution on one
// line, or one that Gmail wrapped so "wrote:" (or the end of the address and
// "wrote:") sits alone on the next line; a forwarded header; or a mail
// program's "Original Message" divider, with any number of dashes.
export const quotedHistoryStart = lines => lines.findIndex((line, i) => {
  const value = String(line || '').trim();
  if (/^From:\s/i.test(value) || /^-+\s*original message\s*-+$/i.test(value)) return true;
  if (!ATTRIBUTION_START.test(value)) return false;
  if (/\swrote:$/i.test(value)) return true;
  // A wrapped attribution's first line also carries Gmail's time or year,
  // and its second line is only the rest of it: "wrote:" alone, the end of
  // the address and "wrote:", or the rest of the name and address. A second
  // line that is itself a whole attribution ("On Thu, ... wrote:") means the
  // first line is his own.
  const next = String(lines[i + 1] || '').trim();
  return DATE_OR_TIME.test(value) && !/^On\s/i.test(next) && /^(?:wrote:|[^\s<>]*>\s+wrote:|[^<>]*<[^\s<>]+@[^\s<>]+>\s+wrote:)$/i.test(next);
});
export function cleanReplyBody(text) {
  const lines = String(text || '').split(/\r?\n/);
  // A one-line "On ... wrote:" starts the quote (as on main). Gmail also wraps a long header over two
  // or three lines; that is cut only from a line ending in "wrote:", walking back at most two lines
  // without crossing a blank line, and only when the joined lines read as a mail client's attribution
  // ("On" + day or date + time + name or address + "wrote:"), so his own "On the Visa, 300" is kept.
  // With no time in it, the attribution must end in the sender's address in angle brackets.
  const opens = String.raw`^On\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?|\d{1,4}[\/.\-]\d{1,2}(?:[\/.\-]\d{1,4})?,?|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?)\s`;
  const header = new RegExp(String.raw`${opens}(?:.*?\b\d{1,2}:\d{2}(?::\d{2})?(?:[\s\u202f]?[ap]\.?m\.?)?,?\s+\S.*\swrote:|.*\S\s*<\s*[^<>\s@]+@[^<>\s@]+\.[^<>\s@]+\s*>,?\s*wrote:)$`, 'i');
  const start = at => {
    const line = lines[at].trim();
    if (/^From:\s/i.test(line) || /^-----Original Message-----/i.test(line) || /^On .+ wrote:$/i.test(line)) return at;
    if (!/\swrote:$/i.test(line) && !/^wrote:$/i.test(line)) return -1;
    for (let from = at - 1; from >= Math.max(0, at - 2) && lines[from].trim(); from--) {
      if (header.test(lines.slice(from, at + 1).map(part => part.trim()).join(' '))) return from;
    }
    return -1;
  };
  let cut = -1;
  for (let at = 0; at < lines.length && cut < 0; at++) cut = start(at);
  const body = (cut >= 0 ? lines.slice(0, cut) : lines)
    .filter(line => !line.trim().startsWith('>'))
    .join('\n')
    .trim();
  return body;
}

function mailbox(value) {
  const raw = String(value || '').trim();
  const match = /^[^<>\r\n]*<([^<>\s]+)>$/.exec(raw);
  const address = match ? match[1] : raw;
  return /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(address) ? address.toLowerCase() : '';
}

// The "Reply applied" email's text (revision, content, review link). The email
// intake rebuilds it to check what a reply quotes (owner-email-gate.js).
export const appliedNoticeBody = (current, url, intake) => `Your correction was applied. Document revision ${current.version}:\n\n${current.content}\n\n${itemLines(current.items) ? `Priced lines:\n${itemLines(current.items)}\n\n` : ''}Open the current document and its delivery status:\n${url}\n\n${intake && canSendDraft(current) ? `Reply APPROVE to email it to ${current.recipient}, or reply with more changes.\n\n` : ''}This review email does not send anything to a customer. The review page shows the latest document status.`;
export function createOwnerReplyHandler({ getDb, mail, env = process.env, now = Date.now } = {}) {
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= (async () => {
    await db().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_owner_reply_receipts (reply_key text PRIMARY KEY, request_hash text NOT NULL, document uuid NOT NULL, sender text NOT NULL, version integer NOT NULL, changed boolean NOT NULL DEFAULT true, notification text NOT NULL DEFAULT 'pending', notification_started_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`));
    await db().execute(sql.raw('ALTER TABLE legacy_owner_reply_receipts ADD COLUMN IF NOT EXISTS changed boolean NOT NULL DEFAULT true'));
    await db().execute(sql.raw('ALTER TABLE legacy_owner_reply_receipts ADD COLUMN IF NOT EXISTS notification_started_at timestamptz'));
    await db().execute(sql.raw('ALTER TABLE legacy_owner_reply_receipts ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  const hash = value => createHash('sha256').update(value).digest('hex');
  const intake = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(env.OWNER_INTAKE_ADDRESS || '')) ? String(env.OWNER_INTAKE_ADDRESS).toLowerCase() : '';
  return async request => {
    try {
      if (request.method !== 'POST') return json({ error: 'POST required.' }, 405);
      const secret = env.INBOUND_EMAIL_SECRET;
      if (!secret || request.headers.get('x-legacy-inbound-secret') !== secret) return json({ error: 'Not authorized.' }, 401);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 64000) return json({ error: 'Too large.' }, 413);
      let payload;
      try { payload = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON request.' }, 400); }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return json({ error: 'Invalid email payload.' }, 400);
      const to = mailbox(payload.To || payload.to);
      const from = mailbox(payload.From || payload.from);
      const text = String(payload.TextBody || payload.text || payload.body || '');
      const owner = verifiedOwnerFacts(await loadCompanyRecord({ getDb: db, env }));
      if (!owner.addresses.map(address => address.toLowerCase()).includes(from)) return json({ error: 'Sender is not an owner address.' }, 403);
      const match = /^reply\+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@(.+)$/i.exec(to);
      if (!match || match[2] !== (env.FRONTDESK_REPLY_DOMAIN || 'legacyai.space').toLowerCase()) return json({ error: 'Reply address is invalid.' }, 400);
      const id = match[1];
      const reply = cleanReplyBody(text);
      if (!reply) return json({ error: 'Reply body is empty.' }, 400);
      if (reply.length > 10000) return json({ error: 'The reply is too long. The original draft was kept.' }, 413);
      const requestHash = hash(JSON.stringify([id, from, reply]));
      const suppliedMessageId = payload.MessageID || payload.MessageId || payload.message_id;
      const messageId = typeof suppliedMessageId === 'string' ? suppliedMessageId.trim() : '';
      if (!messageId) return json({ error: 'The incoming email Message-ID is required so a delivery retry cannot overwrite a newer correction. The original draft was kept.' }, 400);
      if (messageId.length > 500) return json({ error: 'The incoming email Message-ID exceeds 500 characters. The original draft was kept.' }, 413);
      // Validate the protected review link before changing the document.
      let origin, token;
      try {
        const publicUrl = new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space');
        if (publicUrl.protocol !== 'https:') throw new Error('HTTPS required.');
        origin = publicUrl.origin;
        token = signOwnerToken({ id, scope: 'review', exp: now() + 7 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
      } catch { return json({ error: 'The protected review link is not configured. The original draft was kept.' }, 503); }
      await ensure();
      const replyKey = hash(JSON.stringify([from, messageId]));
      let receipt = (await db().execute(sql`SELECT * FROM legacy_owner_reply_receipts WHERE reply_key=${replyKey}`)).rows[0];
      const doc = (await db().execute(sql`SELECT * FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
      if (!doc) return json({ error: 'Document not found.' }, 404);
      if (receipt && receipt.request_hash !== requestHash) return json({ error: 'This email identifier was already used for another correction.' }, 409);
      let duplicate = Boolean(receipt);
      if (!receipt) {
        if (doc.status !== 'draft') return json({ error: 'Document is not editable.' }, 409);
        // A price correction ("make it 450 not 400") changes the line item the
        // price prints from; any other reply edits the wording.
        let pricedContent = doc.content;
        const priced = Array.isArray(doc.items) && doc.items.length ? applyPriceCorrection(doc.items, reply, doc.fields || {}) : null;
        if (priced && !priced.ok) return json({ error: priced.error }, 422);
        if (priced) {
          // A price is matched against the lines of the revision he was looking
          // at. A reply to an older review email may name a price that now
          // sits on a different line, so it is refused, as a stale approval is.
          const shown = Number(payload.Revision ?? payload.revision);
          if (Number.isInteger(shown) && shown > 0 && shown !== Number(doc.version)) return json({ error: `the draft changed after that email (it is now revision ${doc.version}), so the price was not changed. Reply to the newest email about it. The original draft was kept.` }, 409);
        }
        if (priced?.changed) {
          // The same checks a saved draft passes: every line bills something and
          // the document stays under the register cap, with the rounding the
          // invoice register and the PDF use.
          if (!draftItemsSchema.safeParse(priced.items).success) return json({ error: 'That price leaves a line that bills nothing. The original draft was kept. Change the items on the review page.' }, 422);
          if (itemsTotalCents(priced.items) > 100000000) return json({ error: 'That would take the document over the $1,000,000.00 register cap. The original draft was kept.' }, 422);
          // The wording the customer reads must not still state the old price.
          // Where the body says it as money, it changes with the line (he sees
          // the new wording in the review email before he can approve). Stated
          // anywhere else, or as a bare figure, it is his to settle.
          const fields = doc.fields || {};
          const elsewhere = wordingStates(priced.from, [fields.subject, fields.next_step, fields.payment, ...(fields.terms || [])]);
          const restated = restatePrice(doc.content, priced.from, priced.to);
          const left = elsewhere || wordingStates(priced.from, [restated.content]);
          if (left) return json({ error: `The wording of this document also mentions the old figure: "${left}" Changing only the line could send a document that says both. The original draft was kept. Change the price and the wording together on the review page.` }, 422);
          pricedContent = restated.content;
        }
        const edit = priced ? { ok: true, content: pricedContent, changed: priced.changed } : applyOwnerReplyEdit(doc.content, reply);
        if (!edit.ok) return json({ error: edit.error }, 422);
        // A quote or invoice with line items prints its prices from the items,
        // not the wording, so a reply that changes a figure in the wording
        // would leave the PDF and the registered amount as they were.
        if (!priced && edit.changed && Array.isArray(doc.items) && doc.items.length) {
          const figures = text => (String(text).match(/\d[\d,]*(?:\.\d+)?/g) || []).map(value => value.replace(/,/g, '')).sort().join(' ');
          if (figures(doc.content) !== figures(edit.content)) return json({ error: 'Prices and quantities on this document come from its line items, which a wording edit cannot change. The original draft was kept. To change a price, reply naming the old price and the new one, for example: Change 400 to 450. Or change the items on the review page.' }, 422);
        }
        try { documentPdf(doc.title, edit.content); } catch { return json({ error: 'The corrected document cannot be rendered as a PDF. The original draft was kept.' }, 422); }
        receipt = await db().transaction(async tx => {
          const claim = await tx.execute(sql`INSERT INTO legacy_owner_reply_receipts(reply_key,request_hash,document,sender,version,changed,notification) VALUES (${replyKey},${requestHash},${id}::uuid,${from},${doc.version + (edit.changed ? 1 : 0)},${edit.changed},${edit.changed ? 'pending' : 'not_needed'}) ON CONFLICT DO NOTHING RETURNING *`);
          if (!claim.rows.length) {
            const existing = (await tx.execute(sql`SELECT * FROM legacy_owner_reply_receipts WHERE reply_key=${replyKey}`)).rows[0];
            if (existing?.request_hash !== requestHash) throw Object.assign(new Error('Email identifier conflict.'), { status: 409 });
            duplicate = true;
            return existing;
          }
          const updated = await tx.execute(sql`UPDATE legacy_owner_documents SET content=${edit.content},items=COALESCE(${priced?.changed ? JSON.stringify(priced.items) : null}::jsonb, items),fields=CASE WHEN ${edit.changed && (!priced || pricedContent !== doc.content)} AND fields IS NOT NULL THEN nullif(fields - 'intro' - 'sections', '{}'::jsonb) ELSE fields END,version=version+${edit.changed ? 1 : 0} WHERE id=${id}::uuid AND status='draft' AND version=${doc.version} RETURNING version`);
          if (!updated.rows.length) throw Object.assign(new Error('Document changed; the reply was not applied. Review the current draft before trying again.'), { status: 409 });
          return claim.rows[0];
        });
      }
      const version = receipt.version;
      const skipReview = current => json({ ok: true, id, version, duplicate, documentVersion: current.version, documentStatus: current.status, reviewSkipped: true, reviewEmailed: receipt.notification === 'sent' });
      if (!receipt.changed) return json({ ok: true, id, version, duplicate, changed: false, documentStatus: doc.status, reviewEmailed: false });
      if (doc.status !== 'draft') return skipReview(doc);
      if (receipt.notification === 'sent') return json({ ok: true, id, version, duplicate, documentStatus: doc.status, reviewEmailed: true });
      const url = `${origin}/api/frontdesk/document?token=${token}`;
      const current = (await db().execute(sql`SELECT title,content,version,status,recipient,kind,items FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
      if (current.status !== 'draft') return skipReview(current);
      // A bounded claim avoids simultaneous review emails and recovers if a
      // worker stopped after saving the edit. Retries never edit a second time.
      const startedAt = new Date(now()).toISOString(), abandonedBefore = new Date(now() - 5 * 60000).toISOString();
      const notification = await db().execute(sql`UPDATE legacy_owner_reply_receipts SET notification='sending',notification_started_at=${startedAt}::timestamptz WHERE reply_key=${replyKey} AND (notification='pending' OR (notification='sending' AND (notification_started_at IS NULL OR notification_started_at < ${abandonedBefore}::timestamptz))) AND EXISTS (SELECT 1 FROM legacy_owner_documents WHERE id=${id}::uuid AND status='draft') RETURNING reply_key`);
      if (!notification.rows.length) {
        const latest = (await db().execute(sql`SELECT version,status FROM legacy_owner_documents WHERE id=${id}::uuid`)).rows[0];
        if (latest.status !== 'draft') return skipReview(latest);
        return Response.json({ applied: true, id, version, duplicate, reviewEmailed: false, notification: 'in_progress' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } });
      }
      try {
        const accepted = await mail({ to: from, subject: `Reply applied: ${current.title} [Draft ${String(id).slice(0, 8)} v${current.version}]`, replyTo: intake || `reply+${id}@${env.FRONTDESK_REPLY_DOMAIN || 'legacyai.space'}`, body: appliedNoticeBody(current, url, Boolean(intake)) });
        if (accepted === false) throw new Error('The owner review email was rejected.');
      } catch {
        await db().execute(sql`UPDATE legacy_owner_reply_receipts SET notification='pending' WHERE reply_key=${replyKey} AND notification='sending' AND notification_started_at=${startedAt}::timestamptz`);
        return json({ error: 'The edit was saved, but review email delivery is unconfirmed. A retry will only retry the owner review email.', applied: true, id, version, reviewEmailed: false }, 502);
      }
      await recordOwnerDocumentEmail(db(), id, 'applied');
      await db().execute(sql`UPDATE legacy_owner_reply_receipts SET notification='sent' WHERE reply_key=${replyKey} AND notification='sending' AND notification_started_at=${startedAt}::timestamptz`);
      return json({ ok: true, id, version, duplicate, reviewEmailed: true });
    } catch (error) {
      return json({ error: error?.status === 409 ? error.message : 'The reply could not be applied.' }, error?.status === 409 ? 409 : 500);
    }
  };
}
