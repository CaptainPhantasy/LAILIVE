import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { ensureInvoiceSchema } from '../lib/invoices.js';
import { createOwnerInvoicesHandler } from '../lib/owner-invoices.js';

const docId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
async function setup(pg, { kind = 'invoice', status = 'sent', recipient = 'customer@example.com', title = 'Invoice 1001' } = {}) {
  await pg.query(`CREATE TABLE IF NOT EXISTS legacy_owner_documents (id uuid PRIMARY KEY, call_id text NOT NULL, kind text NOT NULL, title text NOT NULL, content text NOT NULL, recipient text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'draft', version integer NOT NULL DEFAULT 1, notified_to text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz)`);
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ($1::uuid,'call-1',$2,$3,'Work performed.',$4,$5)`, [docId, kind, title, recipient, status]);
}

// PR 67 review: marking an invoice paid while Stripe is unreachable leaves its pay link
// open. The list must say so on the closed invoice, so the workspace can offer the retry.
test('a paid invoice whose pay link could not be closed says so until the retry closes it', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const ownerEnv = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', STRIPE_SECRET_KEY: 'sk_test_' + 'A'.repeat(24), STRIPE_WEBHOOK_SECRET: 'whsec_' + 'B'.repeat(24) }; // steward:allow
  try {
    await setup(pg);
    await ensureInvoiceSchema(db);
    for (const column of ['stripe_link_id text', 'stripe_link_url text']) await pg.query(`ALTER TABLE legacy_invoices ADD COLUMN IF NOT EXISTS ${column}`);
    await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,stripe_link_id,stripe_link_url) VALUES ($1::uuid,12550,'2026-11-20','open','plink_TEST1','https://buy.stripe.com/test_1')`, [docId]);
    let stripeUp = false;
    const stripeFetch = async () => stripeUp ? Response.json({ id: 'plink_TEST1', active: false }) : new Response('unavailable', { status: 503 });
    const handler = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }), env: ownerEnv, stripeFetch });
    const list = async () => (await (await handler(new Request('https://legacyai.space/api/owner/invoices'))).json()).invoices.find(invoice => invoice.documentId === docId);
    const markPaid = () => handler(new Request('https://legacyai.space/api/owner/invoices', { method: 'POST', body: JSON.stringify({ document_id: docId }) }));
    assert.equal((await list()).payLinkOpen, undefined, 'an open invoice is not flagged');
    const first = await markPaid();
    assert.equal(first.status, 200);
    assert.match((await first.json()).warning, /pay link is still open/);
    assert.deepEqual([(await list()).status, (await list()).payLinkOpen], ['paid', true]);
    const again = await markPaid();
    assert.equal(again.status, 502, 'the retry reports that the link is still open');
    assert.match((await again.json()).warning, /still open/);
    stripeUp = true;
    assert.equal((await (await markPaid()).json()).warning, undefined);
    assert.equal((await list()).payLinkOpen, undefined, 'closed: nothing left to retry');
  } finally { await pg.close(); }
});

// PR 94 review: a voided invoice older than the 20 most recent closed ones must still be
// listed, or it would vanish from Closed with no way to Reopen it.
test('an invoice the owner closed stays listed however many newer invoices have closed', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
  try {
    await setup(pg, { title: 'Old overdue invoice' });
    await ensureInvoiceSchema(db);
    await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status) VALUES ($1::uuid,5000,'2025-01-15','void')`, [docId]);
    for (let n = 0; n < 25; n++) {
      const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
      await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,status) VALUES ($1::uuid,'c','invoice',$2,'x','sent')`, [id, `Paid ${n}`]);
      await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at) VALUES ($1::uuid,100,'2026-12-01','paid',now())`, [id]);
    }
    const handler = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }), env });
    const listed = async () => (await (await handler(new Request('https://legacyai.space/api/owner/invoices'))).json()).invoices.some(invoice => invoice.documentId === docId);
    assert.equal(await listed(), false, 'without a mark, only the 20 most recent closed invoices are listed');
    await pg.exec(`CREATE TABLE legacy_owner_marks (kind text NOT NULL, item_id text NOT NULL, mark text, trashed_from text, PRIMARY KEY (kind,item_id)); INSERT INTO legacy_owner_marks VALUES ('invoice','${docId}','void',NULL)`);
    assert.equal(await listed(), true);
  } finally { await pg.close(); }
});
