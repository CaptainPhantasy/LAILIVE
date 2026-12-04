// Darla's tagged hold notices route his reply to the intake mailbox, and the
// "which one" check finds this customer's newer document however many other
// customers' newer documents there are (PR 81 review, 2026-12-04).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla-intake@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', RESEND_FROM: 'Darla <darla@legacyai.space>', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = OWNER_ADDRESSES[0];
const signed = from => { const domain = from.split('@')[1]; return `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${domain} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${domain}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`; };
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });

function mailbox(messages) {
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(m => m.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
  return { fetchImpl };
}

async function setup() {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'Quote for Pat Rivera', messageId: '<n1@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Please quote Pat Rivera at Rivera Properties, pat@rivera.test: receptionist setup $640.' }];
  const box = mailbox(messages);
  const extract = async () => ({ kind: 'quote', title: 'Receptionist setup', content: 'Receptionist setup for Rivera Properties.', recipient: 'pat@rivera.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Pat Rivera', company: 'Rivera Properties' } } });
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
  const [{ id }] = (await pg.query('SELECT id FROM legacy_owner_documents')).rows;
  const tag = `[Draft ${id.slice(0, 8)} v1]`;
  let uid = 1;
  const reply = async (text, subject = `Re: Draft for approval: Receptionist setup ${tag}`) => {
    uid += 1;
    messages.push({ uid, from: { address: OWNER }, subject, messageId: `<n${uid}@mail.gmail.com>`, date: new Date().toISOString(), source: signed(OWNER), text });
    const before = sent.length;
    const { outcomes } = await (await intake(hook())).json();
    return { outcome: outcomes.at(-1), mails: sent.slice(before) };
  };
  return { pg, id, tag, reply, sent };
}

test('every tagged hold notice asks for APPROVE and sends his reply to the intake mailbox', async () => {
  const { tag, reply } = await setup();
  const cases = [
    ['held-below-quote', () => reply('APPROVE\n\nOn Tue Douglas wrote:\n> change the price to 900')],
    ['held-subject', () => reply('APPROVE', `Re: Draft for approval: Receptionist setup ${tag} - change the total to 450 first`)],
    ['kind-mismatch', () => reply('Send the invoice')],
    ['held-hold-reply', () => reply('Yes', `Re: Not sent: Receptionist setup ${tag}`)],
    ['edit-failed', () => reply('Hmm, not sure about this one')],
  ];
  for (const [expected, run] of cases) {
    const { outcome, mails } = await run();
    assert.equal(outcome, expected);
    const notices = mails.filter(m => /^Not (?:sent|changed)/.test(m.subject));
    assert.equal(notices.length, 1, `${expected}: one notice`);
    assert.equal(notices[0].replyTo, env.OWNER_INTAKE_ADDRESS, `${expected}: replyTo is the intake address`);
    assert.ok(notices[0].subject.includes(tag));
  }
});

test('the "which one" check finds his newer draft behind ten newer drafts for other customers', async () => {
  const { pg, id, tag, reply } = await setup();
  const copy = (recipient, client, minutes) => pg.query(`INSERT INTO legacy_owner_documents (id, call_id, kind, title, content, recipient, items, fields, status, version, created_at)
    SELECT gen_random_uuid(), call_id || $1, kind, title || $1, content, $2, items, jsonb_set(coalesce(fields, '{}'::jsonb), '{client,name}', to_jsonb($3::text)), 'draft', 1, created_at + ($4 || ' minutes')::interval FROM legacy_owner_documents WHERE id = $5`, [`-${recipient}`, recipient, client, String(minutes), id]);
  await copy('pat@rivera.test', 'Pat Rivera', 1);
  for (let i = 0; i < 11; i++) await copy(`other${i}@example.test`, `Other Customer ${i}`, 10 + i);
  const { outcome, mails } = await reply('APPROVE');
  assert.equal(outcome, 'held-newer-draft');
  const notice = mails.find(m => m.subject.startsWith('Not sent, which one:'));
  assert.ok(notice?.subject.includes(tag));
  assert.equal(notice.replyTo, env.OWNER_INTAKE_ADDRESS);
  assert.equal((notice.body.match(/A newer one/g) || []).length, 1, 'only his customer\'s newer draft is named');
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents WHERE id = $1', [id])).rows[0].status, 'draft');
});
