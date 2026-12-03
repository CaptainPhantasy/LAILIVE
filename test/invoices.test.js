import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createInvoiceHandler } from '../lib/invoices.js';
import { createOwnerInvoicesHandler } from '../lib/owner-invoices.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';
import { NOTIFICATION_SETTINGS, writeOwnerSetting } from '../lib/owner-settings.js';

const env = {
  RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', // steward:allow
  FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space',
  INVOICE_SECRET: 'invoice-secret',
};
const docId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const post = (body, secret = 'invoice-secret') => new Request('https://legacyai.space/api/frontdesk/invoices', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-frontdesk-secret': secret },
  body: JSON.stringify(body),
});
const token = () => signOwnerToken({ id: docId, scope: 'invoice-reminder', exp: Date.now() + 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
const link = () => `https://legacyai.space/api/frontdesk/invoices?token=${encodeURIComponent(token())}`;
const send = (version, text = 'A friendly reminder that this invoice is due. Please reply if you need a copy.') => new Request(link(), {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: token(), action: 'send', version: String(version), text }),
});
async function setup(pg, { kind = 'invoice', status = 'sent', recipient = 'customer@example.com', title = 'Invoice 1001' } = {}) {
  await pg.query(`CREATE TABLE IF NOT EXISTS legacy_owner_documents (id uuid PRIMARY KEY, call_id text NOT NULL, kind text NOT NULL, title text NOT NULL, content text NOT NULL, recipient text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'draft', version integer NOT NULL DEFAULT 1, notified_to text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz)`);
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ($1::uuid,'call-1',$2,$3,'Work performed.',$4,$5)`, [docId, kind, title, recipient, status]);
}

test('only a delivered invoice can be registered, once', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createInvoiceHandler({ getDb: () => db, mail: async () => true, env });
  try {
    await setup(pg, { status: 'draft' });
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20' }, 'wrong'))).status, 401);
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20' }))).status, 409);
    await pg.query("UPDATE legacy_owner_documents SET status='sent'");
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 0, due_date: '2026-10-20' }))).status, 400);
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: 'soon' }))).status, 400);
    const created = await (await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20' }))).json();
    assert.equal(created.status, 'open');
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20' }))).status, 409);
  } finally { await pg.close(); }
});

test('the chase notifies owners once per week and stops when the invoice is paid', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handler = createInvoiceHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env });
  try {
    await setup(pg);
    const due = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: due }));
    const first = await (await handler(post({ action: 'chase' }))).json();
    assert.equal(first.pending, 1);
    assert.equal(sent.length, 1, 'one email to both owner addresses');
    assert.deepEqual(sent[0].to, OWNER_ADDRESSES);
    assert.match(sent[0].body, /Nothing was sent to a customer/);
    assert.equal(sent[0].subject, '1 invoice due soon');
    assert.ok(!sent.some(message => message.to === 'customer@example.com'));
    assert.equal((await (await handler(post({ action: 'chase' }))).json()).pending, 0);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='reminder_due'")).rows[0].n, 1);
    assert.equal((await handler(post({ action: 'paid', document_id: docId }))).status, 200);
    assert.equal((await (await handler(post({ action: 'chase' }))).json()).pending, 0);
  } finally { await pg.close(); }
});

test('an invoice past its due date is called overdue, with the days late', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const now = () => Date.parse('2026-11-30T13:23:00Z');
  const handler = createInvoiceHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, now });
  try {
    await setup(pg, { title: 'Invoice ADS-1' });
    await handler(post({ action: 'register', document_id: docId, amount_cents: 15000, due_date: '2026-10-25' }));
    assert.equal((await (await handler(post({ action: 'chase' }))).json()).pending, 1);
    assert.equal(sent[0].subject, '1 invoice overdue');
    assert.match(sent[0].body, /Invoice ADS-1 — \$150\.00 — 36 days overdue \(due 2026-10-25\)/);
  } finally { await pg.close(); }
});

test('the owner approves the exact reminder text before the customer sees it', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handler = createInvoiceHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env });
  try {
    await setup(pg);
    await handler(post({ action: 'register', document_id: docId, amount_cents: 12550, due_date: '2026-10-18' }));
    const page = await handler(new Request(link()));
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /\$125\.50/);
    assert.match(html, /Approve and email the customer/);
    const before = sent.length;
    assert.equal((await handler(send(1))).status, 200);
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).to, 'customer@example.com');
    assert.match(sent.at(-1).body, /friendly reminder/i);
    assert.equal((await handler(send(1))).status, 409);
    const row = (await pg.query('SELECT version,last_reminded_at FROM legacy_invoices')).rows[0];
    assert.equal(row.version, 2);
    assert.ok(row.last_reminded_at);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='reminder_sent'")).rows[0].n, 1);
  } finally { await pg.close(); }
});

test('a paid invoice shows no reminder form and bad links are refused', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createInvoiceHandler({ getDb: () => db, mail: async () => true, env });
  try {
    await setup(pg);
    await handler(post({ action: 'register', document_id: docId, amount_cents: 5000, due_date: '2026-10-18' }));
    await handler(post({ action: 'paid', document_id: docId }));
    assert.match(await (await handler(new Request(link()))).text(), /already paid|is paid/);
    assert.equal((await handler(new Request('https://legacyai.space/api/frontdesk/invoices?token=bad'))).status, 401);
  } finally { await pg.close(); }
});

import { createInvoiceRecord, ensureInvoiceSchema } from '../lib/invoices.js';

test('createInvoiceRecord is the single insert path with identical validation and idempotency', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await pg.query(`CREATE TABLE IF NOT EXISTS legacy_jobs (id uuid PRIMARY KEY, job_id text UNIQUE NOT NULL, customer_name text NOT NULL, service text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'scheduled', assigned_to text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`);
    const job = (await pg.query(`INSERT INTO legacy_jobs(id,job_id,customer_name) VALUES ('99999999-8888-4777-8666-555555555555','JOB-1','Pat') RETURNING id`)).rows[0];
    await ensureInvoiceSchema(db);
    await ensureInvoiceSchema(db), 'the schema path is idempotent';
    const created = await createInvoiceRecord(db, { document: docId, amount_cents: 10000, due_date: '2026-10-20', job_id: 'JOB-1' });
    assert.equal(created.registered, true);
    assert.equal(created.amount_cents, 10000);
    assert.equal(created.due_date, '2026-10-20');
    assert.equal(String(created.job_id), String(job.id), 'the job id resolves to legacy_jobs.id');
    const replay = await createInvoiceRecord(db, { document: docId, amount_cents: 10000, due_date: '2026-10-20', job_id: 'JOB-1' });
    assert.deepEqual(replay, { registered: false });
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_invoices')).rows[0].n, 1);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='registered'")).rows[0].n, 1);
    const withoutJob = await createInvoiceRecord(db, { document: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', amount_cents: 250, due_date: '2026-11-01' });
    assert.equal(withoutJob.registered, true);
    assert.equal(withoutJob.job_id, null);
    for (const [bad, message] of [
      [{ amount_cents: 0, due_date: '2026-10-20' }, 'A positive amount in cents is required.'],
      [{ amount_cents: 100000001, due_date: '2026-10-20' }, 'A positive amount in cents is required.'],
      [{ amount_cents: 10.5, due_date: '2026-10-20' }, 'A positive amount in cents is required.'],
      [{ amount_cents: 5000, due_date: 'soon' }, 'A due date is required.'],
      [{ amount_cents: 5000, due_date: '2026-10-20', job_id: 'JOB-404' }, 'No job matches that job id.'],
    ]) await assert.rejects(createInvoiceRecord(db, { document: 'cccccccc-dddd-4eee-8fff-000000000000', ...bad }), error => error.status === 400 && error.message === message);
  } finally { await pg.close(); }
});

test('a later register attaches a job to an auto-registered invoice through the job column', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createInvoiceHandler({ getDb: () => db, mail: async () => true, env });
  const secondId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  try {
    await setup(pg);
    await pg.query(`CREATE TABLE IF NOT EXISTS legacy_jobs (id uuid PRIMARY KEY, job_id text UNIQUE NOT NULL, customer_name text NOT NULL, service text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'scheduled', assigned_to text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`);
    const job = (await pg.query(`INSERT INTO legacy_jobs(id,job_id,customer_name) VALUES ('99999999-8888-4777-8666-555555555555','JOB-1','Pat') RETURNING id`)).rows[0];
    // Dictated invoices auto-register with job null.
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20' }))).status, 200);
    assert.equal((await pg.query('SELECT job FROM legacy_invoices')).rows[0].job, null);
    // A later register with the readable job id attaches it instead of returning 500.
    const attached = await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20', job_id: 'JOB-1' }));
    assert.equal(attached.status, 200);
    assert.equal((await attached.json()).job_id, String(job.id));
    assert.equal(String((await pg.query('SELECT job FROM legacy_invoices')).rows[0].job), String(job.id));
    assert.equal((await handler(post({ action: 'register', document_id: docId, amount_cents: 10000, due_date: '2026-10-20', job_id: 'JOB-1' }))).status, 409);
    // The internal uuid works too, on a second auto-registered invoice.
    await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ($1::uuid,'call-2','invoice','Invoice 1002','Work performed.','customer@example.com','sent')`, [secondId]);
    assert.equal((await handler(post({ action: 'register', document_id: secondId, amount_cents: 2500, due_date: '2026-10-21' }))).status, 200);
    const byUuid = await handler(post({ action: 'register', document_id: secondId, amount_cents: 2500, due_date: '2026-10-21', job_id: job.id }));
    assert.equal(byUuid.status, 200);
    assert.equal(String((await pg.query('SELECT job FROM legacy_invoices WHERE document=$1::uuid', [secondId])).rows[0].job), String(job.id));
    // An unknown job is a 400, not a 500.
    await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ('cccccccc-dddd-4eee-8fff-000000000000'::uuid,'call-3','invoice','Invoice 1003','Work performed.','customer@example.com','sent')`);
    assert.equal((await handler(post({ action: 'register', document_id: 'cccccccc-dddd-4eee-8fff-000000000000', amount_cents: 2500, due_date: '2026-10-21' }))).status, 200);
    assert.equal((await handler(post({ action: 'register', document_id: 'cccccccc-dddd-4eee-8fff-000000000000', amount_cents: 2500, due_date: '2026-10-21', job_id: 'JOB-404' }))).status, 400);
  } finally { await pg.close(); }
});

test('the owner invoice list requires a session and exposes late invoices with reminder links', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const ownerEnv = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }; // steward:allow
  try {
    await setup(pg);
    await ensureInvoiceSchema(db);
    await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status) VALUES ($1::uuid,12550,'2026-11-20','open')`, [docId]);
    await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'::uuid,'call-paid','invoice','Paid invoice','Work','customer@example.com','sent')`);
    await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,paid_at) VALUES ('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'::uuid,5000,'2026-10-01','paid',now())`);
    const handler = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }), env: ownerEnv, now: () => Date.parse('2026-11-28T17:00:00Z') });
    const response = await handler(new Request('https://legacyai.space/api/owner/invoices'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.invoices.length, 2);
    const open = body.invoices.find(invoice => invoice.status === 'open');
    const paidInvoice = body.invoices.find(invoice => invoice.status === 'paid');
    assert.equal(open.amountCents, 12550);
    assert.equal(open.daysLate, 8);
    assert.match(open.reminderUrl, /\/api\/frontdesk\/invoices\?token=/);
    assert.match(open.documentUrl, /\/api\/frontdesk\/document\?token=.*&pdf=1/);
    assert.ok(paidInvoice.paidAt);
    assert.equal(paidInvoice.reminderUrl, undefined);
    assert.match(paidInvoice.documentUrl, /\/api\/frontdesk\/document\?token=/);
    assert.equal(JSON.stringify(body).includes('test-session-secret'), false);
    const denied = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; }, env: ownerEnv });
    assert.equal((await denied(new Request('https://legacyai.space/api/owner/invoices'))).status, 401);
    const paid = await handler(new Request('https://legacyai.space/api/owner/invoices', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ document_id: docId }) }));
    assert.equal(paid.status, 200);
    assert.equal((await pg.query('SELECT status FROM legacy_invoices')).rows[0].status, 'paid');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event=$1', ['paid'])).rows[0].n, 1);
  } finally { await pg.close(); }
});

test('open invoices survive a large closed history', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await setup(pg);
    await ensureInvoiceSchema(db);
    await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status) VALUES ($1::uuid,1000,'2020-01-01','open')`, [docId]);
    for (let index = 0; index < 101; index += 1) {
      const id = randomUUID();
      await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ($1::uuid,$2,'invoice','Paid','x','c@example.com','sent')`, [id, `call-${index}`]);
      await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status) VALUES ($1::uuid,1000,$2,'paid')`, [id, `2030-01-${String((index % 28) + 1).padStart(2, '0')}`]);
    }
    const handler = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => ({}), env, now: () => Date.parse('2026-11-28T17:00:00Z') });
    const body = await (await handler(new Request('https://legacyai.space/api/owner/invoices'))).json();
    assert.ok(body.invoices.some(invoice => invoice.status === 'open' && invoice.documentId === docId), 'the old open invoice is still listed');
    assert.equal(body.invoices.filter(invoice => invoice.status !== 'open').length, 20, 'closed history is bounded');
  } finally { await pg.close(); }
});

test('the owner invoice list is empty on a fresh database instead of failing', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const ownerEnv = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }; // steward:allow
  try {
    const handler = createOwnerInvoicesHandler({ getDb: () => db, requireOwner: async () => ({}), env: ownerEnv });
    const response = await handler(new Request('https://legacyai.space/api/owner/invoices'));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).invoices, []);
  } finally { await pg.close(); }
});

test('invoice due notices honor the owner choice', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await writeOwnerSetting(db, NOTIFICATION_SETTINGS.chase, 'off');
    const sent = [];
    const handler = createInvoiceHandler({ getDb: () => db, mail: async message => sent.push(message), env });
    const response = await handler(post({ action: 'chase' }));
    assert.equal((await response.json()).skipped, 'Invoice due notices are turned off in the owner workspace.');
    assert.equal(sent.length, 0);
  } finally { await pg.close(); }
});

// Found by dogfooding on 2026-12-03: the reminder a customer received named the
// invoice by its internal title, printed the date as 2026-11-24, and said "was due"
// even for an invoice not yet due.
test('the default reminder names the invoice the way the customer knows it', async () => {
  const { reminderText } = await import('../lib/invoices.js');
  const doc = { title: 'Online booking setup for Priya Raman', reference: 'INV-001', fields: { subject: 'Online booking setup' } };
  const late = reminderText(doc, { amount_cents: 35000, due_date: '2026-11-24' }, new Date('2026-12-03T17:00:00Z'));
  assert.match(late, /^A friendly reminder that invoice INV-001 \(Online booking setup\) for \$350\.00 was due on November 24, 2026\./);
  assert.doesNotMatch(late, /2026-11-24/);
  const soon = reminderText(doc, { amount_cents: 35000, due_date: new Date('2026-12-05T00:00:00Z') }, new Date('2026-12-03T17:00:00Z'));
  assert.match(soon, /for \$350\.00 is due on December 5, 2026\./, 'not yet late is not "was due"');
  // An older document with no number or subject still reads as a sentence.
  assert.match(reminderText({ title: 'Gutter repair' }, { amount_cents: 12000, due_date: '2026-12-01', stripe_link_url: 'https://pay.example/x' }, new Date('2026-12-03T17:00:00Z')), /^A friendly reminder that the invoice for Gutter repair, \$120\.00, was due on December 1, 2026\.\n\nPay online by card: https:\/\/pay\.example\/x/);
});

// PR 68 review.
test('a numbered invoice with no subject line is named by its title, as its PDF is', async () => {
  const { reminderText } = await import('../lib/invoices.js');
  const today = new Date('2026-12-03T17:00:00Z'), invoice = { amount_cents: 35000, due_date: '2026-11-24' };
  const cleaning = reminderText({ title: 'Gutter cleaning', reference: 'INV-004' }, invoice, today);
  const guards = reminderText({ title: 'Gutter guard installation', reference: 'INV-005', fields: {} }, invoice, today);
  assert.match(cleaning, /^A friendly reminder that invoice INV-004 \(Gutter cleaning\) for \$350\.00 was due on November 24, 2026\./);
  assert.match(guards, /^A friendly reminder that invoice INV-005 \(Gutter guard installation\) for \$350\.00 /);
  assert.match(reminderText({ title: 'Internal title', reference: 'INV-006', fields: { subject: 'Online booking setup' } }, invoice, today), /INV-006 \(Online booking setup\)/, 'a subject line still wins');
});

test('the due date keeps the year that was registered', async () => {
  const { reminderText } = await import('../lib/invoices.js');
  const doc = { title: 'Gutter cleaning', reference: 'INV-004' }, today = new Date('2026-12-03T17:00:00Z');
  assert.match(reminderText(doc, { amount_cents: 100, due_date: '0099-11-24' }, today), /was due on November 24, 99\./);
  assert.doesNotMatch(reminderText(doc, { amount_cents: 100, due_date: '0099-11-24' }, today), /1999/);
  assert.match(reminderText(doc, { amount_cents: 100, due_date: '2027-02-28' }, today), /is due on February 28, 2027\./);
  assert.match(reminderText(doc, { amount_cents: 100, due_date: new Date('2026-12-05T00:00:00Z') }, today), /is due on December 5, 2026\./);
});
