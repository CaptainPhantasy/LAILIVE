import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';

// Fixtures, not real secrets.
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = 'douglastalley1977@gmail.com';
const signed = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=gmail.com header.s=1;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=gmail.com\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;

function mailbox(messages) {
  return async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(m => m.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
}
const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });

test('a mailbox check with nothing new logs nothing; real email is logged once per email and per run', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const mail = async () => {};
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [];
  const logged = [];
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages), extract: async () => ({ kind: 'field_report', title: 'Lobby sensor', content: 'Replaced the lobby sensor.' }), log: entry => logged.push(entry) });
  try {
    // The half-hourly check on an empty mailbox: answered, and silent in the logs.
    for (let i = 0; i < 3; i++) assert.deepEqual(await (await intake(sweep())).json(), { ok: true, processed: 0, outcomes: [] });
    assert.deepEqual(logged, [], 'an idle check is not a delivery and writes no line');

    // One real email, found by the check: one line for the email, one for the run, no delivery line.
    messages.push({ uid: 5, from: { address: OWNER }, subject: 'Field report', messageId: '<f1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Field report: replaced the lobby sensor at Rivera Properties.' });
    assert.equal((await (await intake(sweep())).json()).processed, 1);
    assert.deepEqual(logged.map(e => e.event), ['owner_email_intake', 'owner_email_intake_run']);
    assert.equal(logged[0].uid, 5);
    assert.equal(logged[1].trigger, 'sweep');
    assert.equal(logged.filter(e => e.event === 'owner_email_intake_delivery').length, 0);

    // The next check sees the same email already handled: nothing more is logged.
    logged.length = 0;
    await intake(sweep());
    assert.deepEqual(logged, []);

    // Hostinger's webhook is a delivery, and is still logged as one.
    await intake(hook());
    assert.deepEqual(logged.map(e => e.event), ['owner_email_intake_delivery']);
  } finally { await pg.close(); }
});

test('the mailbox check runs twice an hour, one of them beside the hourly monitor, so the database can sleep in between', () => {
  const { crons } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const minutes = path => crons.find(cron => cron.path === path).schedule.split(' ')[0].split(',');
  assert.deepEqual(minutes('/api/frontdesk/intake'), ['11', '41']);
  assert.ok(minutes('/api/frontdesk/intake').includes(minutes('/api/owner/monitor')[0]));
});
