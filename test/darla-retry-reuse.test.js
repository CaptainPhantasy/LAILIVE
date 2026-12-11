import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, requestInstructions } from '../lib/owner-email-intake.js';
import { SERVICES, serviceInstructions } from '../lib/darla-services.js';

// Fixtures, not real secrets.
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = 'douglastalley1977@gmail.com';
const signed = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=gmail.com header.s=1;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=gmail.com\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;
const mailbox = messages => async url => {
  const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
  if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
  const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
  const message = messages.find(m => m.uid === Number(match?.[1]));
  if (!message) return new Response('{}', { status: 404 });
  if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
  if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
  return Response.json({ data: message });
};
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });
const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });

test('a retry reuses the first reading, so only the failed step runs again, and the failure names its cause', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const mail = async () => {};
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 40, from: { address: OWNER }, subject: 'Blog post', messageId: '<b1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Write a blog post about frozen condensate lines before this weekend.' }];
  let readings = 0, runs = 0;
  const extract = async () => { readings++; return { kind: 'service', service: 'content', title: 'Frozen condensate lines', content: 'Write a blog post about frozen condensate lines.' }; };
  // The service step fails once (as the content draft did on Dec 10), then works.
  const services = async () => { runs++; if (runs === 1) throw new Error('No object generated: response did not match schema.'); return { ok: true, message: 'Your blog draft is ready.' }; };
  const logged = [];
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages), extract, services, log: entry => logged.push(entry) });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    const failed = logged.find(entry => entry.event === 'owner_email_intake_failed');
    assert.equal(failed.error, 'the content draft could not be finished');
    assert.match(failed.cause, /did not match schema/, 'the step\'s own reason is in the log');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    assert.deepEqual((await (await intake(sweep())).json()).outcomes, ['service-content']);
    assert.equal(readings, 1, 'the email was read once, not once per attempt');
    assert.equal(runs, 2, 'the failed step ran again');
    assert.ok(logged.some(entry => entry.event === 'owner_email_intake_reading_reused'));
  } finally { await pg.close(); }
});

test('long notes are not rejected, and finished text is read as a letter copied in full', () => {
  const briefing = 'Good afternoon Dave. '.repeat(400); // about 8,400 characters, longer than the old 6,000 limit
  assert.equal(SERVICES.content.fields.partial().safeParse({ topic: 'Daily briefing', channel: 'email', notes: briefing }).success, true);
  assert.match(requestInstructions, /finished text of his own[\s\S]*choose letter[\s\S]*never summarize, shorten or rewrite it/);
});

test('service instructions keep their fixed text first and the date last, so the cached part is the same every day', () => {
  const monday = serviceInstructions('content', '2026-12-14');
  const tuesday = serviceInstructions('content', '2026-12-15');
  const cut = monday.indexOf('2026-12-14');
  assert.ok(cut > monday.length - 40, 'the date is at the very end');
  assert.equal(tuesday.slice(0, cut), monday.slice(0, cut), 'everything before the date is identical');
});
