import { sql } from 'drizzle-orm';
import { ensureOwnerDocumentSchema } from './owner-documents.js';
import { signOwnerToken } from './owner-documents-core.js';
import { inVisit } from './administrator-visits.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// Owner-session list of documents with the exact links the emails would carry.
// Tokens are generated for the portal; they are not stored.
export function createOwnerDocumentsListHandler({ getDb, requireOwner, env = process.env, now = Date.now } = {}) {
  let ready;
  const ensure = () => ready ||= ensureOwnerDocumentSchema(getDb()).catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const token = (id, scope, days, who) => signOwnerToken({ id, scope, ...inVisit(who), exp: now() + days * 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
  const linkFor = who => (id, scope, days, extra = '') => `${origin()}/api/frontdesk/${scope === 'signoff' ? 'signoff' : 'document'}?token=${encodeURIComponent(token(id, scope, days, who))}${extra}`;
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      const link = linkFor(await requireOwner(request));
      await ensure();
      const rows = (await getDb().execute(sql`SELECT id, kind, title, status, recipient, reference, created_at, delivered_at, CASE WHEN kind='quote' THEN items END AS items, CASE WHEN kind='quote' THEN fields->>'until' END AS until, CASE WHEN kind='quote' THEN fields->>'revises' END AS revises, fields->'client'->>'name' AS client FROM legacy_owner_documents ORDER BY created_at DESC LIMIT 50`)).rows;
      const documents = rows.map(row => {
        const base = { id: row.id, kind: row.kind, title: row.title, status: row.status, recipient: row.recipient || '', reference: row.reference || '', createdAt: row.created_at, deliveredAt: row.delivered_at,
          // A quote's lines, so the workspace can accept it with the option and extras the customer chose.
          ...(row.kind === 'quote' && Array.isArray(row.items) ? { items: row.items.map(item => ({ description: item.description, qty: item.qty, unit_price: item.unit_price, ...(item.choice ? { choice: item.choice } : {}), ...(item.optional ? { optional: true } : {}) })), until: row.until || null } : {}),
          // Who it is for, and the first version of a quote this one replaces.
          ...(row.client ? { client: row.client } : {}), ...(row.revises ? { revises: row.revises } : {}) };
        if (row.status === 'draft') return { ...base, reviewUrl: link(row.id, 'review', 7), pdfUrl: link(row.id, 'download', 7, '&pdf=1') };
        if (row.status === 'sent') return { ...base, pdfUrl: link(row.id, 'download', 7, '&pdf=1'), signoffUrl: link(row.id, 'signoff', 30) };
        if (row.status === 'signed') return { ...base, signedPdfUrl: link(row.id, 'signoff', 30, '&pdf=1') };
        return base;
      });
      return json({ documents });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The document list could not be loaded.' }, status);
    }
  };
}
