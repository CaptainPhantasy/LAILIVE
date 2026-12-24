import { sql } from 'drizzle-orm';
import { hasOwnerMarks } from './owner-mark-filters.js';
import { ensureInvoiceSchema, closePayLink } from './invoices.js';
import { ensureOwnerDocumentSchema } from './owner-documents.js';
import { signOwnerToken } from './owner-documents-core.js';
import { inVisit } from './administrator-visits.js';
import { localParts } from './assistant.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// Owner-session view of open invoices. The customer reminder stays a signed link;
// the portal never stores or displays the token itself.
export function createOwnerInvoicesHandler({ getDb, requireOwner, env = process.env, now = Date.now, stripeFetch = fetch } = {}) {
  let ready;
  const ensure = () => ready ||= (async () => { await ensureOwnerDocumentSchema(getDb()); await ensureInvoiceSchema(getDb()); })().catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const dateOnly = value => typeof value === 'string' ? value.slice(0, 10) : new Date(value).toISOString().slice(0, 10);
  return async request => {
    try {
      const who = await requireOwner(request);
      await ensure();
      if (request.method === 'GET') {
        const openRows = (await getDb().execute(sql`SELECT i.document, i.amount_cents, COALESCE((to_jsonb(i)->>'paid_cents')::int, 0) AS paid_cents, i.due_date, i.status, i.paid_at, d.title, d.recipient FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.status='open' ORDER BY i.due_date ASC LIMIT 200`)).rows;
        const closedRows = (await getDb().execute(sql`SELECT i.document, i.amount_cents, COALESCE((to_jsonb(i)->>'paid_cents')::int, 0) AS paid_cents, i.due_date, i.status, i.paid_at, d.title, d.recipient, (to_jsonb(i)->>'stripe_link_id') IS NOT NULL AND (to_jsonb(i)->>'stripe_link_url') IS NOT NULL AS pay_link_open FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document WHERE i.status<>'open' ORDER BY i.due_date DESC LIMIT 20`)).rows;
        // An invoice the owner voided, wrote off or archived in the workspace stays reachable
        // (to Reopen or Restore it) however many newer invoices have closed since.
        let markedRows = [];
        if (await hasOwnerMarks(getDb())) {
          const seen = closedRows.map(row => String(row.document));
          markedRows = (await getDb().execute(sql`SELECT i.document, i.amount_cents, COALESCE((to_jsonb(i)->>'paid_cents')::int, 0) AS paid_cents, i.due_date, i.status, i.paid_at, d.title, d.recipient, (to_jsonb(i)->>'stripe_link_id') IS NOT NULL AND (to_jsonb(i)->>'stripe_link_url') IS NOT NULL AS pay_link_open FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document JOIN legacy_owner_marks m ON m.kind='invoice' AND m.item_id=i.document::text AND m.mark IS NOT NULL WHERE i.status<>'open' ${seen.length ? sql`AND i.document::text NOT IN ${seen}` : sql``} ORDER BY i.due_date DESC LIMIT 500`)).rows;
        }
        const rows = [...openRows, ...closedRows, ...markedRows];
        const today = localParts(new Date(now())).date;
        const invoices = rows.map(row => {
          const dueDate = dateOnly(row.due_date);
          const daysLate = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86400000);
          const reminder = signOwnerToken({ id: row.document, scope: 'invoice-reminder', ...inVisit(who), exp: now() + 14 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
          const download = signOwnerToken({ id: row.document, scope: 'download', ...inVisit(who), exp: now() + 7 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
          return {
            documentId: row.document,
            title: row.title,
            recipient: row.recipient || '',
            amountCents: row.amount_cents,
            // Part payments so far, and what is still owed (lib/quote-work.js).
            paidCents: Number(row.paid_cents || 0),
            owedCents: row.status === 'open' ? Math.max(0, Number(row.amount_cents) - Number(row.paid_cents || 0)) : 0,
            dueDate,
            daysLate,
            status: row.status,
            paidAt: row.paid_at || null,
            documentUrl: `${origin()}/api/frontdesk/document?token=${encodeURIComponent(download)}&pdf=1`,
            // A paid invoice whose Stripe link could not be closed: the workspace offers the retry.
            ...(row.status === 'paid' && row.pay_link_open ? { payLinkOpen: true } : {}),
            ...(row.status === 'open' ? { reminderUrl: `${origin()}/api/frontdesk/invoices?token=${encodeURIComponent(reminder)}` } : {}),
          };
        });
        return json({ invoices, today });
      }
      if (request.method === 'POST') {
        const input = await request.json().catch(() => null);
        const id = typeof input?.document_id === 'string' ? input.document_id : '';
        if (!/^[a-f0-9-]{36}$/.test(id)) return json({ error: 'A document id is required.' }, 400);
        const paid = await getDb().execute(sql`UPDATE legacy_invoices SET status='paid', paid_at=now() WHERE document=${id}::uuid AND status='open' RETURNING document`);
        if (paid.rows.length) { try { await getDb().execute(sql`INSERT INTO legacy_invoice_events(document,event) VALUES (${id}::uuid,'paid')`); } catch { /* the payment is recorded even if the receipt log fails */ } }
        // Where part payments are kept, the rest that this settles joins them, so the invoice adds up.
        if (paid.rows.length) { try { await getDb().execute(sql`WITH rest AS (UPDATE legacy_invoices SET paid_cents=amount_cents WHERE document=${id}::uuid AND paid_cents < amount_cents RETURNING amount_cents - (SELECT COALESCE(sum(amount_cents),0) FROM legacy_invoice_payments WHERE document=${id}::uuid) AS cents) INSERT INTO legacy_invoice_payments(document,amount_cents,method,note) SELECT ${id}::uuid, cents, 'other', 'marked paid in the workspace' FROM rest WHERE cents > 0`); } catch { /* no part payments are kept on this deployment */ } }
        // Close the Stripe pay link; marking paid again retries a close that failed.
        const linkClosed = await closePayLink(getDb(), id, env, stripeFetch);
        if (!paid.rows.length && linkClosed === null) return json({ error: 'No open invoice for that document.' }, 409);
        if (linkClosed === false) return json({ ok: true, document_id: id, status: 'paid', warning: 'The Stripe pay link is still open. Mark it paid again to retry closing it.' }, paid.rows.length ? 200 : 502);
        return json({ ok: true, document_id: id, status: 'paid' });
      }
      return json({ error: 'Method not allowed.' }, 405);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The invoice list could not be loaded.' }, status);
    }
  };
}
