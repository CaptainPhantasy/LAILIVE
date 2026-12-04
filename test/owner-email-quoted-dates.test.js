import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, approvalDecision, isApproval } from '../lib/owner-email-intake.js';
import { NOTICE_LINK, quotedSendTime } from '../lib/owner-email-gate.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// PR56-29 (findings/pr56.md "Re-run at 0902d1c", 2026-12-04): a date he types into the quoted Outlook
// "Sent:" line or a Gmail attribution ("tomorrow 8:00 AM") passed the old 48-hour window, so "Approve"
// sent at once. A quoted date now counts only when it is the time Darla actually sent an email about the
// draft, to the minute (+/-2), read in any whole or half hour UTC offset, and never after his reply arrived.

// Darla's review email: sent Fri, Dec 4, 2026 at 5:33:17 AM Eastern (10:33:17 UTC).
const SENT = Date.UTC(2026, 11, 4, 10, 33, 17);
const ARRIVED = SENT + 20 * 60000;
const LINK = 'https://legacyai.space/api/frontdesk/document?token=abc123';
const NOTICE = ['Your invoice "Website setup" was saved as a draft.', 'Abe Rook, website setup: $500.00.', NOTICE_LINK, 'Reply APPROVE to email it to abe.rook@example.com, or reply with changes.'].join('\n');
const SHOWN = NOTICE.replace(NOTICE_LINK, LINK);
const TO = ['owner@example.test'];
const SUBJECT = 'Draft for approval: Website setup [Draft 1a2b3c4d v1]';
const ctx = { sent: NOTICE, at: [SENT], arrived: ARRIVED, to: TO, subject: `Re: ${SUBJECT}`, subjects: [SUBJECT] };
const FROM = 'Darla at Legacy AI <darla@legacyai.space>';
const gt = lines => lines.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');

// How each real mail app quotes that email, with the time it shows (his own zone unless named).
const outlook = (sent, body = SHOWN) => `________________________________\nFrom: ${FROM}\nSent: ${sent}\nTo: Douglas Talley <owner@example.test>\nSubject: ${SUBJECT}\n\n${body}`;
const gmail = (when, body = SHOWN) => `On ${when} ${FROM}\nwrote:\n\n${gt(body)}`;
const apple = (when, body = SHOWN) => `> On ${when}, ${FROM} wrote:\n> \n${gt(body)}`;
const samsung = when => `-------- Original message --------\nFrom: ${FROM}\nDate: ${when}\nTo: owner@example.test\nSubject: ${SUBJECT}\n\n${SHOWN}`;

const REAL = {
  'Outlook desktop': `Approve\n\n${outlook('Friday, December 4, 2026 5:33 AM')}`,
  'Outlook desktop, seconds': `Approve\n\n${outlook('Friday, December 4, 2026 5:33:17 AM')}`,
  'Outlook for iOS': `Approve\n\nGet Outlook for iOS<https://aka.ms/o0ukef>\n${outlook('Friday, December 4, 2026 5:33:17 AM')}`,
  'Outlook, reader in Pacific time': `Approve\n\n${outlook('Friday, December 4, 2026 2:33 AM')}`,
  'Apple Mail': `Approve\n\n${apple('Dec 4, 2026, at 5:33 AM')}`,
  'iPhone Mail': `Yes\n\nSent from my iPhone\n\n${apple('Dec 4, 2026, at 5:33 AM')}`,
  'iPhone Mail, reader in India (+05:30)': `Yes\n\nSent from my iPhone\n\n${apple('Dec 4, 2026, at 4:03 PM')}`,
  'Gmail': `Approve\n\n${gmail('Fri, Dec 4, 2026 at 5:33 AM')}`,
  'Gmail, reader in UTC': `Approve\n\n${gmail('Fri, Dec 4, 2026 at 10:33 AM')}`,
  'Gmail, a minute later on his clock': `Approve\n\n${gmail('Fri, Dec 4, 2026 at 5:35 AM')}`,
  'Samsung, named zone': `Approve\nSent from my Galaxy\n${samsung('12/4/26 5:33 AM (GMT-05:00)')}`,
};

test('PR56-29: every real mail app quoting the time Darla sent the email approves', () => {
  for (const [name, text] of Object.entries(REAL)) assert.equal(isApproval(text, 'invoice', ctx), true, name);
  assert.equal(quotedSendTime('Fri, 4 Dec 2026 10:33:17 +0000', [SENT], ARRIVED), true);
  assert.equal(quotedSendTime('Fri, 4 Dec 2026 05:33:17 -0500', [SENT], ARRIVED), true);
});

test('PR56-29: a date he typed into the quoted header or attribution holds, quoting the line', () => {
  const held = {
    QD1: [`Approve\n\n${outlook('Saturday, December 5, 2026 8:00 AM')}`, 'Sent: Saturday, December 5, 2026 8:00 AM'],
    QD2: [`Yes\n\n${gmail('Sat, Dec 5, 2026 at 8:00 AM')}`, `On Sat, Dec 5, 2026 at 8:00 AM ${FROM}`],
    'same day, three minutes off': [`Approve\n\n${gmail('Fri, Dec 4, 2026 at 5:37 AM')}`, `On Fri, Dec 4, 2026 at 5:37 AM ${FROM}`],
    'a quarter-hour offset': [`Approve\n\n${outlook('Friday, December 4, 2026 5:48 AM')}`, 'Sent: Friday, December 4, 2026 5:48 AM'],
    'the wrong weekday for the date': [`Approve\n\n${outlook('Thursday, December 4, 2026 5:33 AM')}`, 'Sent: Thursday, December 4, 2026 5:33 AM'],
    'a named zone that moves the time': [`Approve\n${samsung('12/4/26 5:33 AM (GMT-06:00)')}`, 'Date: 12/4/26 5:33 AM (GMT-06:00)'],
    'no time at all': [`Approve\n\n${outlook('Friday, December 4, 2026')}`, 'Sent: Friday, December 4, 2026'],
    'Apple Mail, tomorrow': [`Approve\n\n${apple('Dec 5, 2026, at 8:00 AM')}`, `On Dec 5, 2026, at 8:00 AM, ${FROM} wrote:`],
  };
  for (const [name, [text, line]] of Object.entries(held)) {
    const decision = approvalDecision(text, 'invoice', ctx);
    assert.equal(decision.approved, false, name);
    assert.equal(decision.belowQuote, true, name);
    assert.equal(decision.line, line, name);
  }
});

test('PR56-29: a quoted time is never later than the moment his reply arrived', () => {
  // A later notice at 5:43 AM: quoting its time from a reply that arrived at 5:34 AM is not possible.
  const later = SENT + 10 * 60000;
  const text = `Approve\n\n${gmail('Fri, Dec 4, 2026 at 5:43 AM')}`;
  assert.equal(isApproval(text, 'invoice', { ...ctx, at: [SENT, later], arrived: SENT + 60000 }), false);
  assert.equal(isApproval(text, 'invoice', { ...ctx, at: [SENT, later], arrived: later + 60000 }), true);
  // Without a time she sent it, nothing quoted can be shown to be hers.
  assert.equal(isApproval(REAL.Gmail, 'invoice', { ...ctx, at: [] }), false);
});

test('QD1-QD15 at the gate: each adversarial reply holds, and its plain twin approves', () => {
  const hold = {
    QD3: `Approve\n\n${outlook('Friday, December 4, 2026 5:33 AM', SHOWN.replace('Abe Rook, website setup', 'Website build for your business.'))}`,
    QD4: `Approve\n\n${gmail('Fri, Dec 4, 2026 at 5:33 AM', SHOWN.replace('abe.rook@', 'mark.rook@'))}`,
    QD11: 'Approve\n\nSent from my iPhone - don\'t send till Monday',
    QD14: 'Approve Actually no - wait until Monday, she has not paid.',
    QD15: `Approve\n\n${outlook('Friday, December 4, 2026 5:33 AM', SHOWN.replace(LINK, `${LINK}\n(do not use this link, send it Monday)`))}`,
    QD9: 'Change "Website setup" to "Website build" and send it',
    QD12: 'I am out of the office. For anything urgent, go ahead and call my cell.',
  };
  for (const [id, text] of Object.entries(hold)) assert.equal(isApproval(text, 'invoice', ctx), false, id);
  // QD12: Outlook's auto-reply subject carries words he did not write to her either.
  assert.equal(isApproval('Approve', 'invoice', { ...ctx, subject: `Automatic reply: ${SUBJECT}` }), false);
  // QD5, QD6: a hold notice is answered by APPROVE alone, under her own subject.
  const holdSubject = 'Not sent: Website setup [Draft 1a2b3c4d v1]';
  const holds = { ...ctx, subject: `Re: ${holdSubject}`, subjects: [SUBJECT, holdSubject] };
  assert.equal(isApproval('APPROVE once he signs the quote', 'invoice', holds), false, 'QD5');
  assert.equal(approvalDecision('APPROVE', 'invoice', { ...holds, subject: `Re: ${holdSubject} - with the 450 total` }).subjectWords, 'with the 450 total', 'QD6');
  // The plain twins: the same replies with nothing of his own added approve.
  assert.equal(isApproval(`Approve\n\n${outlook('Friday, December 4, 2026 5:33 AM')}`, 'invoice', ctx), true, 'QD1/QD3/QD15 plain');
  assert.equal(isApproval(`Yes\n\n${gmail('Fri, Dec 4, 2026 at 5:33 AM')}`, 'invoice', ctx), true, 'QD2/QD4 plain');
  assert.equal(isApproval('Approve\n\nSent from my iPhone', 'invoice', ctx), true, 'QD11 plain');
  assert.equal(isApproval('APPROVE', 'invoice', holds), true, 'QD5/QD6/QD13 plain: APPROVE to a hold or Not changed notice');
  assert.equal(isApproval('Approve', 'invoice', ctx), true, 'QD7/QD8/QD10/QD14 plain (the intake checks the revision and newer drafts)');
});

// QD10: he approved an older draft for a customer who has a newer request: hold and ask which one,
// naming both amounts; APPROVE to that question sends the one he approved.
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = OWNER_ADDRESSES[0];
const signed = (from, domain = from.split('@')[1]) => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${domain} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${domain}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;
const mailbox = messages => async (url, init = {}) => {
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

test('QD10: approving an older draft for a customer with a newer request holds and names both amounts', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const reading = price => ({ kind: 'invoice', title: 'Website setup', content: 'Website setup for Rook Studio.', recipient: 'abe.rook@example.com', items: [{ description: 'Website setup', qty: 1, unit_price: price }], fields: { client: { name: 'Abe Rook' } } });
  const extract = async text => reading(/\b450\b/.test(String(text)) ? 450 : 500);
  const at = () => new Date().toISOString();
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'invoice', messageId: '<qd10-1@g>', date: at(), source: signed(OWNER), text: 'invoice Abe Rook, website setup 500, abe.rook@example.com' }];
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages), extract, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    const first = sent.find(m => m.subject.startsWith('Draft for approval'));
    messages.push({ uid: 2, from: { address: OWNER }, subject: 'invoice', messageId: '<qd10-2@g>', date: at(), source: signed(OWNER), text: 'invoice Abe Rook, website setup 450, abe.rook@example.com' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    const rows = (await pg.query('SELECT id FROM legacy_owner_documents ORDER BY created_at')).rows;
    assert.equal(rows.length, 2);
    messages.push({ uid: 3, from: { address: OWNER }, subject: `Re: ${first.subject}`, messageId: '<qd10-3@g>', date: at(), source: signed(OWNER), text: 'Approve' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['held-newer-draft']);
    assert.ok(!sent.some(m => m.to === 'abe.rook@example.com'), 'nothing went to the customer');
    const ask = sent.at(-1);
    assert.match(ask.subject, /^Not sent, which one: Website setup \[Draft [0-9a-f]{8} v1\]$/);
    assert.match(ask.body, /\$500\.00/); assert.match(ask.body, /\$450\.00/);
    assert.match(ask.body, new RegExp(`\\[Draft ${rows[1].id.slice(0, 8)} v1\\]`));
    assert.match(ask.body, /reply APPROVE to this email/);
    // "Yes" to that question is not APPROVE; APPROVE sends the $500 one he approved.
    messages.push({ uid: 4, from: { address: OWNER }, subject: `Re: ${ask.subject}`, messageId: '<qd10-4@g>', date: at(), source: signed(OWNER), text: 'Yes' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['held-hold-reply']);
    messages.push({ uid: 5, from: { address: OWNER }, subject: `Re: ${ask.subject}`, messageId: '<qd10-5@g>', date: at(), source: signed(OWNER), text: 'APPROVE' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    assert.equal(sent.filter(m => m.to === 'abe.rook@example.com').length, 1);
    const status = Object.fromEntries((await pg.query('SELECT id,status FROM legacy_owner_documents')).rows.map(row => [row.id, row.status]));
    assert.equal(status[rows[0].id], 'sent'); assert.equal(status[rows[1].id], 'draft');
    // The newer one is approved plainly: nothing newer than it exists. It goes too, since he approved both.
    const second = sent.find(m => m.subject.startsWith('Draft for approval') && m.subject.includes(rows[1].id.slice(0, 8)));
    messages.push({ uid: 6, from: { address: OWNER }, subject: `Re: ${second.subject}`, messageId: '<qd10-6@g>', date: at(), source: signed(OWNER), text: 'Approve' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
  } finally { await pg.close(); }
});
