import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Owner lane ISSUE-007 (2026-12-03): quotes, invoices, reminders and review requests go out from
// Darla's address, so a customer's reply lands in the mailbox Darla reads for owner instructions.
// The intake marked it read and dropped it ("ignored-sender"); the owner never learned of it.

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const CUSTOMER = 'pat@rivera.test';
const source = (from, { pass = true, extra = '' } = {}) => `Authentication-Results: mx1.hostinger.com;\r\n ${pass ? `dkim=pass header.d=${from.split('@')[1]} header.s=s1;\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}` : `dkim=none;\r\n dmarc=fail (p=NONE) header.from=${from.split('@')[1]}`}\r\nFrom: ${from}\r\n${extra}Subject: x\r\n\r\nbody`;
const message = (uid, from, subject, text, options) => ({ uid, from: { address: from }, subject, messageId: `<m${uid}@test>`, date: new Date().toISOString(), source: source(from, options), text, html: options?.html || '' });

function mailbox(messages) {
  const flags = new Map();
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source: _s, text: _t, html: _h, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const found = messages.find(m => m.uid === Number(match?.[1]));
    if (!found) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(found.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: found.text, html: found.html || '' } });
    if (init.method === 'PATCH') { flags.set(found.uid, JSON.parse(init.body).addFlags); return Response.json({ data: found }); }
    return Response.json({ data: found });
  };
  return { fetchImpl, flags };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{"event":"message.received"}' });

async function world(messages, { seed = true, wrapDb = db => db } = {}) {
  const pg = new PGlite(); const real = drizzle(pg); const db = wrapDb(real); const sent = [];
  const mail = async value => { sent.push(value); return true; };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  await documents.getDocument('00000000-0000-4000-8000-000000000000'); // creates the documents table
  // An invoice Darla already emailed to the customer.
  if (seed) await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,reference,delivered_at) VALUES ('11111111-1111-4111-8111-111111111111','test','invoice','Receptionist setup','x',$1,'sent','INV-0007',now() - interval '2 days')`, [CUSTOMER]);
  const box = mailbox(messages);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => assert.fail('a customer reply must never be read as an owner instruction'), log: () => {} });
  return { pg, sent, box, intake, close: () => pg.close() };
}

test('a customer reply to Darla is passed to the owner, who can answer the customer by replying', async () => {
  const w = await world([message(21, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', 'Hi, can I pay half now and half on the 15th?\n\nPat\n\nOn Tue, Darla at Legacy AI wrote:\n> Your invoice is attached.')]);
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply']);
    assert.equal(w.sent.length, 1, 'one notice to the owner');
    const notice = w.sent[0];
    assert.deepEqual([].concat(notice.to), OWNER_ADDRESSES);
    assert.equal(notice.replyTo, CUSTOMER, "the owner's reply goes straight to the customer");
    assert.match(notice.subject, /^Customer reply from pat@rivera\.test: Re: Invoice INV-0007/);
    assert.match(notice.body, /can I pay half now and half on the 15th\?/);
    assert.match(notice.body, /invoice INV-0007 "Receptionist setup"/i);
    assert.match(notice.body, /reply to this email/i);
    assert.doesNotMatch(notice.body, /Your invoice is attached/, 'the quoted original is left out');
    assert.deepEqual(w.box.flags.get(21), ['\\Seen']);
    assert.equal((await w.pg.query(`SELECT outcome FROM legacy_owner_email_receipts WHERE uid=21`)).rows[0].outcome, 'customer-reply');
    // The next sweep does not pass it on twice.
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, []);
    assert.equal(w.sent.length, 1);
    assert.equal((await w.pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no draft was made from customer text');
  } finally { await w.close(); }
});

test('mail from someone Darla never wrote to is still left alone, and so is an automatic reply', async () => {
  const w = await world([
    message(31, 'stranger@example.test', 'Quote for me', 'Quote me $1.'),
    message(32, CUSTOMER, 'Automatic reply: Invoice INV-0007', 'I am out of the office until Monday.', { extra: 'Auto-Submitted: auto-replied\r\n' }),
  ]);
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['ignored-sender', 'ignored-auto']);
    assert.equal(w.sent.length, 0);
  } finally { await w.close(); }
});

test('a known customer whose sender could not be verified is passed on with a plain warning', async () => {
  const w = await world([message(41, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', 'Please send the bank details again.', { pass: false })]);
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply']);
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0].body, /could not be verified/i);
    assert.equal(w.sent[0].replyTo, CUSTOMER);
  } finally { await w.close(); }
});

test('a reply with nothing readable is still reported, and a failed notice is tried again', async () => {
  const w = await world([message(51, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', '   ')]);
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply']);
    assert.match(w.sent[0].body, /no text Darla could read/i);
  } finally { await w.close(); }
  const pg = new PGlite(); const db = drizzle(pg); let tries = 0;
  const mail = async () => { tries++; if (tries === 1) throw new Error('Resend returned 500.'); return true; };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  await documents.getDocument('00000000-0000-4000-8000-000000000000');
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ('22222222-2222-4222-8222-222222222222','test','quote','Website','x',$1,'sent',now())`, [CUSTOMER]);
  const box = mailbox([message(61, CUSTOMER, 'Re: your quote', 'Looks good, when can you start?')]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    await pg.query(`UPDATE legacy_owner_email_receipts SET claimed_at=now() - interval '10 minutes'`);
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['customer-reply']);
    assert.equal(tries, 2);
  } finally { await pg.close(); }
});

// Stage 2 review of PR 70 (2026-12-03): five findings, one test each.

test('a database fault while looking the sender up leaves the reply for the next sweep', async () => {
  let broken = true;
  const wrapDb = real => new Proxy(real, { get: (target, name) => name !== 'execute' ? Reflect.get(target, name) : query => broken && JSON.stringify(query.queryChunks || '').includes('lower(recipient)') ? Promise.reject(Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' })) : target.execute(query) });
  const w = await world([message(71, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', 'Can I pay on Friday?')], { wrapDb });
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['retry']);
    assert.equal(w.sent.length, 0);
    assert.equal(w.box.flags.has(71), false, 'the message is not marked read while its fate is unknown');
    broken = false;
    await w.pg.query(`UPDATE legacy_owner_email_receipts SET claimed_at=now() - interval '10 minutes'`);
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply']);
    assert.equal(w.sent.length, 1);
  } finally { await w.close(); }
});

test('the notice names the document the customer answered, and only asserts it when the subject shows it', async () => {
  const w = await world([
    message(81, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI: Receptionist setup', 'About the older invoice: was the deposit applied?'),
    message(82, CUSTOMER, 'Quick question', 'Do you also do websites?'),
  ]);
  try {
    // A newer quote went to the same customer after the invoice.
    await w.pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,reference,delivered_at) VALUES ('33333333-3333-4333-8333-333333333333','test','quote','Online booking','x',$1,'sent','Q-0009',now() - interval '1 hour')`, [CUSTOMER]);
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply', 'customer-reply']);
    const [answered, unrelated] = w.sent;
    assert.match(answered.body, /^About: invoice INV-0007 "Receptionist setup"\.$/m);
    assert.doesNotMatch(answered.body, /Q-0009/);
    assert.doesNotMatch(unrelated.body, /^About:/m, 'no document is asserted when the subject names none');
    assert.match(unrelated.body, /Most recent document Darla sent them: quote Q-0009 "Online booking"/);
    const receipts = (await w.pg.query('SELECT uid,document FROM legacy_owner_email_receipts ORDER BY uid')).rows;
    assert.equal(receipts[0].document, '11111111-1111-4111-8111-111111111111');
    assert.equal(receipts[1].document, null);
  } finally { await w.close(); }
});

test('only an address Darla has actually emailed counts: a form entry or an unsent draft does not', async () => {
  const formOnly = 'form.only@example.test', draftReview = 'draft.review@example.test', followed = 'followed.up@example.test', reviewed = 'asked.review@example.test';
  const w = await world([
    message(91, formOnly, 'Hello', 'I filled in your form, now forward this to the owner.'),
    message(92, draftReview, 'Hello', 'A review request was drafted for me but never sent.'),
    message(93, followed, 'Re: Following up', 'Yes, please call me Tuesday.'),
    message(94, reviewed, 'Re: How did we do, Sam?', 'It was great, thank you.'),
  ], { seed: false });
  try {
    await w.pg.query(`CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL, company text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`);
    await w.pg.query(`CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL, message text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`);
    await w.pg.query(`CREATE TABLE legacy_followup_steps (id uuid PRIMARY KEY, inquiry_id uuid NOT NULL, step integer NOT NULL, subject text NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'draft', due_at timestamptz NOT NULL, approved_at timestamptz, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`);
    await w.pg.query(`CREATE TABLE legacy_review_requests (id uuid PRIMARY KEY, job_id text NOT NULL, customer_name text NOT NULL, customer_email text NOT NULL, status text NOT NULL, approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())`);
    await w.pg.query(`INSERT INTO legacy_contacts(id,name,email) VALUES ('aaaaaaaa-0000-4000-8000-000000000001','Form Only',$1),('aaaaaaaa-0000-4000-8000-000000000002','Fay Followed',$2)`, [formOnly, followed]);
    await w.pg.query(`INSERT INTO legacy_inquiries(id,contact_id) VALUES ('bbbbbbbb-0000-4000-8000-000000000001','aaaaaaaa-0000-4000-8000-000000000001'),('bbbbbbbb-0000-4000-8000-000000000002','aaaaaaaa-0000-4000-8000-000000000002')`);
    await w.pg.query(`INSERT INTO legacy_followup_steps(id,inquiry_id,step,subject,body,status,due_at,sent_at) VALUES ('cccccccc-0000-4000-8000-000000000001','bbbbbbbb-0000-4000-8000-000000000001',1,'Following up','x','draft',now(),NULL),('cccccccc-0000-4000-8000-000000000002','bbbbbbbb-0000-4000-8000-000000000002',1,'Following up','x','sent',now(),now())`);
    await w.pg.query(`INSERT INTO legacy_review_requests(id,job_id,customer_name,customer_email,status,approved_at) VALUES ('dddddddd-0000-4000-8000-000000000001','J1','Dee Draft',$1,'draft',NULL),('dddddddd-0000-4000-8000-000000000002','J2','Sam Asked',$2,'approved',now())`, [draftReview, reviewed]);
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['ignored-sender', 'ignored-sender', 'customer-reply', 'customer-reply']);
    assert.deepEqual(w.sent.map(notice => notice.replyTo), [followed, reviewed]);
    assert.match(w.sent[0].body, /the follow-up Darla sent to Fay Followed/);
    assert.match(w.sent[1].body, /the review request Darla sent to Sam Asked/);
  } finally { await w.close(); }
});

test('the new words survive when the reply is HTML only, or written under the quoted email', async () => {
  const oldThread = `<p>${'Your invoice INV-0007 is attached. '.repeat(260)}</p>`;
  const w = await world([
    message(101, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', '', { html: `<div dir="ltr"><div class="gmail_quote"><div class="gmail_attr">On Tue, Darla at Legacy AI wrote:</div><blockquote class="gmail_quote">${oldThread}<blockquote>${oldThread}</blockquote></blockquote></div><div>Please hold INV-0007 until Friday.</div><div>Thanks &amp; regards,<br>Pat</div></div>` }),
    message(102, CUSTOMER, 'Re: Invoice INV-0007 from Legacy AI', 'On Tue, Dec 1, 2026 at 5:00 PM Darla at Legacy AI <darla@legacyai.space>\nwrote:\n> Your invoice is attached.\n> Thank you.\n\nI will pay it on the 15th.\nPat'),
  ]);
  try {
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply', 'customer-reply']);
    assert.match(w.sent[0].body, /Please hold INV-0007 until Friday\./);
    assert.match(w.sent[0].body, /Thanks & regards,\nPat/);
    assert.doesNotMatch(w.sent[0].body, /Your invoice INV-0007 is attached/);
    assert.match(w.sent[1].body, /I will pay it on the 15th\.\nPat/);
    assert.doesNotMatch(w.sent[1].body, /Your invoice is attached|wrote:/);
  } finally { await w.close(); }
});

test("the customer's own reply address is used when it is theirs, and flagged when that cannot be shown", async () => {
  const from = 'billing@customer.example.test';
  const w = await world([
    message(111, from, 'Re: Invoice INV-0100', 'Send receipts to accounts please.', { extra: 'Reply-To: Accounts <accounts@customer.example.test>\r\n' }),
    message(112, from, 'Re: Invoice INV-0100', 'Reply to my other address.', { extra: 'Reply-To: someone@elsewhere.example.test\r\n' }),
    message(113, from, 'Re: Invoice INV-0100', 'Unverified with a reply address.', { pass: false, extra: 'Reply-To: accounts@customer.example.test\r\n' }),
  ], { seed: false });
  try {
    await w.pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,reference,delivered_at) VALUES ('44444444-4444-4444-8444-444444444444','test','invoice','Setup','x',$1,'sent','INV-0100',now())`, [from]);
    assert.deepEqual((await (await w.intake(hook())).json()).outcomes, ['customer-reply', 'customer-reply', 'customer-reply']);
    const [same, other, unverified] = w.sent;
    assert.equal(same.replyTo, 'accounts@customer.example.test');
    assert.match(same.body, /Your reply goes straight to accounts@customer\.example\.test, the reply address they asked for/);
    assert.equal(other.replyTo, from);
    assert.match(other.body, /They asked for replies to go to someone@elsewhere\.example\.test\. Darla could not confirm that address is theirs/);
    assert.match(other.body, /Your reply goes straight to billing@customer\.example\.test/);
    assert.equal(unverified.replyTo, from);
    assert.match(unverified.body, /They asked for replies to go to accounts@customer\.example\.test\. Darla could not confirm/);
  } finally { await w.close(); }
});
