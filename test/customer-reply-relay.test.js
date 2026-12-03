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
const message = (uid, from, subject, text, options) => ({ uid, from: { address: from }, subject, messageId: `<m${uid}@test>`, date: new Date().toISOString(), source: source(from, options), text });

function mailbox(messages) {
  const flags = new Map();
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source: _s, text: _t, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const found = messages.find(m => m.uid === Number(match?.[1]));
    if (!found) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(found.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: found.text, html: '' } });
    if (init.method === 'PATCH') { flags.set(found.uid, JSON.parse(init.body).addFlags); return Response.json({ data: found }); }
    return Response.json({ data: found });
  };
  return { fetchImpl, flags };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{"event":"message.received"}' });

async function world(messages) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); return true; };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  await documents.getDocument('00000000-0000-4000-8000-000000000000'); // creates the documents table
  // An invoice Darla already emailed to the customer.
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,reference,delivered_at) VALUES ('11111111-1111-4111-8111-111111111111','test','invoice','Receptionist setup','x',$1,'sent','INV-0007',now() - interval '2 days')`, [CUSTOMER]);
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
