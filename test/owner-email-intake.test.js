import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, senderAuthenticated, isApproval, groundRequest, sendRequested, approvalDecision, splitForwarded, attachmentNames, htmlToText } from '../lib/owner-email-intake.js';
import { cleanReplyBody } from '../lib/owner-reply.js';
import { canSendDraft } from '../lib/owner-documents.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';
import { applyPriceCorrection, mentionsPriceCorrection } from '../lib/owner-reply-edit.js';

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = 'douglastalley1977@gmail.com';
// How his mail app dates an email Darla sent a moment ago, in his time zone: the intake tests run in real
// time, and a quoted date must be within 48 hours of when she sent the email (PR56-27/28).
const quotedNow = () => {
  const at = new Date();
  const part = options => at.toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', ...options });
  const time = part({ hour: 'numeric', minute: '2-digit' });
  return { gmail: `${part({ weekday: 'short' })}, ${part({ month: 'short', day: 'numeric', year: 'numeric' })} at ${time}`, ios: `${part({ month: 'short', day: 'numeric', year: 'numeric' })}, at ${time}`, outlook: `${part({ weekday: 'long' })}, ${part({ month: 'long', day: 'numeric', year: 'numeric' })} ${time}` };
};
// The email Darla sent in the gate's unit cases: the lines those cases (and
// test/fixtures/owner-email-gate-cases.json) quote below his reply. Quoted
// history is taken off only when every line of it is in her email.
const NOTICE = ['Your invoice was saved.', 'Your draft was saved.', 'Your quote was saved. The draft PDF on your letterhead is attached.', 'Your quote Q-002 is ready.', 'saved', 'Draft for approval', 'Reply APPROVE to email it', 'Reply APPROVE to email it to tia@example.com'].join('\n');
// When Darla sent the email these cases quote: Thu, Dec 3, 2026, 5:00 PM Eastern. A quoted header or
// attribution counts as her history only when it dates one of her emails within 48 hours (PR56-27/28).
const SENT_AT = Date.UTC(2026, 11, 3, 22, 0);
// Every email Darla sent about the draft in those cases (2026-12-04, PR56-29): the review email at 5:00 PM,
// a "Reply applied" email at 5:10 PM and a notice at 5:45 PM Eastern. A quoted date counts only when it is
// one of these to the minute (+/-2), read in any whole or half hour UTC offset.
const SENT_TIMES = [SENT_AT, Date.UTC(2026, 11, 3, 22, 10), Date.UTC(2026, 11, 3, 22, 45)];
// The addresses and subjects of the emails these cases quote: the lane's test owner (douglas.test@example.test,
// owner@example.test) and the review subjects of the lane's draft.
const FIXTURE_TO = ['douglas.test@example.test', 'owner@example.test'];
const FIXTURE_SUBJECTS = ['Draft for approval', 'Draft for approval: Website setup', 'Draft for approval: Website setup [Draft 1a2b3c4d v1]'];
const darla = { sent: NOTICE, at: SENT_TIMES };
const signed = (from, domain = from.split('@')[1]) => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${domain} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${domain}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;

// A fake Hostinger Mail API mailbox.
function mailbox(messages) {
  const flags = new Map();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`);
    assert.equal(init.headers.Authorization, 'Bearer mail-token');
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(m => m.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    if (init.method === 'PATCH') { flags.set(message.uid, JSON.parse(init.body).addFlags); return Response.json({ data: message }); }
    return Response.json({ data: message });
  };
  return { fetchImpl, flags, calls };
}
const hook = (secret = 'hook-secret') => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });

test('the receiving server must authenticate the owner domain in its own, topmost header', () => {
  const trusted = { authserv: 'mx1.hostinger.com' };
  assert.equal(senderAuthenticated(signed(OWNER), OWNER, trusted).ok, true);
  assert.equal(senderAuthenticated(signed(OWNER, 'evil.example'), OWNER, trusted).ok, false);
  // A forged header below the receiving server's own one is ignored.
  const forged = `Authentication-Results: mx1.hostinger.com; dkim=none; spf=softfail; dmarc=fail header.from=gmail.com\r\n${signed(OWNER)}`;
  assert.equal(senderAuthenticated(forged, OWNER, trusted).ok, false);
  assert.equal(senderAuthenticated('From: x\r\n\r\nbody', OWNER, trusted).ok, false);
  // Only a configured server counts, and only by its exact name.
  assert.equal(senderAuthenticated(signed(OWNER), OWNER).ok, false);
  assert.match(senderAuthenticated(signed(OWNER), OWNER).reason, /mx1\.hostinger\.com/);
  assert.equal(senderAuthenticated(signed(OWNER).replace('mx1.hostinger.com;', 'mx1.hostinger.com.attacker.invalid;'), OWNER, trusted).ok, false);
  const provider = { authserv: '*.hostinger.io' };
  assert.equal(senderAuthenticated(signed(OWNER).replace('mx1.hostinger.com;', 'de-fra-smtpin13.hostinger.io;'), OWNER, provider).ok, true);
  assert.equal(senderAuthenticated(signed(OWNER).replace('mx1.hostinger.com;', 'smtpin.hostinger.io.attacker.invalid;'), OWNER, provider).ok, false);
  assert.equal(senderAuthenticated(signed(OWNER).replace('mx1.hostinger.com;', 'evilhostinger.io;'), OWNER, provider).ok, false);
});

test('approval is the first line alone, and a price must appear in the email', () => {
  // An "On ... wrote:" that is not Darla's (his own name, no date) is his line, so it holds (PR56-28).
  assert.equal(isApproval('APPROVE\n\nOn Tue Douglas wrote:'), false);
  assert.equal(isApproval('Approved.'), true);
  assert.equal(isApproval('approve but change the price to 500'), false);
  const { request, problems } = groundRequest({ kind: 'quote', title: 'Site', content: 'x', recipient: 'pat@rivera.test', items: [{ description: 'Website', qty: 1, unit_price: 3500 }] }, 'Quote Pat at pat@rivera.test for a website, $3,500.');
  assert.deepEqual(problems, []); assert.equal(request.items.length, 1);
  assert.equal(groundRequest({ kind: 'quote', title: 'T', content: 'x', items: [{ description: 'Calls', qty: 1, unit_price: 95 }] }, 'calls $95.50').request.items, undefined, 'a decimal prefix is not the stated price');
  const padded = groundRequest({ kind: 'quote', title: 'T', content: 'x', items: [{ description: 'Setup', qty: 99, unit_price: 640 }], fields: { tax: '40', client: { name: 'Pat', address: ['1 Main St'] }, until: '2030-01-01' } }, 'setup $640 for Pat');
  assert.equal(padded.request.items, undefined); assert.equal(padded.request.fields.tax, undefined); assert.equal(padded.request.fields.until, undefined); assert.deepEqual(padded.request.fields.client, { name: 'Pat', address: [] });
  const invented = groundRequest({ kind: 'quote', title: 'Site', content: 'x', recipient: 'made@up.test', items: [{ description: 'Website', qty: 1, unit_price: 4200 }] }, 'Quote Pat for a website.');
  assert.equal(invented.request.items, undefined); assert.equal(invented.request.recipient, undefined);
  assert.equal(invented.problems.length, 2);
});

test('an owner email becomes a branded draft; APPROVE sends it; other senders change nothing', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [
    { uid: 7, from: { address: OWNER }, subject: 'Quote for Pat Rivera', messageId: '<a1@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Please quote Pat Rivera at Rivera Properties, pat@rivera.test: receptionist setup $640, test calls 2 hours at $95.' },
    { uid: 8, from: { address: 'stranger@example.test' }, subject: 'Quote for me', messageId: '<b@x>', date: new Date().toISOString(), source: signed('stranger@example.test'), text: 'Quote me $1.' },
    { uid: 9, from: { address: OWNER }, subject: 'Invoice please', messageId: '<c@forged>', date: new Date().toISOString(), source: signed(OWNER, 'evil.example'), text: 'Invoice someone $9,999.' },
  ];
  const box = mailbox(messages);
  const extract = async () => ({ kind: 'quote', title: 'Receptionist setup', content: 'Receptionist setup and test calls for Rivera Properties.', recipient: 'pat@rivera.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }, { description: 'Test calls', qty: 2, unit: 'hr', unit_price: 95 }], fields: { client: { name: 'Pat Rivera', company: 'Rivera Properties' } } });
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    assert.equal((await intake(hook('wrong'))).status, 401);
    const first = await (await intake(hook())).json();
    assert.deepEqual(first.outcomes, ['drafted', 'ignored-sender', 'unverified']);
    const row = (await pg.query('SELECT id,kind,recipient,items,fields,status FROM legacy_owner_documents')).rows;
    assert.equal(row.length, 1, 'only the verified owner email made a draft');
    assert.equal(row[0].kind, 'quote'); assert.equal(row[0].status, 'draft'); assert.equal(row[0].items.length, 2);
    const notices = sent.filter(m => m.subject.startsWith('Draft for approval'));
    assert.equal(notices.length, 1, 'one review email to both owner addresses');
    assert.deepEqual(notices[0].to, OWNER_ADDRESSES);
    assert.ok(notices.every(m => m.replyTo === 'darla@legacyai.space' && m.subject.includes(`[Draft ${row[0].id.slice(0, 8)} v1]`) && /Reply APPROVE to email it to pat@rivera\.test/.test(m.body) && m.attachment?.url));
    assert.ok(sent.some(m => m.subject === 'Darla ignored an unverified request'));
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test' || m.to === 'stranger@example.test'));
    assert.deepEqual(box.flags.get(7), ['\\Seen']);
    // The same delivery again changes nothing.
    assert.equal((await (await intake(hook())).json()).processed, 0);
    // A figure changed in the wording of an itemised quote is refused.
    messages.push({ uid: 11, from: { address: OWNER }, subject: `Re: ${notices[0].subject}`, messageId: '<a3@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Change "Receptionist setup and test calls" to "Receptionist setup and 3 test calls"' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edit-failed']);
    assert.ok(sent.some(m => m.subject.startsWith('Not changed:') && /line items/.test(m.body)));
    assert.match(sent.at(-1).body, /Reply APPROVE to send the draft as it is, or send the change again\.$/, 'a held edit tells him what to reply');
    // A reply that is neither an approval nor an edit gets a plain answer, not edit-grammar jargon.
    messages.push({ uid: 13, from: { address: OWNER }, subject: `Re: ${notices[0].subject}`, messageId: '<a5@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Hmm, not sure about this one' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edit-failed']);
    assert.equal(sent.at(-1).body, 'I did not send it and did not change it. Reply APPROVE to email it to pat@rivera.test, or tell me what to change.');
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
    // A reply naming another kind of document ("Send an invoice" on a quote) is not an approval of the quote.
    messages.push({ uid: 16, from: { address: OWNER }, subject: `Re: ${notices[0].subject}`, messageId: '<a8@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Send an invoice' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['kind-mismatch']);
    assert.match(sent.at(-1).body, /^This draft is a quote .*, not an invoice, so I did not send or change it\. Reply APPROVE to email it to pat@rivera\.test, or email me a new request for the invoice\.$/);
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test'));
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
    // Approving a revision that is no longer current is refused.
    messages.push({ uid: 12, from: { address: OWNER }, subject: `Re: Draft for approval: Receptionist setup [Draft ${row[0].id.slice(0, 8)} v7]`, messageId: '<a4@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approve-failed']);
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test'));
    // Douglas replies APPROVE to the review notice; a long Re: Fwd: subject keeps its tag (past 200
    // characters). Words he adds to the subject are his (findings/pr56.md PR56-25), so only markers pad it.
    messages.push({ uid: 10, from: { address: OWNER }, subject: `${'Re: Fwd: '.repeat(24)}${notices[0].subject}`, messageId: '<a2@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: `APPROVE\n\nOn ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space> wrote:\n> Nothing has been sent to a customer.` });
    const second = await (await intake(hook())).json();
    assert.deepEqual(second.outcomes, ['approved']);
    const customer = sent.find(m => m.to === 'pat@rivera.test');
    assert.ok(customer, 'the customer got the document');
    assert.match(customer.subject, /^Quote Q-/); assert.ok(customer.html && customer.attachment?.url);
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
    assert.ok(sent.some(m => m.subject === 'Sent: Receptionist setup' && /pat@rivera\.test/.test(m.body)));
    // A thanks to the same notice after it went out is told it was already sent, not invited to send it again.
    const customerMails = sent.filter(m => m.to === 'pat@rivera.test').length;
    messages.push({ uid: 14, from: { address: OWNER }, subject: `Re: ${notices[0].subject}`, messageId: '<a6@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Thanks Darla!' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edit-failed']);
    assert.match(sent.at(-1).body, /already emailed to pat@rivera\.test\. Nothing was changed or sent again\./);
    assert.doesNotMatch(sent.at(-1).body, /did not send/);
    assert.equal(sent.filter(m => m.to === 'pat@rivera.test').length, customerMails);
    // A second APPROVE after it went out is told it was already sent, and sends nothing.
    messages.push({ uid: 15, from: { address: OWNER }, subject: `Re: ${notices[0].subject}`, messageId: '<a7@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['already-sent']);
    assert.match(sent.at(-1).body, /already emailed to pat@rivera\.test\. Nothing was sent again\./);
    assert.equal(sent.filter(m => m.to === 'pat@rivera.test').length, customerMails);
  } finally { await pg.close(); }
});

test('a reply with changes edits the draft, and a Board memo request is answered by the Board', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'Thank-you letter', messageId: '<l1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Letter to Sam Lee, sam@lee.test: thank you for the visit on Monday.' }];
  const box = mailbox(messages);
  let kind = 'letter';
  const extract = async () => kind === 'letter'
    ? { kind: 'letter', title: 'Thank you', content: 'Thank you for the visit on Monday.', recipient: 'sam@lee.test', fields: { client: { name: 'Sam Lee' } } }
    : { kind: 'board_request', title: 'Hire a second tech?', content: 'Should I hire a second technician this winter?' };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, generateBoard: async question => `Analysis of: ${question} \u2014 break-even \u2248 20 clients \u2192 pilot`, log: () => {} });
  try {
    await intake(hook());
    const doc = (await pg.query('SELECT id,version FROM legacy_owner_documents')).rows[0];
    messages.push({ uid: 2, from: { address: OWNER }, subject: `Re: Draft for approval: Thank you [Draft ${doc.id.slice(0, 8)} v1]`, messageId: '<l2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Change "the visit on Monday" to "the visit on Monday and the coffee"' });
    const edited = await (await intake(hook())).json();
    assert.deepEqual(edited.outcomes, ['edited']);
    const after = (await pg.query('SELECT content,version,status FROM legacy_owner_documents')).rows[0];
    assert.equal(after.status, 'draft'); assert.ok(after.version > doc.version);
    assert.ok(sent.some(m => m.subject.startsWith('Reply applied: Thank you [Draft ')));
    assert.ok(!sent.some(m => m.to === 'sam@lee.test'), 'an edit sends nothing to the customer');
    kind = 'board';
    messages.push({ uid: 3, from: { address: OWNER }, subject: 'Board question', messageId: '<b1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Board: should I hire a second technician this winter?' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    const board = (await pg.query("SELECT content,recipient FROM legacy_owner_documents WHERE kind='board_request'")).rows[0];
    assert.match(board.content, /Board analysis:\nAnalysis of: Should I hire/); assert.match(board.content, /\u2014 break-even about 20 clients -> pilot/); assert.equal(board.recipient, '');
  } finally { await pg.close(); }
});

test('a failed read is retried on a later delivery, then reported after the third try', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 5, from: { address: OWNER }, subject: 'Field report', messageId: '<f1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Field report: replaced the lobby sensor at Rivera Properties.' }];
  const box = mailbox(messages);
  let down = true;
  const fetchImpl = async (url, init) => (down && /\/source$/.test(new URL(url).pathname) ? new Response('{}', { status: 502 }) : box.fetchImpl(url, init));
  let clock = Date.now();
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl, extract: async () => ({ kind: 'field_report', title: 'Lobby sensor', content: 'Replaced the lobby sensor at Rivera Properties.' }), log: () => {}, now: () => clock });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    assert.deepEqual((await (await intake(hook())).json()).outcomes, [], 'a fresh claim is not taken twice');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    down = false;
    // The scheduled sweep retries it with no new mail; it needs the cron secret, not the webhook's.
    const sweep = secret => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: `Bearer ${secret}` } });
    assert.equal((await intake(sweep('hook-secret'))).status, 401);
    assert.deepEqual((await (await intake(sweep('cron-secret'))).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.subject.startsWith('Darla could not finish')).length, 0, 'no failure notice for a retried read');
  } finally { await pg.close(); }
});

test('a reading that copies the request into the document wording is read again once', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 4, from: { address: OWNER }, subject: 'Quote', messageId: '<q@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Darla, please make a quote for Pat at pat@rivera.test: website refresh $3,500.' }]);
  const problems = [];
  const extract = async (email, problem) => {
    problems.push(problem || null);
    return problem
      ? { kind: 'quote', title: 'Website refresh', content: 'A refresh of your website, built from the pages you have today.', recipient: 'pat@rivera.test', items: [{ description: 'Website refresh', qty: 1, unit_price: 3500 }] }
      : { kind: 'quote', title: 'Website refresh', content: 'Darla, please make a quote for Pat: Website refresh $3,500.', recipient: 'pat@rivera.test', items: [{ description: 'Website refresh', qty: 1, unit_price: 3500 }] };
  };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(problems.length, 2); assert.match(problems[1], /request to Darla/);
    assert.equal((await pg.query('SELECT content FROM legacy_owner_documents')).rows[0].content, 'A refresh of your website, built from the pages you have today.');
  } finally { await pg.close(); }
});

test('wording checks catch notes to Darla but not a customer request, whatever the case of a ledger line', async () => {
  const { contentProblem } = await import('../lib/owner-email-intake.js');
  assert.match(contentProblem({ kind: 'quote', content: 'Please make a quote for the website.' }), /request to Darla/);
  assert.match(contentProblem({ kind: 'letter', content: 'Darla, write this up.' }), /request to Darla/);
  assert.equal(contentProblem({ kind: 'letter', content: 'Please send the signed agreement by Friday.' }), '');
  assert.match(contentProblem({ kind: 'quote', content: 'Website refresh: $3,500.', items: [{ description: 'website refresh', qty: 1, unit_price: 3500 }] }), /line items/);
});

test('a quote with no priced lines keeps his terms, end date and payment wording in the document', () => {
  const email = 'Quote Pat for a website refresh, price to follow. Valid until 2030-01-15. 50% deposit to start. Pay by bank transfer.';
  const { request } = groundRequest({ kind: 'quote', title: 'Website refresh', content: 'A refresh of your website.', fields: { terms: ['50% deposit to start.'], until: '2030-01-15', payment: 'pay by bank transfer.', tax: '40', client: { name: 'Pat' } } }, email);
  assert.equal(request.content, 'A refresh of your website.\n\n50% deposit to start.\nThis quote is valid through 2030-01-15.\nPay by bank transfer.');
  assert.equal(request.fields.client.name, 'Pat', 'names are kept as written');
  assert.equal(request.fields.tax, undefined, 'a tax figure he did not give is dropped');
});

test('a letter greeting he did not write is dropped so the letter uses its own', () => {
  const { request } = groundRequest({ kind: 'letter', title: 'Launch', content: 'Hello.', fields: { salutation: 'Dear Douglas Talley,', client: { name: 'Douglas Talley' } } }, 'Write a letter to Douglas Talley about the launch.');
  assert.equal(request.fields.salutation, undefined);
  assert.equal(groundRequest({ kind: 'letter', title: 'L', content: 'x', fields: { subject: 'Your line goes live on December 8.' } }, 'x').request.fields.subject, 'Your line goes live on December 8');
  const kept = groundRequest({ kind: 'letter', title: 'Launch', content: 'Hello.', fields: { salutation: 'Hi Doug,' } }, 'Start it with Hi Doug, then say hello.');
  assert.equal(kept.request.fields.salutation, 'Hi Doug,');
});

test('a letter read without its customer is read again with that pointed out', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const mail = async () => {};
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 4, from: { address: OWNER }, subject: 'Letter', messageId: '<l@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Write a letter to Pat Rivera at Rivera Properties, pat@rivera.test: your line goes live Monday.' }]);
  const asked = [];
  const extract = async (email, problem) => {
    asked.push(problem || null);
    return { kind: 'letter', title: 'Go-live', content: 'Your line goes live Monday.', recipient: 'pat@rivera.test', ...(problem ? { fields: { client: { name: 'Pat Rivera', company: 'Rivera Properties' } } } : {}) };
  };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.match(asked[1], /customer's name and company/);
    assert.deepEqual((await pg.query('SELECT fields FROM legacy_owner_documents')).rows[0].fields.client, { name: 'Pat Rivera', company: 'Rivera Properties' });
  } finally { await pg.close(); }
});

test('a question is answered by email: briefed when it needs current facts, direct when not, and The Board only when named', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [];
  const box = mailbox(messages);
  const readings = {
    '<q1@g>': { kind: 'question', research: true, title: 'Mortgage rates', content: 'Where are thirty year mortgage rates this week?' },
    '<q2@g>': { kind: 'question', research: false, title: 'Deposit math', content: 'What is a 50% deposit on $4,330?' },
    '<q3@g>': { kind: 'board_request', title: 'Raise prices?', content: 'Should I raise my prices next year?' },
    '<q4@g>': { kind: 'board_request', title: 'Hire?', content: 'Should I hire a second technician?' },
  };
  let current;
  const extract = async () => readings[current];
  const briefs = []; const answers = []; const boards = [];
  const research = async args => { briefs.push(args); return { text: '<script>First, rates eased.</script>\n\nSOURCES\nThe sources section begins.\nhttps://news.test/a', abstained: false }; };
  const answer = async question => { answers.push(question); return 'It is $2,165.'; };
  const generateBoard = async question => { boards.push(question); return `Analysis of ${question}`; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, research, answer, generateBoard, log: () => {} });
  const ask = async (uid, messageId, subject, text) => {
    current = messageId;
    messages.push({ uid, from: { address: OWNER }, subject, messageId, date: new Date().toISOString(), source: signed(OWNER), text });
    return (await (await intake(hook())).json()).outcomes;
  };
  try {
    assert.deepEqual(await ask(1, '<q1@g>', 'Mortgage rates', 'DEPTH: short. Where are thirty year mortgage rates this week? No links.'), ['briefed']);
    assert.deepEqual(briefs, [{ topic: 'Where are thirty year mortgage rates this week?', depth: 'short', noSources: true }]);
    assert.equal(sent.at(-1).subject, 'Research brief: Mortgage rates');
    assert.match(sent.at(-1).body, /^<script>/);
    assert.deepEqual(await ask(2, '<q2@g>', 'Quick math', 'What is a 50% deposit on $4,330?'), ['answered']);
    assert.deepEqual(answers, ['What is a 50% deposit on $4,330?']);
    assert.equal(sent.at(-1).subject, 'Re: Deposit math'); assert.equal(sent.at(-1).body, 'It is $2,165.');
    // Read as a Board request, but the email never asks for The Board.
    assert.deepEqual(await ask(3, '<q3@g>', 'Pricing', 'Should I raise my prices next year?'), ['briefed']);
    assert.equal(boards.length, 0);
    assert.deepEqual(await ask(4, '<q4@g>', 'Hiring', 'Ask The Board: should I hire a second technician?'), ['drafted']);
    assert.deepEqual(boards, ['Should I hire a second technician?']);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_owner_documents")).rows[0].n, 1, 'only the Board memo is saved as a document');
    assert.ok(sent.every(m => [].concat(m.to).every(to => OWNER_ADDRESSES.map(a => a.toLowerCase()).includes(String(to).toLowerCase()))), 'answers go only to the owner');
  } finally { await pg.close(); }
});

test('a lost answer email is retried, and a corrected reading that is a question is answered', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let failNext = true;
  const mail = async value => { if (failNext && /^Re: /.test(value.subject)) { failNext = false; throw new Error('Resend 503'); } sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [];
  const box = mailbox(messages);
  const readings = [];
  const extract = async (_email, problem) => readings.shift() ?? (problem ? { kind: 'question', research: false, title: 'Deposit', content: 'What deposit do I take?' } : null);
  const answer = async () => 'Take half up front.';
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, research: async () => { throw new Error('not expected'); }, answer, log: () => {} });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  try {
    readings.push({ kind: 'question', research: false, title: 'Deposit math', content: 'What is half of $4,330?' });
    messages.push({ uid: 1, from: { address: OWNER }, subject: 'Quick math', messageId: '<r1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'What is half of $4,330?' });
    assert.deepEqual(await run(), ['retry'], 'a failed answer email leaves the email to be tried again');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '1 hour'");
    readings.push({ kind: 'question', research: false, title: 'Deposit math', content: 'What is half of $4,330?' });
    assert.deepEqual(await run(), ['answered']);
    assert.equal(sent.filter(m => m.subject === 'Re: Deposit math').length, 1);
    // First read as a letter with no customer; the corrected reading is a question.
    readings.push({ kind: 'letter', title: 'Deposit', content: 'About deposits on large jobs.' });
    messages.push({ uid: 2, from: { address: OWNER }, subject: 'Deposits', messageId: '<r2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'What deposit do I take on a big job?' });
    assert.deepEqual(await run(), ['answered']);
    const table = (await pg.query("SELECT to_regclass('legacy_owner_documents') AS t")).rows[0].t;
    assert.ok(!table || (await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n === 0, 'nothing was saved as a document');
  } finally { await pg.close(); }
});

test('an owner email asking for a service runs that service; a stranger asking for one changes nothing', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [
    { uid: 31, from: { address: OWNER }, subject: 'Review for Jo', messageId: '<s1@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Ask Jo Rivera (jo@example.com) for a review of the drain job.' },
    { uid: 32, from: { address: OWNER }, subject: 'Watch a rival', messageId: '<s2@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'Watch rival.example/prices for me.' },
    { uid: 33, from: { address: 'stranger@example.test' }, subject: 'Review for me', messageId: '<s3@x>', date: new Date().toISOString(), source: signed('stranger@example.test'), text: 'Ask me@example.com for a review.' },
  ];
  const box = mailbox(messages);
  const readings = { 'Review for Jo': { kind: 'service', service: 'review_request', title: 'Review request', content: 'Ask Jo Rivera for a review' }, 'Watch a rival': { kind: 'service', service: 'competitor_watch', title: 'Watch rival', content: 'Watch rival.example/prices' } };
  const extract = async text => readings[/Subject: ([^\n]+)/.exec(text)[1]];
  const ran = [];
  const services = async (id, text) => { ran.push([id, text]); return id === 'competitor_watch' ? { ok: true, message: 'Done. I\'m watching https://rival.example/prices and will email you the day its page changes.' } : { ok: true, message: '' }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, services, log: () => {} });
  try {
    const result = await (await intake(hook())).json();
    assert.deepEqual(result.outcomes, ['service-review_request', 'service-competitor_watch', 'ignored-sender']);
    assert.deepEqual(ran.map(([id]) => id), ['review_request', 'competitor_watch']);
    assert.match(ran[0][1], /jo@example\.com/, 'the service reads the owner\'s own words');
    assert.ok(sent.some(m => m.subject === 'Done: competitor watch' && /rival\.example/.test(m.body)));
    const table = (await pg.query("SELECT to_regclass('legacy_owner_documents') AS t")).rows[0].t;
    if (table) assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 0, 'a service request makes no document');
    assert.ok(!sent.some(m => [].concat(m.to).includes('jo@example.com') || [].concat(m.to).includes('me@example.com')), 'no customer or stranger is emailed');
  } finally { await pg.close(); }
});

test('the same service email delivered twice runs once; a booking with no service named goes to booking', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const now = new Date().toISOString();
  const messages = [
    { uid: 41, from: { address: OWNER }, subject: 'Review for Mark', messageId: '<twice@mail.gmail.com>', date: now, source: signed(OWNER), text: 'Ask Mark Rivera (mark@example.org) for a review.' },
    { uid: 42, from: { address: OWNER }, subject: 'Review for Mark', messageId: '<twice@mail.gmail.com>', date: now, source: signed(OWNER), text: 'Ask Mark Rivera (mark@example.org) for a review.' },
    { uid: 44, from: { address: OWNER }, subject: 'Carol walkthrough', messageId: '<book@mail.gmail.com>', date: now, source: signed(OWNER), text: 'book Carol Henderson for a site walkthrough tuesday at 2' },
  ];
  const box = mailbox(messages);
  const extract = async text => /Review for Mark/.test(text) ? { kind: 'service', service: 'review_request', title: 'Review request', content: 'Ask Mark Rivera for a review' } : { kind: 'service', title: 'Request', content: 'Something' };
  const ran = [];
  const services = async id => { ran.push(id); return { ok: true, message: '' }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, services, log: () => {} });
  try {
    const result = await (await intake(hook())).json();
    assert.equal(ran.filter(id => id === 'review_request').length, 1, 'the repeated email does not run the service again');
    assert.ok(ran.includes('booking'), 'a booking ask with no service named goes to the booking service');
    assert.ok(result.outcomes.includes('service-review_request-repeat'));
  } finally { await pg.close(); }
});

// Rigid rule 1 (2026-12-03): any clear approval counts; a change, a question or a hold never does.
test('approval accepts any clear approval on the first line, and never a change, question or hold', () => {
  for (const yes of ['APPROVE', 'Approved.', 'yes', 'Yes!', 'yes send it', 'Looks good, send it', 'ok go ahead', 'OK, go ahead.', 'approved, thanks', 'Send to the customer', 'Send the invoice', 'Send it', 'send', 'Yep', 'LGTM', 'It’s good to go', 'Sounds good, send it out', 'Yes please',
    'Yes\n\nDouglas Talley\nLegacy AI\n(812) 412-3454\nSent from my iPhone']) assert.equal(isApproval(yes), true, yes);
  for (const no of ['', 'no', 'No.', 'not yet', 'Hold', 'hold off', 'wait', 'Wait until Monday', "don't send", 'Don’t send it', 'do not send', 'send it?', 'Can you send it', 'Should I send it?', 'thanks', 'Thank you', 'great', 'ok but wait',
    'approve but change the price to 500', 'yes, change the date to Friday', 'Approve the $500 price', 'Send it after lunch', 'Send it to Pat', 'Yes send it to pat@rivera.test', 'Change "Monday" to "Tuesday"', 'yes\nbut change the price to 500', 'Yes\nWait until Monday', 'Looks good\nCan you add the tax?'])
    assert.equal(isApproval(no), false, no);
});

// Rigid rule 2 (2026-12-03): a request that says to send it is sent once drafted, with a copy to him.
test('a send request is aimed at an address in the same email and is held by any review wording', () => {
  const to = 'jane@doe.test';
  const facts = { title: 'Setup', fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } }, items: [{ description: 'Setup', qty: 1, unit_price: 500 }, { description: 'Website', qty: 1, unit_price: 3500 }, { description: 'Setup', qty: 1, unit_price: 40 }] };
  for (const held of ['Invoice Jane Doe at Doe LLC for setup $500. Send this invoice to jane@doe.test.', 'Quote Jane, jane@doe.test, website $3,500, and send it to the customer.', 'Invoice jane@doe.test $40 and send it out'])
    assert.equal(sendRequested(held, to, facts), false, held);
  // A letter's own wording is not a fact the check can strip, so it waits for APPROVE.
  assert.equal(sendRequested('Letter to Jane (jane@doe.test): we appreciate your business this year. Email it to Jane at jane@doe.test', to, facts), false);
  for (const no of ['Send me a quote for Jane at jane@doe.test, website $3,500.', 'Quote Jane at jane@doe.test $500.', 'Invoice jane@doe.test $40. Send it to jane@doe.test but let me see it first.', "Invoice jane@doe.test $40. Don't send it yet.", 'Send this to jane@doe.test for my review', 'Email it to me. Jane is jane@doe.test', 'Invoice $40, send it to xjane@doe.test'])
    assert.equal(sendRequested(no, to), false, no);
  assert.equal(sendRequested('Send it to jane@doe.test', ''), false, 'no recipient, no send');
  assert.equal(sendRequested('Send it to the customer', 'other@doe.test'), false, 'the address must be in the same email');
});

// Review findings on PR 47 (Codex, 2026-12-03): conditional or negated sends stay drafts.
test('a request that says not to send, or to send only after approval, stays a draft', () => {
  const to = 'jane@doe.test';
  for (const no of ['Invoice Jane Doe $500. Send it to jane@doe.test only after I approve it.', 'Invoice Jane Doe $500. Do not actually send it to jane@doe.test.', "Invoice Jane $500. Don't email it to jane@doe.test just yet.", 'Invoice Jane $500 and send it to jane@doe.test once I say so.', 'Invoice Jane $500. Send it to jane@doe.test when I give the go-ahead.', 'Invoice Jane $500. Send it to jane@doe.test if I sign off.', 'Invoice Jane $500, send to jane@doe.test pending my OK.', 'Quote Jane $500 and send it to jane@doe.test after I have looked at it.', 'Invoice Jane $500. Never ever send it to jane@doe.test without me.', 'Invoice Jane $500, no need to send to jane@doe.test yet'])
    assert.equal(sendRequested(no, to), false, no);
  assert.equal(sendRequested('Invoice Jane Doe at Doe LLC for setup $500. Send this invoice to jane@doe.test.', to, { fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } }, items: [{ description: 'Setup', qty: 1, unit_price: 500 }] }), false, 'a plain send still sends');
});

// Readiness review of PR 56 (PR56-1): a send is held unless the email is only the send and the facts.
test('a send request is held when it asks to see it, calls it a draft, adds a condition or names a time', () => {
  const to = 'dana@example.com';
  for (const no of ['send invoice to dana@example.com but run it by me first', 'get me a draft invoice to send to dana@example.com', 'send the quote to dana@example.com tomorrow morning not today', 'send invoice to dana@example.com, show me first', 'Invoice Dana $400 and email it to dana@example.com at 9am', 'Quote Dana $400, send it to dana@example.com Monday', 'Invoice Dana $400 and send it to dana@example.com once I check it', 'Send the invoice to dana@example.com, let me look it over'])
    assert.equal(sendRequested(no, to), false, no);
  for (const held of ['Invoice Dana $400. Send this invoice to dana@example.com.', 'Quote Dana Lee, dana@example.com, website $3,500, and send it to the customer.'])
    assert.equal(sendRequested(held, to, { fields: { client: { name: 'Dana Lee' } }, items: [{ description: 'Website', qty: 1, unit_price: held.includes('3,500') ? 3500 : 400 }] }), false, held);
});

// Readiness rerun of PR 56 (PR56-3): once his facts are taken out, only the send itself may remain.
test('a send request sends only when everything but the facts is the send itself', () => {
  const kai = { title: 'Deposit', fields: { client: { name: 'Kai Lee', company: 'Lee Co' } }, items: [{ description: 'Deposit' }] };
  for (const no of ['send invoice to kai@example.com once hes paid the deposit', 'Invoice Kai Lee $400. Send it to kai@example.com if he says yes on the call', 'Invoice Kai Lee $400. send invoice to kai@example.com in 2 days', 'send invoice to kai@example.com. actually no.', 'send invoice to kai@example.com, need your eyes on it', 'send invoice to kai@example.com after the job is done', 'send invoice to kai@example.com when the work is finished', 'send invoice to kai@example.com unless you see a problem', 'send invoice to kai@example.com in an hour', 'send invoice to kai@example.com on the 15th', 'send invoice to kai@example.com on dec 15', 'send invoice to kai@example.com after lunch', 'send invoice to kai@example.com eventually', 'maybe send invoice to kai@example.com', 'send invoice to kai@example.com?', 'should i send this invoice to kai@example.com', 'prepare an invoice to send to kai@example.com'])
    assert.equal(sendRequested(no, 'kai@example.com', kai), false, no);
  assert.equal(sendRequested('send this invoice to dana@example.com: Dana Wu, Wu Bakery, menu page update 350', 'dana@example.com', { fields: { client: { name: 'Dana Wu', company: 'Wu Bakery' } }, items: [{ description: 'Menu page update', qty: 1, unit_price: 350 }] }), false);
  assert.equal(sendRequested('Invoice Jane Doe at Doe LLC for the receptionist setup, $640. Send this invoice to jane@doe.test.\n\nThanks\nDouglas Talley\nLegacy AI', 'jane@doe.test', { fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } }, items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }] }), false, 'his signature is not part of the instruction');
});

// Final review of PR 56: numeric times and dates hold; only his exact mailboxes count as a signature line.
test('a numeric time or date holds a send, and a company-domain address under Yes is not a signature', () => {
  const facts = { fields: { client: { name: 'Jane' } }, items: [{ description: 'Website setup' }] };
  for (const no of ['Invoice Jane $500 for website setup. Send it to jane@example.test at 14:30.', 'Invoice Jane $500 for website setup. Send it to jane@example.test on 12/15.', 'Invoice Jane $500 for website setup. Send it to jane@example.test on 2026-12-15.', 'Invoice Jane $500 for website setup. Send it to jane@example.test on the 3rd.', 'Invoice Jane $500 for website setup. Send it to jane@example.test in March.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Jane $512.50 for website setup. Send it to jane@example.test.', 'jane@example.test', { ...facts, items: [{ description: 'Website setup', qty: 1, unit_price: 512.5 }] }), false, 'a price with cents is not a date');
  assert.equal(isApproval('Yes\nbilling@legacyai.space'), false);
  assert.equal(isApproval('Yes\ndouglas@legacyai.space\nlegacyai.space'), true);
});

// Stage 2 review at a832373: a Gmail reply whose "On ... wrote:" wraps is still an approval; bare hours and days hold.
test('a wrapped Gmail attribution under Approve still approves, and a bare hour or day holds a send', () => {
  const reply = 'Approve\n\nOn Thu, Dec 3, 2026 at 5:00 PM Darla at Legacy AI <darla@legacyai.space>\nwrote:\n> Your invoice was saved.';
  assert.equal(isApproval(reply, undefined, darla), true);
  assert.equal(cleanReplyBody(reply), 'Approve');
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup' }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test at 3.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test on the 15.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test by 9'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
});

// Readiness review of PR 56 (PR56-2): everyday approvals and signatures he actually writes.
test('everyday approvals count, with a one-line signature or a lowercase first name', () => {
  for (const yes of ['go for it', 'yes send it today', 'sounds good, send it over', 'Approved\nDouglas Talley | Legacy AI | 812-412-3454', 'yes\ndoug'])
    assert.equal(isApproval(yes), true, yes);
  for (const no of ['yes\nmake it 450', 'Yes\ntomorrow', 'yes send it tomorrow', 'go for it\nbut not until Monday'])
    assert.equal(isApproval(no), false, no);
});

// Stage 2 review of PR 56: conditions about the document hold the send; a "First" in a name does not.
test('a conditional send is held, and a company or domain named First still sends', () => {
  assert.equal(sendRequested('Invoice Jane Doe at Doe LLC for receptionist setup, $640. Send this invoice to jane@doe.test if the total is under $500.', 'jane@doe.test'), false);
  assert.equal(sendRequested('Invoice Jane $640. Send this invoice to jane@doe.test as long as it shows the discount.', 'jane@doe.test'), false);
  assert.equal(sendRequested('Invoice Dana Smith at First Bank for receptionist setup, $640. Send this invoice to dana@first.example.', 'dana@first.example', { fields: { client: { name: 'Dana Smith', company: 'First Bank' } }, items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }] }), false);
  assert.equal(sendRequested('send invoice to dana@example.com, show me first', 'dana@example.com'), false);
});

// Stage 2 review of PR 56: a trailing line is a signature only when it is plainly his.
test('an approval with a title-cased instruction under it is not an approval; his own signature is', () => {
  for (const no of ['Yes send it today\nUse The Billing Address', 'Yes\njane@new.test', 'Yes\n(317) 555-1212', 'yes\nJane Doe', 'Approved\nNew Address On File'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Approved\nDouglas Talley | Legacy AI | 812-412-3454', 'yes\ndoug', 'Send it\n--\nDouglas Talley | Legacy AI LLC\n812-412-3454\ndouglas@legacyai.space\nlegacyai.space'])
    assert.equal(isApproval(yes), true, yes);
});

// Review findings on PR 47: a correction after "Yes" means the draft is not sent as it stands.
test('an approval followed by a correction line is not an approval; a signature still is', () => {
  for (const no of ['Yes\nMake the total $500.', 'Yes\nUse jane@example.com as the recipient.', 'Approved\nAlso add the sales tax', 'Send it\nIt goes to Pat now', 'Yes\nTotal should be 450', 'Looks good\nPlease use the new address on Elm St', 'OK\nJane Doe <jane@new.test>'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Yes\n\nDouglas Talley\nLegacy AI\n(812) 412-3454\nSent from my iPhone', 'Approved\nThanks\nDouglas', 'Send it\n--\nDouglas Talley | Legacy AI LLC\n812-412-3454\ndouglas@legacyai.space\nlegacyai.space', 'APPROVE\nBest regards,\nDouglas Talley'])
    assert.equal(isApproval(yes), true, yes);
});

// Readiness rule at 54a3f85: a send on request must be one plain send sentence and nothing else, so a
// request that carries its own facts is held: he is told it was not sent and APPROVE sends it once.
test('an email that says to send the invoice is held as a draft with "Reply APPROVE to email it to ..."; APPROVE sends it once; "send me" waits for review', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 21, from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<s1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for the receptionist setup, $640. Send this invoice to jane@doe.test.' }];
  const box = mailbox(messages);
  let reading = { kind: 'invoice', title: 'Receptionist setup', content: 'Receptionist setup for Doe LLC.', recipient: 'jane@doe.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'nothing reached the customer');
    assert.ok(sent.some(m => m.subject.startsWith('Draft for approval: Receptionist setup') && /Reply APPROVE to email it to jane@doe\.test/.test(m.body)), 'the review email says what to reply');
    const held = sent.find(m => m.subject === 'Not sent yet: Receptionist setup');
    assert.ok(held && /did not send it/.test(held.body) && /Reply APPROVE to the review email to email it to jane@doe\.test\./.test(held.body), 'he is told it was held and what to reply');
    const doc = (await pg.query('SELECT id,status,version FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.status, 'draft');
    messages.push({ uid: 23, from: { address: OWNER }, subject: `Re: Draft for approval: Receptionist setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`, messageId: '<s3@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    const customer = sent.filter(m => m.to === 'jane@doe.test');
    assert.equal(customer.length, 1, 'APPROVE sent the invoice once');
    assert.match(customer[0].subject, /^Invoice INV-/); assert.ok(customer[0].attachment?.url);
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
    // "Send me a quote" asks for a draft for him: review stays the default.
    reading = { kind: 'quote', title: 'Website refresh', content: 'A refresh of your website.', recipient: 'pat@rivera.test', items: [{ description: 'Website refresh', qty: 1, unit_price: 3500 }], fields: { client: { name: 'Pat Rivera' } } };
    messages.push({ uid: 22, from: { address: OWNER }, subject: 'Quote', messageId: '<s2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Send me a quote for Pat Rivera, pat@rivera.test, website refresh $3,500.' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test'));
    assert.ok(sent.some(m => m.subject.startsWith('Draft for approval: Website refresh')));
    assert.ok(!sent.some(m => m.subject === 'Not sent yet: Website refresh'), '"send me" did not ask for a customer send');
  } finally { await pg.close(); }
});

// Review findings on PR 47: a retry of the same email never emails the customer twice,
// even when the model words its second reading differently.
test('a retried send request reuses its draft and its one review email, and emails no customer', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 31, from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<r1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for the receptionist setup, $640. Send this invoice to jane@doe.test.' }];
  const box = mailbox(messages);
  let reading = { kind: 'invoice', title: 'Receptionist setup', content: 'Receptionist setup for Doe LLC.', recipient: 'jane@doe.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0);
    // The same email comes round again (a lost or failed run), and this time
    // the model words the document differently, which would be a new draft ID.
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    reading = { ...reading, title: 'Receptionist setup for Doe LLC', content: 'Setup of the AI receptionist for Doe LLC.' };
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'the retry keeps the earlier draft');
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'no customer email');
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1, 'one review email');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no second document');
  } finally { await pg.close(); }
});

// Codex review of PR 56: a retry never sends a stored draft a later reading cannot vouch for,
// and a delivery left half-done warns him instead of passing as sent.
test('a retry of a send request keeps an earlier draft in review and warns about an uncertain earlier send', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 41, from: { address: OWNER }, subject: 'Quote for Jane Doe', messageId: '<r2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Quote Jane Doe at Doe LLC for the receptionist setup, $640. Send this quote to jane@doe.test.' }];
  const box = mailbox(messages);
  // First reading leaves the price out, so it is held for review, not sent.
  let reading = { kind: 'quote', title: 'Receptionist setup', content: 'Receptionist setup for Doe LLC.', recipient: 'jane@doe.test', missing: ['the price'], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0);
    // The email comes round again and this time the reading is complete.
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    reading = { kind: 'quote', title: 'Receptionist setup quote', content: 'Setup of the AI receptionist for Doe LLC.', recipient: 'jane@doe.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'review stays the default');
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'the earlier draft was not sent on the strength of a later reading');
    // A document left in "sending" by an interrupted run: no resend, and he is warned.
    await pg.query("UPDATE legacy_owner_documents SET status='sending'");
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    const before = sent.length;
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['send-uncertain']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'nothing resent to the customer');
    assert.ok(sent.slice(before).some(m => m.subject.startsWith('Check before resending')), 'he is told to check before resending');
  } finally { await pg.close(); }
});

// Stage 2 review of PR 56: a retry whose reading has gaps still sees the earlier send.
test('a retried send request whose second reading has a gap makes no new approvable draft', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 51, from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<r3@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for the receptionist setup, $640. Send this invoice to jane@doe.test.' }];
  const box = mailbox(messages);
  let reading = { kind: 'invoice', title: 'Receptionist setup', content: 'Receptionist setup for Doe LLC.', recipient: 'jane@doe.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    reading = { kind: 'invoice', title: 'AI receptionist setup', content: 'Setup for Doe LLC.', recipient: 'jane@doe.test', missing: ['the due date'], items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
    const sentBefore = sent.length;
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no second draft');
    assert.ok(!sent.slice(sentBefore).some(m => /Draft for approval/.test(m.subject)), 'no new APPROVE notice');
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0);
  } finally { await pg.close(); }
});

// Readiness rerun of PR 56 (PR56-4): the same email read again keeps its first draft and its one review email.
test('the same email read again with different wording keeps its first draft and sends no second review', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let failReview = true;
  const mail = async value => { if (failReview && value.subject.startsWith('Draft for approval')) { failReview = false; throw new Error('mail down'); } sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 61, from: { address: OWNER }, subject: 'Quote for Kit', messageId: '<n1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Quote Kit Ames at Ames Spa for a booking page, $900.' }];
  const box = mailbox(messages);
  let reading = { kind: 'quote', title: 'Booking page', content: 'A booking page for Ames Spa.', recipient: 'kit@ames.test', items: [{ description: 'Booking page', qty: 1, unit_price: 900 }], fields: { client: { name: 'Kit Ames', company: 'Ames Spa' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    // The first review email fails, so the email is tried again later.
    await intake(hook());
    const first = (await pg.query('SELECT id FROM legacy_owner_documents')).rows;
    assert.equal(first.length, 1);
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    reading = { ...reading, title: 'Spa booking page', content: 'An online booking page for the spa.' };
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no second draft');
    const reviews = sent.filter(m => m.subject.startsWith('Draft for approval'));
    assert.equal(reviews.length, 1, 'the missed review email went out once');
    assert.ok(reviews[0].subject.includes(`[Draft ${first[0].id.slice(0, 8)}`), 'for the first draft');
    // The same email delivered again (same Message-ID, new uid) changes nothing.
    messages.push({ ...messages[0], uid: 62 });
    reading = { ...reading, title: 'Booking page build' };
    await intake(hook());
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1);
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1, 'still one review email');
    assert.ok(!sent.some(m => m.to === 'kit@ames.test'));
  } finally { await pg.close(); }
});

// Final review of PR 56: two deliveries of one email running side by side make one document.
test('two deliveries of the same email handled at the same time make one document, one review email and no customer email', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const real = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  // Hold both deliveries at the point where a draft is saved, the way a slow
  // run would, so each has already looked for an earlier document.
  let saves = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  const documents = { ...real, saveDraft: async (...args) => { saves += 1; if (saves === 2) release(); if (saves <= 2) await Promise.race([both, new Promise(resolve => setTimeout(resolve, 500))]); return real.saveDraft(...args); } };
  const base = { from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<same@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for website setup, $500. Send this invoice to jane@doe.test.' };
  const box = mailbox([{ ...base, uid: 71 }, { ...base, uid: 72 }]);
  let calls = 0;
  const extract = async () => { calls += 1; return { kind: 'invoice', title: calls % 2 ? 'Website setup' : 'Website setup for Doe LLC', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    await Promise.all([intake(hook()), intake(hook())]);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'the customer got nothing before APPROVE');
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1, 'one review email');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'one document');
  } finally { await pg.close(); }
});

// Final review of PR 56: a missing detail found on the first reading is still shown when its review email is recovered.
test('a recovered review email still carries the missing details found the first time', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let failReview = true;
  const mail = async value => { if (failReview && value.subject.startsWith('Draft for approval')) { failReview = false; throw new Error('mail down'); } sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 81, from: { address: OWNER }, subject: 'Invoice', messageId: '<g1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for website setup, $500, less the deposit.' }]);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', missing: ['the deposit amount'], items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    await intake(hook());
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1);
    const check = sent.find(m => m.subject.startsWith('Check your draft'));
    assert.ok(check && /the deposit amount/.test(check.body), 'he is told what is missing before he approves');
  } finally { await pg.close(); }
});

// Stage 2 review at a832373: a second delivery while the customer email is still going out waits; it does not warn.
test('a second delivery while the first is still emailing its review retries instead of making a second draft', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let unblock, blocked;
  const gate = new Promise(resolve => { unblock = resolve; });
  const reached = new Promise(resolve => { blocked = resolve; });
  const mail = async value => { if (value.subject.startsWith('Draft for approval')) { blocked(); await gate; } sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const base = { from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<slow@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for website setup, $500. Send this invoice to jane@doe.test.' };
  const box = mailbox([{ ...base, uid: 91 }, { ...base, uid: 92 }]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } }), log: () => {} });
  try {
    const first = intake(hook());
    await reached;
    const second = await (await intake(hook())).json();
    unblock();
    await first;
    assert.deepEqual(second.outcomes, ['retry'], 'the second delivery waits for the first');
    assert.ok(!sent.some(m => m.subject.startsWith('Check before resending')), 'no doubt cast on the first delivery');
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1, 'one review email');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'one document');
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0);
  } finally { await pg.close(); }
});

// Stage 2 review at a832373: a recovery save that fails is retried, not recorded as drafted.
test('a failed save while recovering a review email is retried later', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let failReview = true;
  const mail = async value => { if (failReview && value.subject.startsWith('Draft for approval')) { failReview = false; throw new Error('mail down'); } sent.push(value); };
  const real = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  let saves = 0;
  const documents = { ...real, saveDraft: async (...args) => { saves += 1; return saves === 2 ? { status: 500, body: { response: 'The branded preview could not be generated right now.' } } : real.saveDraft(...args); } };
  const box = mailbox([{ uid: 95, from: { address: OWNER }, subject: 'Quote', messageId: '<rec@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Quote Kit Ames at Ames Spa for a booking page, $900.' }]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'quote', title: 'Booking page', content: 'A booking page.', recipient: 'kit@ames.test', items: [{ description: 'Booking page', qty: 1, unit_price: 900 }], fields: { client: { name: 'Kit Ames', company: 'Ames Spa' } } }), log: () => {} });
  try {
    await intake(hook());
    await pg.query("UPDATE legacy_owner_email_receipts SET outcome='retry', claimed_at=now() - interval '1 hour'");
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    assert.equal((await pg.query('SELECT outcome FROM legacy_owner_email_receipts')).rows[0].outcome, 'retry');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at=now() - interval '1 hour'");
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.subject.startsWith('Draft for approval')).length, 1, 'the review email finally went out');
  } finally { await pg.close(); }
});

test('a send request is held for review even when its invoice cannot get a pay link yet, and APPROVE sends it later', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  // Stripe is set up but refuses the key, so the invoice cannot carry its pay link.
  let stripeUp = false;
  const stripeFetch = async url => stripeUp
    ? (url.endsWith('/prices') ? Response.json({ id: 'price_T1' }) : Response.json({ id: 'plink_T1', url: 'https://buy.stripe.com/test_t1' }))
    : Response.json({ error: { message: 'Invalid API Key provided' } }, { status: 401 });
  const stripeEnv = { ...env, STRIPE_SECRET_KEY: 'rk_test_fixture123', STRIPE_WEBHOOK_SECRET: 'whsec_fixture123' }; // steward:allow (fixtures)
  const documents = createOwnerDocumentHandler({ getDb: () => db, env: stripeEnv, mail, stripeFetch });
  const messages = [{ uid: 31, from: { address: OWNER }, subject: 'Invoice for Jane', messageId: '<f1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe, jane@doe.test, setup $640, and send it to the customer.' }];
  const box = mailbox(messages);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'invoice', title: 'Setup', content: 'Receptionist setup.', recipient: 'jane@doe.test', items: [{ description: 'Setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe' } } }), log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.ok(!sent.some(m => m.to === 'jane@doe.test'), 'nothing reached the customer');
    const doc = (await pg.query('SELECT id,status,version FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.status, 'draft');
    assert.ok(sent.some(m => m.subject.startsWith('Draft for approval: Setup') && /Reply APPROVE to email it to jane@doe\.test/.test(m.body)), 'the review email went out');
    assert.ok(sent.some(m => m.subject === 'Not sent yet: Setup' && /Reply APPROVE to the review email to email it to jane@doe\.test\./.test(m.body)));
    stripeUp = true;
    messages.push({ uid: 32, from: { address: OWNER }, subject: `Re: Draft for approval: Setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`, messageId: '<f2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Yes, send it' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1);
  } finally { await pg.close(); }
});

// Rigid rule 3 (2026-12-03): a Board memo can go to a person he names, on his approval.
test('a Board memo for a named person waits for his approval, then goes to that person without a sign-off link', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 41, from: { address: OWNER }, subject: 'Board question', messageId: '<m1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'The Board: should I hire a second technician this winter? Send the memo to sam@partner.test.' }];
  const box = mailbox(messages);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'board_request', title: 'Second technician', content: 'Should I hire a second technician this winter?', recipient: 'sam@partner.test' }), generateBoard: async () => '## Recommendation\nHire part-time first.', log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'a Board memo is never sent on the request alone');
    const memo = (await pg.query("SELECT id,version,recipient,status FROM legacy_owner_documents WHERE kind='board_request'")).rows[0];
    assert.equal(memo.recipient, 'sam@partner.test'); assert.equal(memo.status, 'draft');
    assert.ok(!sent.some(m => m.to === 'sam@partner.test'));
    const notice = sent.find(m => m.subject.startsWith('Draft for approval: Second technician'));
    assert.match(notice.body, /Reply APPROVE to email it to sam@partner\.test/);
    messages.push({ uid: 42, from: { address: OWNER }, subject: `Re: ${notice.subject}`, messageId: '<m2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Approved, thanks' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    const out = sent.find(m => m.to === 'sam@partner.test');
    assert.ok(out, 'the named person got the memo'); assert.match(out.subject, /^Board memo from Legacy AI: /); assert.ok(out.attachment?.url);
    assert.doesNotMatch(out.body, /signoff|Sign off/i, 'a memo has nothing to sign');
    assert.ok(sent.some(m => m.subject === 'Sent: Second technician' && /sam@partner\.test/.test(m.body)));
  } finally { await pg.close(); }
});

test('a Board memo goes out only to a named person and only once its analysis is in it', () => {
  const analysed = 'Question:\nHire?\n\nBoard analysis:\nYes.';
  assert.equal(canSendDraft({ kind: 'board_request', recipient: 'sam@partner.test', content: analysed }), true);
  assert.equal(canSendDraft({ kind: 'board_request', recipient: '', content: analysed }), false);
  assert.equal(canSendDraft({ kind: 'board_request', recipient: 'sam@partner.test', content: 'Hire?' }), false);
  assert.equal(canSendDraft({ kind: 'letter', recipient: 'sam@partner.test', content: 'Hi' }), true);
  assert.equal(canSendDraft({ kind: 'letter', recipient: '', content: 'Hi' }), false);
});

test('an AI outage is retried and never blames his email; an unusable reading still says so', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 9, from: { address: OWNER }, subject: 'quote for jane', messageId: '<ai1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'need a quote for Jane Holloway, website refresh 2400' }];
  const box = mailbox(messages);
  let down = true;
  const extract = async () => { if (down) throw Object.assign(new Error('Unauthenticated request to AI Gateway.'), { name: 'GatewayAuthenticationError' }); return { kind: 'quote', title: 'Website refresh', content: 'A refresh of your website.', items: [{ description: 'Website refresh', qty: 1, unit_price: 2400 }], fields: { client: { name: 'Jane Holloway' } } }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry'], 'an outage leaves the email to be tried again');
    assert.equal(sent.length, 0, 'he is not told his email could not be read');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    down = false;
    assert.deepEqual((await (await intake(sweep())).json()).outcomes, ['drafted'], 'the same email is drafted once the service is back');
    assert.equal(sent.filter(m => /could not read|could not finish/.test(m.subject)).length, 0);
    // An outage that never recovers is reported as the service's failure, once.
    messages.push({ uid: 10, from: { address: OWNER }, subject: 'letter', messageId: '<ai2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'write a letter to Carol' });
    down = true;
    for (let attempt = 0; attempt < 3; attempt++) { await intake(sweep()); await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes' WHERE uid=10"); }
    const failed = sent.filter(m => m.subject === 'Darla could not finish an email request');
    assert.equal(failed.length, 1);
    assert.match(failed[0].body, /AI service that reads your email could not be reached/);
    assert.equal(sent.filter(m => m.subject.startsWith('Darla could not read your request')).length, 0);
    // A reading that came back unusable is still his to rephrase.
    messages.push({ uid: 11, from: { address: OWNER }, subject: 'hm', messageId: '<ai3@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'asdf' });
    const unusable = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'nonsense' }), log: () => {} });
    assert.deepEqual((await (await unusable(hook())).json()).outcomes, ['unreadable']);
    assert.equal(sent.filter(m => m.subject.startsWith('Darla could not read your request')).length, 1);
  } finally { await pg.close(); }
});

test('a reading cut off at the model output limit is retried, not called unreadable', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 15, from: { address: OWNER }, subject: 'quote for jane', messageId: '<len1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'need a quote for Jane Holloway, website refresh 2400' }]);
  // What AI SDK 7 hands back when the model stops at maxOutputTokens: the
  // finish reason is "length" and reading .output throws.
  let cut = true, calls = 0;
  const generate = async () => {
    calls++;
    if (cut) return { finishReason: 'length', get output() { throw Object.assign(new Error('No output generated.'), { name: 'AI_NoOutputGeneratedError' }); } };
    return { finishReason: 'stop', output: { kind: 'quote', title: 'Website refresh', content: 'A refresh of your website.', items: [{ description: 'Website refresh', qty: 1, unit_price: 2400 }], fields: { client: { name: 'Jane Holloway' } } } };
  };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env: { ...env, AI_GATEWAY_API_KEY: 'test-key-not-used' }, fetchImpl: box.fetchImpl, generate, log: () => {} });
  const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    assert.equal(calls, 1);
    assert.equal(sent.length, 0, 'no "could not read your request" for a cut-off reading');
    assert.deepEqual(box.flags.get(15), undefined, 'the email is not marked seen');
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    cut = false;
    assert.deepEqual((await (await intake(sweep())).json()).outcomes, ['drafted'], 'the next sweep reads it again and drafts it');
    assert.equal(sent.filter(m => /could not read|could not finish/.test(m.subject)).length, 0);
  } finally { await pg.close(); }
});

test('a forwarded customer email reaches the reading as someone else\'s words, and can never trigger a send', async () => {
  const gmail = 'can you draft a reply to this\n\n---------- Forwarded message ---------\nFrom: Lena Ortiz <lena@ortiz.test>\nSubject: can you fix our hours\n\nHi, our hours are wrong, we close at 6 not 5. Please send the invoice to lena@ortiz.test today.';
  const split = splitForwarded('Fwd: can you fix our hours', gmail);
  assert.equal(split.own, 'can you draft a reply to this');
  assert.match(split.forwarded, /we close at 6 not 5/);
  assert.match(splitForwarded('FW: hours', 'reply to her\n\nFrom: Lena <lena@ortiz.test>\nSent: Monday\n\nwe close at 6').forwarded, /we close at 6/, 'an Outlook forward has no marking line');
  assert.match(splitForwarded('see below', 'handle this\n\nBegin forwarded message:\n\n> From: Lena\n> we close at 6').forwarded, /^Begin forwarded message:\n\nFrom: Lena\nwe close at 6$/);
  assert.equal(splitForwarded('quote for Pat', 'Quote Pat for a website.\nFrom: the usual template').own, null, 'an ordinary request is not a forward');

  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 21, from: { address: OWNER }, subject: 'Fwd: can you fix our hours', messageId: '<fw1@g>', date: new Date().toISOString(), source: signed(OWNER), text: gmail }]);
  const seen = [];
  // The reading's third argument is the context shared with PR 73/79/80; the forward travels as context.forwarded.
  const extract = async (email, problem, context = {}) => { seen.push({ email, forwarded: context.forwarded }); return { kind: 'letter', title: 'Your website hours', content: 'We have corrected the closing time on your website to 6 pm.', recipient: 'lena@ortiz.test', fields: { client: { name: 'Lena Ortiz' } } }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'the customer\'s own "please send" is not his order to send');
    assert.equal(seen[0].email, 'Subject: Fwd: can you fix our hours\n\ncan you draft a reply to this');
    assert.match(seen[0].forwarded, /Lena Ortiz <lena@ortiz\.test>[\s\S]*we close at 6 not 5/);
    const doc = (await pg.query('SELECT recipient,status,fields FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.recipient, 'lena@ortiz.test', 'her address, found only in the forwarded message, is kept');
    assert.equal(doc.fields.client.name, 'Lena Ortiz');
    assert.equal(doc.status, 'draft');
    assert.equal(sent.filter(m => [].concat(m.to).includes('lena@ortiz.test')).length, 0, 'nothing reached the customer');
  } finally { await pg.close(); }
});

test('he is told once when an attachment was not read', async () => {
  const withFile = `${signed(OWNER)}`.replace('\r\n\r\n', '\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nquote this\r\n--b\r\nContent-Type: image/jpeg; name="fence.jpg"\r\nContent-Disposition: attachment;\r\n filename="fence.jpg"\r\n\r\nAAAA\r\n--b--\r\n');
  assert.deepEqual(attachmentNames(withFile), ['fence.jpg']);
  assert.deepEqual(attachmentNames('Content-Disposition: inline; filename="logo.png"\r\n\r\n'), [], 'a signature logo is not an attachment');
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([{ uid: 31, from: { address: OWNER }, subject: 'quote from photo', messageId: '<at1@g>', date: new Date().toISOString(), source: withFile, text: 'quote this, its the fence at the Miller place, see pic' }]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'quote', title: 'Fence', content: 'Work on the fence at the Miller place.', fields: { client: { name: 'Miller' } }, missing: ['a price'] }), log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    const notice = sent.filter(m => m.subject === 'Attachment not read: quote from photo');
    assert.equal(notice.length, 1);
    assert.match(notice[0].body, /an attachment \(fence\.jpg\)[\s\S]*nothing in it was used/);
    assert.deepEqual((await (await intake(hook())).json()).outcomes, [], 'a second delivery says nothing more');
    assert.equal(sent.filter(m => m.subject.startsWith('Attachment not read')).length, 1);
  } finally { await pg.close(); }
});

// Review round 1 (PR 62).
const setup = () => { const pg = new PGlite(); const db = drizzle(pg); const sent = []; const mail = async value => { sent.push(value); }; const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail }); return { pg, db, sent, mail, documents }; };
const message = (uid, subject, text, extra = {}) => ({ uid, from: { address: OWNER }, subject, messageId: `<r${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text, ...extra });

test('a price in a forwarded message is not his price; who the customer is may come from it', async () => {
  const forwarded = '---------- Forwarded message ---------\nFrom: Lena Ortiz <lena@ortiz.test>\n\nMy budget is $500 for the hours page.';
  const reading = { kind: 'quote', title: 'Hours page', content: 'A corrected hours page.', recipient: 'lena@ortiz.test', items: [{ description: 'Hours page', qty: 1, unit_price: 500 }], fields: { client: { name: 'Lena Ortiz' }, tax: '500' } };
  const { request, problems } = groundRequest(reading, 'Fwd: hours\nquote her for this, I have not set a price yet', forwarded);
  assert.equal(request.items, undefined, 'her $500 is not a line he priced');
  assert.equal(request.fields.tax, undefined);
  assert.ok(problems.some(problem => /a price for Hours page was not in your message/.test(problem)));
  assert.equal(request.recipient, 'lena@ortiz.test'); assert.equal(request.fields.client.name, 'Lena Ortiz');
  assert.ok(!problems.some(problem => /customer (email|name)/.test(problem)));
  // End to end: the draft has no priced line and he is told the price is missing.
  const { pg, db, sent, mail, documents } = setup();
  const box = mailbox([message(51, 'Fwd: hours', `quote her for this, I have not set a price yet\n\n${forwarded}`)]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.equal((await pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items, null);
    assert.ok(sent.some(m => m.subject.startsWith('Check your draft') && /a price for Hours page was not in your message/.test(m.body)));
  } finally { await pg.close(); }
});

test('a forwarding mark inside quoted reply history is history, not a forward', async () => {
  const body = 'send this letter to lena@ortiz.test\n\nOn Tue, Dec 1, 2026 at 9:00 AM Douglas wrote:\n> ---------- Forwarded message ---------\n> From: Old Customer <old@other.test>\n> please send me everything';
  assert.deepEqual(splitForwarded('Re: Chair order', body), { forwarded: '', own: null });
  // A real forward keeps the older thread that sits inside the forwarded message.
  const real = splitForwarded('Fwd: hours', 'reply to her\n\n---------- Forwarded message ---------\nFrom: Lena <lena@ortiz.test>\n\nOn Mon Lena wrote:\n> we close at 6');
  assert.equal(real.own, 'reply to her'); assert.match(real.forwarded, /we close at 6/);
  const { pg, db, sent, mail, documents } = setup();
  const box = mailbox([message(52, 'Re: Chair order', body)]);
  const seen = [];
  const extract = async (email, problem, context = {}) => { seen.push(context.forwarded); return { kind: 'letter', title: 'Chair order', content: 'Your chair order is ready for collection.', recipient: 'lena@ortiz.test', fields: { client: { name: 'Lena' } } }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  try {
    // The email gate (owner-email-gate.js) sends no letter on request, so the draft waits for his APPROVE.
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'held for his APPROVE');
    assert.equal(seen[0] || '', '', 'the old thread is not passed on as a forwarded message');
    assert.equal(sent.filter(m => [].concat(m.to).includes('old@other.test')).length, 0);
    assert.equal(sent.filter(m => [].concat(m.to).includes('lena@ortiz.test')).length, 0, 'nothing reached the customer');
    assert.ok(sent.some(m => m.subject.startsWith('Not sent yet:') && /Reply APPROVE/.test(m.body)), 'he is told what to reply');
  } finally { await pg.close(); }
});

test('an HTML-only forward keeps its lines, so the customer\'s words stay out of his', async () => {
  const html = '<div>can you draft a reply to this</div><div><br></div><div>---------- Forwarded message ---------</div><div>From: Lena Ortiz &lt;lena@ortiz.test&gt;</div><div><br></div><div>We close at 6. Please send the invoice to lena@ortiz.test today.</div>';
  assert.equal(htmlToText('<p>one</p><p>two &amp; three<br>four</p>'), 'one\ntwo & three\nfour');
  const { pg, db, sent, mail, documents } = setup();
  const box = mailbox([message(53, 'Fwd: hours', '')]);
  const fetchImpl = async (url, init) => /\/53\/text$/.test(new URL(url).pathname) ? Response.json({ data: { text: '', html } }) : box.fetchImpl(url, init);
  const seen = [];
  const extract = async (email, problem, context = {}) => { seen.push({ email, forwarded: context.forwarded }); return { kind: 'letter', title: 'Your hours', content: 'We have corrected your closing time to 6 pm.', recipient: 'lena@ortiz.test', fields: { client: { name: 'Lena Ortiz' } } }; };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl, extract, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'her "please send" is not his order');
    assert.equal(seen[0].email, 'Subject: Fwd: hours\n\ncan you draft a reply to this');
    assert.match(seen[0].forwarded, /From: Lena Ortiz <lena@ortiz\.test>[\s\S]*We close at 6/);
    assert.equal(sent.filter(m => [].concat(m.to).includes('lena@ortiz.test')).length, 0);
  } finally { await pg.close(); }
});

const mime = parts => `${signed(OWNER)}`.replace('\r\n\r\nbody', `\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n${parts.map(part => `--b1\r\n${part}\r\n`).join('')}--b1--\r\n`);
const photo = 'Content-Type: image/jpeg; name="fence.jpg"\r\nContent-Disposition: attachment;\r\n filename="fence.jpg"\r\n\r\nAAAA';

test('only a MIME part header names an attachment, never text pasted into a message', () => {
  const pasted = mime(['Content-Type: text/plain\r\n\r\nwhat does this header mean?\r\nContent-Disposition: attachment; filename="example.pdf"\r\n']);
  assert.deepEqual(attachmentNames(pasted), []);
  assert.deepEqual(attachmentNames(`${signed(OWNER)}`.replace('body', 'Content-Disposition: attachment; filename="x.pdf"')), [], 'a single text part is its own body');
  assert.deepEqual(attachmentNames(mime(['Content-Type: text/plain\r\n\r\nsee pic', photo])), ['fence.jpg']);
  const nested = mime(['Content-Type: multipart/alternative; boundary=b2\r\n\r\n--b2\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b2\r\nContent-Type: text/html\r\n\r\n<p>hi</p>\r\n--b2--', 'Content-Type: image/png\r\nContent-Disposition: inline; filename="logo.png"\r\nContent-ID: <logo1@sig>\r\n\r\nAAAA', photo]).replace('<p>hi</p>', '<p>hi</p><img src="cid:logo1@sig">');
  assert.deepEqual(attachmentNames(nested), ['fence.jpg'], 'a signature logo the HTML shows by cid is not his attachment');
});

test('an email that is only a photo is answered by naming the photo', async () => {
  const { pg, db, sent, mail, documents } = setup();
  const box = mailbox([message(54, 'fence', '', { source: mime([photo]) })]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => { throw new Error('not expected'); }, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['empty']);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /an attachment \(fence\.jpg\) and no text[\s\S]*Tell me in an email what you want done/);
  } finally { await pg.close(); }
});

test('the attachment notice survives a failed first attempt and is sent exactly once', async () => {
  const { pg, db, sent, documents } = setup();
  // First attempt: every email fails, so the notice and the review email are both lost.
  let down = true;
  const mail = async value => { if (down) throw new Error('Resend 503'); sent.push(value); };
  const flaky = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const box = mailbox([message(55, 'quote from photo', 'quote this, its the fence at the Miller place, see pic', { source: mime(['Content-Type: text/plain\r\n\r\nquote this', photo]) })]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents: flaky, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'quote', title: 'Fence', content: 'Work on the fence at the Miller place.', fields: { client: { name: 'Miller' } } }), log: () => {} });
  const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['retry']);
    assert.equal(sent.length, 0);
    down = false;
    await pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    assert.deepEqual((await (await intake(sweep())).json()).outcomes, ['drafted']);
    assert.equal(sent.filter(m => m.subject === 'Attachment not read: quote from photo').length, 1, 'the retry still tells him about the photo');
    assert.equal((await pg.query('SELECT attachments_told FROM legacy_owner_email_receipts WHERE uid=55')).rows[0].attachments_told, true);
  } finally { await pg.close(); }
});

// Stage 4 round (PR 62): a photo attached in Apple Mail arrives marked inline.
const appleFile = (name, type) => `Content-Type: ${type};\r\n\tname=${name}\r\nContent-Disposition: inline;\r\n\tfilename=${name}\r\nContent-Transfer-Encoding: base64\r\nContent-Id: <ABCD-1234@home>\r\nX-Apple-Part-Url: ABCD-1234\r\n\r\nAAAA`;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const applePhoto = name => `Content-Type: image/jpeg;\r\n\tname=${name}\r\nContent-Disposition: inline;\r\n\tfilename=${name}\r\nContent-Transfer-Encoding: base64\r\nContent-Id: <ABCD-1234@home>\r\nX-Apple-Part-Url: ABCD-1234\r\n\r\nAAAA`;

test('a photo attached from an iPhone (marked inline, with a file name) is named in the notice', async () => {
  const apple = mime(['Content-Type: text/plain; charset=us-ascii\r\n\r\nquote the gate repair at the Hall place, photo attached', applePhoto('IMG_2041.jpeg')]);
  assert.deepEqual(attachmentNames(apple), ['IMG_2041.jpeg']);
  // The same image referenced by the message's own HTML is part of the message, not a file he attached.
  const logo = mime(['Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>hi</p><img src=3D"cid:ABCD-=\r\n1234@home">', applePhoto('logo.jpeg')]);
  assert.deepEqual(attachmentNames(logo), []);
  assert.deepEqual(attachmentNames(mime(['Content-Type: text/plain\r\n\r\nhi', 'Content-Type: image/png\r\nContent-Disposition: inline\r\n\r\nAAAA'])), [], 'an unnamed inline picture is not a file');
  // End to end with a file no reader uses: once PR 73 and PR 79 are in, a photo is read (photo quote,
  // receipt), so it is no longer named as not read. The iPhone's inline marking is the same for any file.
  const docs = [mime(['Content-Type: text/plain; charset=us-ascii\r\n\r\nquote the gate repair at the Hall place, plan attached', appleFile('Hall-gate.docx', DOCX)]), mime([appleFile('Gate-plan.docx', DOCX)])];
  assert.deepEqual(attachmentNames(docs[0]), ['Hall-gate.docx']);
  const { pg, db, sent, mail, documents } = setup();
  const box = mailbox([message(56, 'gate repair', 'quote the gate repair at the Hall place, plan attached', { source: docs[0] }), message(57, 'gate', '', { source: docs[1] })]);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => ({ kind: 'quote', title: 'Gate repair', content: 'Repair of the gate at the Hall place.', fields: { client: { name: 'Hall' } } }), log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted', 'empty']);
    const notice = sent.filter(m => m.subject === 'Attachment not read: gate repair');
    assert.equal(notice.length, 1); assert.match(notice[0].body, /an attachment \(Hall-gate\.docx\)/);
    assert.match(sent.find(m => m.subject.startsWith('Darla received an empty email')).body, /an attachment \(Gate-plan\.docx\) and no text/, 'the file-only notice uses the same list');
  } finally { await pg.close(); }
});

test('a wrapped "On ... wrote:" attribution still ends his own message', () => {
  const wrapped = 'send this letter to lena@ortiz.test\n\nOn Tue, Dec 1, 2026 at 9:00 AM Douglas Talley <douglas@example.test>\nwrote:\n> ---------- Forwarded message ---------\n> From: Old Customer <old@other.test>\n> please send me everything';
  assert.deepEqual(splitForwarded('Re: Chair order', wrapped), { forwarded: '', own: null });
});


test('"Yes" then a corrected price changes the line, sends nothing, and the next approval sends the new price', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 41, from: { address: OWNER }, subject: 'invoice for tom', messageId: '<p1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'invoice Tom Becker at Becker Roofing, gutter page 400, his email tom@becker.test' }];
  const box = mailbox(messages);
  const extract = async () => ({ kind: 'invoice', title: 'Gutter page', content: 'A new gutter services page for your website.', recipient: 'tom@becker.test', items: [{ description: 'Gutter page', qty: 1, unit_price: 400 }], fields: { client: { name: 'Tom Becker', company: 'Becker Roofing' } } });
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract, log: () => {} });
  const reply = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject: `Re: ${subject}`, messageId: `<p${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const toCustomer = () => sent.filter(m => [].concat(m.to).includes('tom@becker.test'));
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    const notice = sent.find(m => m.subject.startsWith('Draft for approval'));
    reply(42, notice.subject, 'yes\nwait, make it 450 not 400');
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edited']);
    assert.equal(toCustomer().length, 0, 'the $400 invoice never went out');
    const doc = (await pg.query('SELECT items,version,status FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.items[0].unit_price, 450); assert.equal(doc.version, 2); assert.equal(doc.status, 'draft');
    const applied = sent.find(m => m.subject.startsWith('Reply applied'));
    assert.match(applied.subject, /v2\]$/);
    assert.match(applied.body, /Priced lines:\n- Gutter page: \$450\.00/, 'he sees the new price in the review email');
    // The old notice can no longer approve; the new one does, at the new price.
    reply(43, notice.subject, 'yes');
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approve-failed']);
    assert.equal(toCustomer().length, 0);
    // A price no line carries is refused in words he can act on.
    reply(44, applied.subject, 'change 999 to 500');
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edit-failed']);
    assert.ok(sent.some(m => m.subject.startsWith('Not changed:') && /No line on this document is priced at \$999\. Its lines are: Gutter page \$450/.test(m.body)));
    // Asking for the price it already has changes nothing, and he is told so.
    reply(46, applied.subject, 'Change the total to $450');
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['edited']);
    assert.equal(sent.filter(m => m.subject.startsWith('No change needed:')).length, 1);
    assert.equal((await pg.query('SELECT version FROM legacy_owner_documents')).rows[0].version, 2);
    reply(45, applied.subject, 'approve');
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    assert.equal(toCustomer().length, 1);
    assert.equal(Number((await pg.query('SELECT amount_cents FROM legacy_invoices')).rows[0].amount_cents), 45000, 'the registered invoice is for the corrected amount');
  } finally { await pg.close(); }
});

// Review round 1 (PR 63).
const priceSetup = async (reading, text = 'invoice Tom Becker at Becker Roofing, gutter page 400, care plan 300, clip 0.5 at 0.01, screw 0.5 at 0.01, his email tom@becker.test') => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const state = { down: () => false };
  const mail = async value => { if (state.down(value)) throw new Error('Resend 503'); sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 60, from: { address: OWNER }, subject: 'invoice for tom', messageId: '<q60@g>', date: new Date().toISOString(), source: signed(OWNER), text }];
  const box = mailbox(messages);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  let uid = 60;
  const reply = (subject, body) => messages.push({ uid: ++uid, from: { address: OWNER }, subject: `Re: ${subject}`, messageId: `<q${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text: body });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  const toCustomer = () => sent.filter(m => [].concat(m.to).includes('tom@becker.test'));
  assert.deepEqual(await run(), ['drafted']);
  const notice = () => sent.filter(m => /^(Draft for approval|Reply applied)/.test(m.subject)).at(-1);
  return { pg, sent, state, reply, run, toCustomer, notice, first: notice() };
};
const invoice = (items, extra = {}) => ({ kind: 'invoice', title: 'Gutter page', content: 'A new gutter services page for your website.', recipient: 'tom@becker.test', items, fields: { client: { name: 'Tom Becker', company: 'Becker Roofing' }, ...(extra.fields || {}) }, ...(extra.content ? { content: extra.content } : {}) });

test('a correction that names the total keeps the total safeguards even when it gives the old amount', () => {
  const mixed = [{ description: 'Labor', qty: 0.5, unit: 'hr', unit_price: 100 }, { description: 'Materials', qty: 1, unit_price: 50 }];
  const refused = applyPriceCorrection(mixed, 'change the total to 150 not 100');
  assert.equal(refused.ok, false, 'the $100 labor rate is not "the total"');
  assert.match(refused.error, /2 priced lines/);
  const taxed = applyPriceCorrection([{ description: 'Gutter page', qty: 1, unit_price: 400 }], 'Change the total to $450 not $400', { tax: '50' });
  assert.equal(taxed.ok, false, 'with $50 tax the total is $450 already; the line is not changed');
  assert.match(taxed.error, /tax, credit or payment/);
  const wrong = applyPriceCorrection([{ description: 'Gutter page', qty: 1, unit_price: 400 }], 'change the total to 450 not 300');
  assert.equal(wrong.ok, false); assert.match(wrong.error, /total is \$400, not \$300/);
  assert.equal(applyPriceCorrection([{ description: 'Gutter page', qty: 1, unit_price: 400 }], 'change the total to 450 not 400').items[0].unit_price, 450);
  // Without the word "total" the old figure still names a line.
  assert.equal(applyPriceCorrection(mixed, 'make it 120 not 100').items[0].unit_price, 120);
});

test('"yes" with a price change on a later line never sends the old price', async () => {
  assert.equal(mentionsPriceCorrection('yes\nmake it 450'), true);
  assert.equal(mentionsPriceCorrection('yes\n\nDouglas Talley\n317-555-0142'), false);
  const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }]));
  try {
    t.reply(t.first.subject, 'yes\nmake it 450');
    assert.deepEqual(await t.run(), ['edited']);
    assert.equal(t.toCustomer().length, 0, 'the $400 invoice was not emailed');
    assert.equal((await t.pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items[0].unit_price, 450);
  } finally { await t.pg.close(); }
});

// Review round 2: the shapes an owner types on a phone.
const SIGNATURE = 'Douglas Talley\nLegacy AI\n(812) 412-3454\nSent from my iPhone';

test('"yes" with a price in plainer wording never sends the old price: politeness after the figure, a dollar figure on its own line, a correction above a signature', async () => {
  for (const yes of ['yes\nmake it 450 please', 'yes\nmake it 450 dollars, thanks', 'yes\n$450', `yes\n$450\n${SIGNATURE}`, `Change 400 to 450\n${SIGNATURE}`]) {
    assert.equal(mentionsPriceCorrection(yes), true, yes);
    assert.equal(isApproval(yes.split('\n')[0]) && !mentionsPriceCorrection(yes), false, `${yes} is not a plain approval`);
  }
  // A signature alone is still not a price change.
  for (const no of [`yes\n\n${SIGNATURE}`, 'approve\nSent from my iPhone']) assert.equal(mentionsPriceCorrection(no), false, no);
  for (const reply of ['yes\nmake it 450 please', 'yes\n$450', `Change 400 to 450\n${SIGNATURE}`]) {
    const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }]));
    try {
      t.reply(t.first.subject, reply);
      assert.deepEqual(await t.run(), ['edited'], reply);
      assert.equal(t.toCustomer().length, 0, `${reply}: the $400 invoice was not emailed`);
      assert.equal((await t.pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items[0].unit_price, 450, reply);
    } finally { await t.pg.close(); }
  }
});

test('a dollar figure alone on a document with several lines is refused in words he can act on, and two price changes in one reply are refused', async () => {
  const two = [{ description: 'Gutter page', qty: 1, unit_price: 400 }, { description: 'Care plan', qty: 1, unit_price: 300 }];
  const many = applyPriceCorrection(two, 'Change 400 to 450\nChange 300 to 400');
  assert.equal(many.ok, false); assert.match(many.error, /more than one price change/);
  assert.equal(applyPriceCorrection(two, `Change 400 to 450\n${SIGNATURE}`).items[0].unit_price, 450, 'one instruction above a signature is read');
  const t = await priceSetup(invoice(two));
  try {
    t.reply(t.first.subject, 'yes\n$450');
    assert.deepEqual(await t.run(), ['edit-failed']);
    assert.equal(t.toCustomer().length, 0, 'nothing was emailed');
    assert.ok(t.sent.some(m => m.subject.startsWith('Not changed:') && /2 priced lines/.test(m.body)));
    t.reply(t.notice().subject, 'Change 400 to 450\nChange 300 to 400');
    assert.deepEqual(await t.run(), ['edit-failed']);
    assert.ok(t.sent.some(m => m.subject.startsWith('Not changed:') && /more than one price change/.test(m.body)));
    assert.deepEqual((await t.pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items.map(item => Number(item.unit_price)), [400, 300], 'no price was changed');
  } finally { await t.pg.close(); }
});

test('a price reply to an older review email is refused instead of matching a different line', async () => {
  const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }, { description: 'Care plan', qty: 1, unit_price: 300 }]));
  try {
    t.reply(t.first.subject, 'Change 400 to 500'); assert.deepEqual(await t.run(), ['edited']);
    t.reply(t.notice().subject, 'Change 300 to 400'); assert.deepEqual(await t.run(), ['edited']);
    // v1 showed Gutter page at $400; now Care plan carries $400.
    t.reply(t.first.subject, 'Change 400 to 450');
    assert.deepEqual(await t.run(), ['edit-failed']);
    const items = (await t.pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items;
    assert.deepEqual(items.map(item => Number(item.unit_price)), [500, 400], 'Care plan was not changed by the stale reply');
    assert.ok(t.sent.some(m => m.subject.startsWith('Not changed:') && /it is now revision 3/.test(m.body)));
  } finally { await t.pg.close(); }
});

test('a price that would break the register cap or leave a free line is refused before the revision is saved', async () => {
  const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }, { description: 'Clip', qty: 0.5, unit_price: 0.01 }, { description: 'Screw', qty: 0.5, unit_price: 0.01 }]));
  try {
    t.reply(t.first.subject, 'Change 400 to 999999.99');
    assert.deepEqual(await t.run(), ['edit-failed']);
    assert.ok(t.sent.some(m => m.subject.startsWith('Not changed:') && /register cap/.test(m.body)));
    t.reply(t.first.subject, 'Change 400 to 0');
    assert.deepEqual(await t.run(), ['edit-failed']);
    const doc = (await t.pg.query('SELECT items,version FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.version, 1); assert.equal(Number(doc.items[0].unit_price), 400);
  } finally { await t.pg.close(); }
});

test('a price the wording also states changes with the line, and a figure that is not clearly the price stops the edit', async () => {
  const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }], { content: 'A new gutter services page. The agreed charge is $400.00.' }), 'invoice Tom Becker at Becker Roofing, gutter page 400, the agreed charge is $400.00, tom@becker.test');
  try {
    t.reply(t.first.subject, 'Change 400 to 450');
    assert.deepEqual(await t.run(), ['edited']);
    const doc = (await t.pg.query('SELECT items,version,content FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.content, 'A new gutter services page. The agreed charge is $450.00.');
    assert.equal(Number(doc.items[0].unit_price), 450);
    const applied = t.notice();
    assert.match(applied.body, /The agreed charge is \$450\.00\.[\s\S]*Priced lines:\n- Gutter page: \$450\.00/, 'the review email shows the changed sentence and the line');
    t.reply(applied.subject, 'approve'); assert.deepEqual(await t.run(), ['approved']);
    const customer = t.toCustomer()[0];
    assert.match(customer.body, /\$450\.00/); assert.doesNotMatch(customer.body, /\$400/, 'the customer never reads the old price');
  } finally { await t.pg.close(); }
  // A bare "400" in the wording may not be the price: nothing is changed.
  const bare = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }], { content: 'Gutter page for the shop at 400 Main St.' }), 'invoice Tom Becker at Becker Roofing, gutter page 400, shop at 400 Main St, tom@becker.test');
  try {
    bare.reply(bare.first.subject, 'Change 400 to 450');
    assert.deepEqual(await bare.run(), ['edit-failed']);
    assert.match(bare.sent.find(m => m.subject.startsWith('Not changed:')).body, /also mentions the old figure: "Gutter page for the shop at 400 Main St\."/);
    const doc = (await bare.pg.query('SELECT items,version FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.version, 1); assert.equal(Number(doc.items[0].unit_price), 400);
  } finally { await bare.pg.close(); }
});

test('a "No change needed" answer that failed to send is sent on the retry', async () => {
  const t = await priceSetup(invoice([{ description: 'Gutter page', qty: 1, unit_price: 400 }]));
  try {
    t.state.down = value => value.subject.startsWith('No change needed');
    t.reply(t.first.subject, 'Change the total to $400');
    assert.deepEqual(await t.run(), ['retry'], 'the email is not closed while its only answer is undelivered');
    t.state.down = () => false;
    await t.pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    assert.deepEqual(await t.run(), ['edited']);
    assert.equal(t.sent.filter(m => m.subject.startsWith('No change needed')).length, 1);
    assert.equal((await t.pg.query('SELECT version FROM legacy_owner_documents')).rows[0].version, 1);
  } finally { await t.pg.close(); }
});

// Stage 2 review 6182085291 at 7b62f4d: a second address, a time after the send, and a polite second line under an approval.
test('a second address or a number after the send holds it, and a polite line under an approval still approves', () => {
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup' }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test and bob@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test, bob@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test at 3.30.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test at 10.30.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test at 0900.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test at 1500.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test in 10.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test: website setup 3.30'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Jane Doe $500.50 for website setup. Send it to jane@example.test.', 'jane@example.test', { ...facts, items: [{ description: 'Website setup', qty: 1, unit_price: 500.5 }] }), false, 'a price before the send still sends');
  for (const yes of ['Approve\nThanks Darla', 'Approve\nThanks, Darla', 'Approved.\nPlease send it.', 'Yes\nGo ahead and send it', 'Looks good\nThanks so much', 'Approve\nSent from my Galaxy'])
    assert.equal(isApproval(yes), true, yes);
  for (const no of ['Approve\nThanks Darla, make it 450', 'Approve\nSent from my phone change the total', 'Approve\nThanks Jane', 'Yes\nSend it Monday'])
    assert.equal(isApproval(no), false, no);
});

// Readiness re-run at 7b62f4d (PR56-7): his own line starting "On" above a quoted header is his words, not the header.
test('his own "On ..." line above a quoted header is not cut, and real attributions still are', () => {
  const header = 'On Thu, Dec 3, 2026 at 5:00 PM Darla at Legacy AI <darla@legacyai.space> wrote:';
  for (const no of [`yes\nOn second thought make it 450\n${header}\n> Your invoice was saved.`, `yes\nOn hold for now\n${header}`, `Approve\nOn Dec 15 send it\n${header}`])
    assert.equal(isApproval(no, undefined, darla), false, no);
  assert.equal(cleanReplyBody(`yes\nOn second thought make it 450\n${header}\n> Your invoice was saved.`), 'yes\nOn second thought make it 450');
  for (const reply of [
    `Approve\n\n${header}\n> Your invoice was saved.`,
    'Approve\n\nOn Thu, Dec 3, 2026 at 5:00 PM Darla at Legacy AI <darla@legacyai.space>\nwrote:\n> saved',
    'Approve\n\nOn Thu, Dec 3, 2026 at 5:00 PM Darla at Legacy AI <\ndarla@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn Dec 3, 2026, at 5:00 PM, Darla at Legacy AI <darla@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn 12/3/2026 5:00 PM, Darla at Legacy AI wrote:\n> saved',
    'Approve\n\nOn 12/3/2026 5:00 PM, darla@legacyai.space wrote:\n> saved',
  ]) {
    assert.equal(isApproval(reply, undefined, darla), true, reply);
    assert.equal(cleanReplyBody(reply), 'Approve', reply);
  }
  // PR56-28: an attribution counts only when it names Darla exactly as her emails do (display name
  // "Darla at Legacy AI", address darla@legacyai.space) and dates one of them within 48 hours.
  for (const held of [
    'Approve\n\nOn 12/3/2026 5:00 PM, Darla wrote:\n> saved',
    'Approve\n\nOn Dec 3, 2026, at 5:00 PM, Darla <darla@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn Dec 3, 2026, at 5:00 PM, Darla at Legacy AI <darla@legacyai.space.evil.test> wrote:\n> saved',
    'Approve\n\nOn Dec 3, 2026, at 5:00 PM, Darla at Legacy AI <darla2@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn Dec 6, 2026, at 5:00 PM, Darla at Legacy AI <darla@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn Nov 20, 2026, at 5:00 PM, Darla at Legacy AI <darla@legacyai.space> wrote:\n> saved',
    'Approve\n\nOn Monday morning please, not today, Darla at Legacy AI <darla@legacyai.space> wrote:\n> saved',
  ]) assert.equal(approvalDecision(held, undefined, darla).belowQuote, true, held);
});

// Stage 2 review 6182398513 at 78ea8a6: his own dated "On ..." line above a header, phone dividers, any stray number, a reply to a sent document.
test('his own dated "On ..." line above a one-line header is his words, and phone dividers end the reply', () => {
  const header = 'On Thu, Dec 3, 2026 at 5:45 PM Darla <darla@legacyai.space> wrote:';
  for (const no of [`yes\nOn Dec 15 2026 make it 450\n${header}`, `yes\nOn Friday at 9:00 not today\n${header}`, `yes\nOn Monday 12/7/2026 instead, and make it 450\n${header}`])
    assert.equal(isApproval(no, undefined, darla), false, no);
  const to = ['owner@example.test'], subjects = ['Draft for approval'];
  for (const yes of ['Approve\nSent from my Galaxy\n-------- Original message --------\nFrom: Darla at Legacy AI <darla@legacyai.space>\nDate: 12/3/26 5:45 PM\nTo: owner@example.test\nSubject: Draft for approval\n', 'Approve\nGet Outlook for iOS<https://aka.ms/o0ukef>\n________________________________\nFrom: Darla at Legacy AI <darla@legacyai.space>\nSent: Thursday, December 3, 2026 5:45 PM\nTo: Douglas <owner@example.test>\nSubject: Draft for approval', 'Approve\n\nOn Thu, Dec 3, 2026 at 5:45 PM Darla at Legacy\nAI <darla@legacyai.space> wrote:\n> saved'])
    assert.equal(isApproval(yes, undefined, { ...darla, to, subjects }), true, yes);
  // PR56-27: a header block that does not read exactly as Darla's email holds: a From: without her address,
  // a Sent: with no date, no To:/Subject:, a To: of anyone else, a Cc:, a Subject: or date not hers.
  const block = fields => `Approve\n________________________________\n${fields.join('\n')}\n\nsaved`;
  const good = ['From: Darla at Legacy AI <darla@legacyai.space>', 'Sent: Thursday, December 3, 2026 5:45 PM', 'To: Douglas <owner@example.test>', 'Subject: Draft for approval'];
  assert.equal(isApproval(block(good), undefined, { ...darla, to, subjects }), true);
  for (const [at, line] of [[0, 'From: Darla <darla@legacyai.space>'], [0, 'From: Darla at Legacy AI'], [0, 'From: darla@legacyai.space.evil.test'], [1, 'Sent: Thursday'], [1, 'Sent: Thursday, December 10, 2026 5:45 PM'], [2, 'To: Douglas'], [2, 'To: Douglas <owner@example.test>, Oli <oli@example.test>'], [2, 'To: owner@example.test; no - send it to dell@example.test instead'], [3, 'Subject: Draft for approval - NOT until she pays'], [3, 'Subject: Not sent yet - hold it']]) {
    const fields = [...good]; fields[at] = line;
    assert.equal(approvalDecision(block(fields), undefined, { ...darla, to, subjects }).belowQuote, true, line);
  }
  for (const at of [1, 2, 3]) assert.equal(isApproval(block(good.filter((_, i) => i !== at)), undefined, { ...darla, to, subjects }), false, `without ${good[at]}`);
  assert.equal(isApproval(block([...good, 'Cc: owner@example.test']), undefined, { ...darla, to, subjects }), false);
  // Without the time Darla sent her email, no header or attribution can be hers.
  assert.equal(isApproval(block(good), undefined, { sent: NOTICE, to, subjects }), false);
});

test('any number in a send request that is not one of the document\'s figures holds it', () => {
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. At 3.30 send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. At 330 send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. On 12.15 send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup.\nSend it to jane@example.test\nat 3.30'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Jane Doe $500.00 for website setup. Send it to jane@example.test.', 'jane@example.test', facts), false);
  assert.equal(sendRequested('Invoice Jane Doe, 12 Oak St, Nashville IN 47448: 2 hours at $95 and setup $500. Send it to jane@example.test.', 'jane@example.test', { fields: { client: { name: 'Jane Doe', address: ['12 Oak St', 'Nashville IN 47448'] } }, items: [{ description: 'Hours', qty: 2, unit_price: 95 }, { description: 'Setup', qty: 1, unit_price: 500 }] }), false, 'street number, zip, quantity and prices are all facts');
});

// Stage 2 review 6182607593 at cbc8808: "over", "correct" and "right" approve only in their approval phrases; "on my go" and a question without "?" hold.
test('"Do it over" or "Send the correct invoice" is not an approval, and "on my go" or "Is it right to send" holds a send', () => {
  for (const no of ['Do it over', 'Send the correct invoice', 'Send it to the right customer', 'Ok correct it', 'Is it right to send it'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Send it over', 'Looks right, send it', "That's correct", 'All good', 'Yes that is right'])
    assert.equal(isApproval(yes), true, yes);
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test on my go.', 'Invoice Jane Doe $500 for website setup. Is it right to send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Its fine to send it to jane@example.test'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Jane Doe $500 for website setup. Send it to jane@example.test.', 'jane@example.test', facts), false);
});

// Readiness re-run at cbc8808: an approval is whole approval phrases plus courtesy only; a direct send is a plain instruction to send now.
test('an approval is made of whole approval phrases, and a direct send must be a plain instruction to send now', () => {
  for (const no of ['yes\nis it all correct', 'Do this over', 'Redo it', 'Send it to the right customer', 'Approve the new one', 'Yes go', 'ok go', 'Send it once', 'Approve, my word'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Hi Darla, approved, thanks', 'Yes please send it to the customer', 'Go ahead and send it', 'OK send it now', 'Approve it'])
    assert.equal(isApproval(yes), true, yes);
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. I might send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Can you send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Maybe later send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test, go.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test when I say go.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  for (const held of ['Invoice Jane Doe $500 for website setup. Please send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Go ahead and send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup and email it to jane@example.test.', 'Hi Darla, invoice Jane Doe $500 for website setup. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
});

// Stage 2 review at 61536e5: a question in approval words is not an approval; "right now" and a one-word yes are; "is" in a plain send is fine.
test('a question in approval words holds, "send it right now" and "Yes, correct" approve, and "Her email is ..." still sends', () => {
  for (const no of ['Is it ok to send it', 'Is it all right to send it to her', 'Is this ok to send to the customer', 'Is that ok', 'Ok is that right'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Send it right now', 'Yes send it right now please', 'Right, send it', 'Yes, correct. Send it.', 'Correct, send it'])
    assert.equal(isApproval(yes), true, yes);
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const held of [])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  for (const no of ['Invoice Jane Doe $500 for website setup. Is it right to send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Its fine to send it to jane@example.test'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
});

// Stage 2 review 6182959354 at 03cc10f: every split into phrases is tried, a question anywhere holds a send, and a plain send after his name, a dash or "Now" goes.
test('ordinary approvals split into whole phrases, a question anywhere in a send request holds it, and a plain send after "Darla", a dash or "Now" goes', () => {
  for (const yes of ['Go ahead and send it out', 'Go ahead and send it to the customer', 'Go ahead and send it now', 'Send the invoice to the customer', 'It looks good', 'That looks good', 'Approve this', 'Send this out', 'Send that to the customer', 'Send to customer'])
    assert.equal(isApproval(yes), true, yes);
  for (const no of ['Is it ok to send it', 'Do it over', 'Send the invoice to Pat', 'Send it out later', 'It looks good but', 'Send the invoice to her'])
    assert.equal(isApproval(no), false, no);
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test. Is that right', 'Invoice Jane Doe $500 for website setup. Is the total right. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Is this the right invoice for her. Send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Is that right, send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Is it right: send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Its fine to send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. I might send it to jane@example.test'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  for (const held of ['Darla send this invoice to jane@example.test. Invoice Jane Doe $500 for website setup.', 'Invoice Jane Doe $500 for website setup - send it to jane@example.test', 'Thanks Darla. Now send it to jane@example.test. Invoice Jane Doe $500 for website setup.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
});

// Readiness lane at 03cc10f (PR56-9): a carrier footer and "thx" are courtesy; a held edit tells him what to reply.
test('a carrier footer and "thx" count as courtesy, and a device line with a figure or a change does not', () => {
  for (const yes of ['Approve\nSent from my Verizon, Samsung Galaxy smartphone', 'Approved thx', 'Yes\nthx', 'Send it\nSent from my iPhone 15'])
    assert.equal(isApproval(yes), true, yes);
  for (const no of ['Approve\nSent from my phone, make it 450', 'Approve\nSent from my phone 450', 'Approve\nSent from my phone bill Jane instead'])
    assert.equal(isApproval(no), false, no);
});

// Stage 2 review 6183157524 at 79d9f51: a question without its mark or its full stop holds a send; "Do it right" is not a yes.
test('a question about the amount or customer, or with no full stop before it, holds a send; "Do it right" does not approve', () => {
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Is $500 right. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Is 500 the right total. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Is Jane Doe the right customer. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test. Is $500 right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test is that right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test and is that right', 'Invoice Jane Doe $500 for website setup. Her email is jane@example.test is that right. Send it to her.', 'Invoice Jane Doe $500 for website setup send it to jane@example.test is that right', 'Invoice Jane Doe $500 for website setup. Now is it right to send it to jane@example.test', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test, right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test. That right'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Will Smith $500 for website setup. Send it to Will Smith at will@example.test.', 'will@example.test', { fields: { client: { name: 'Will Smith' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] }), false, 'a customer named Will is not a question');
  for (const no of ['Do it right', 'Do it right, Darla.', 'Send it right', 'Do it right this time'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Right, send it', 'Yes, correct. Send it.', 'Correct, send it', 'Send it right now', 'Ok right send it'])
    assert.equal(isApproval(yes), true, yes);
});

// Readiness final rule at 1b554eb: from the send verb to the end of its sentence, only a plain send.
test('the send itself must be exactly a plain send instruction; anything else in it holds', () => {
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const held of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test now please.', 'Invoice Jane Doe $500 for website setup. Email the invoice to Jane Doe at jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send this invoice to jane@example.test, thanks.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test, right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test as discussed', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test with the usual note', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test today', 'Invoice Jane Doe $500 for website setup. Send it right to jane@example.test if ok', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test from my phone'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
});

// Stage 2 review 6183353999 at 269c6f0: ordinary approvals, phone footers and one-sentence send requests that were held.
test('"Good, send it", phone footers and a send request written in one sentence go through; a question in the send still holds', () => {
  for (const yes of ['Good, send it', 'Good. Send it.', 'Fine, send it', 'Ok to send', 'Send invoice',
    ...['Sent from my T-Mobile 5G Device', 'Sent from my T-Mobile 4G LTE Device', 'Sent via the Samsung Galaxy S21 5G, an AT&T 5G smartphone', 'Sent from Yahoo Mail for iPhone', 'Sent from Samsung Galaxy smartphone.', 'Sent from Mail for Windows'].map(footer => `Approve\n\n${footer}\n> Draft for approval`)])
    assert.equal(isApproval(yes, undefined, darla), true, yes);
  for (const no of ['Good', 'Fine', 'Good but change it', 'Approve\nSent from my phone, make it 450', 'Approve\nSent via my phone to Pat'])
    assert.equal(isApproval(no), false, no);
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  // Readiness decision after d6aa18b: a send written with its facts in the same sentence waits for APPROVE (the safe direction).
  for (const held of ['Send an invoice to jane@example.test for $500 for website setup. Customer is Jane Doe.', 'Send a $500 invoice for website setup to Jane Doe at jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to Jane Doe - jane@example.test.', 'Send it to jane@example.test - Invoice Jane Doe $500 for website setup.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test, right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test is that right', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test as discussed', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test with the usual note', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test today', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test on my go', 'Send an invoice to jane@example.test for $600 for website setup.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
});

// Readiness at 269c6f0: "Get <app> for <platform>" footers. Strict gate (orchestrator, 2026-12-04): only
// Outlook's exact "Get Outlook for iOS/Android/Mac" is a footer; any other "Get ..." line holds.
test('only the exact "Get Outlook for ..." footer under an approval still approves', () => {
  for (const yes of ['Approve\nGet Outlook for Android', 'Approve\nGet Outlook for Mac', 'Approve\nGet Outlook for iOS<https://aka.ms/o0ukef>'])
    assert.equal(isApproval(yes), true, yes);
  for (const held of ['Yes\nGet Yahoo Mail for iPhone', 'Approve\nGet BlueMail for Android<https://bluemail.me>'])
    assert.equal(isApproval(held), false, held);
  assert.equal(isApproval('Approve\nGet the total fixed for iOS users first'), false);
});

// Stage 2 review 6183557840 at d6aa18b: a reply naming another kind is not an approval; asap, just, off and the document's terms do not hold a send.
test('"Send a quote" on an invoice draft is not an approval, and "asap", "just", "off" and the stated terms do not hold a send', () => {
  for (const no of ['Send a quote', 'Send an estimate', 'Send a quote to the customer', 'Ok send a quote', 'Send a letter', 'Send a report', 'Send the quote'])
    assert.equal(isApproval(no, 'invoice'), false, no);
  for (const no of ['Send an invoice', 'Send an invoice to her', 'Send the invoice'])
    assert.equal(isApproval(no, 'quote'), false, no);
  for (const yes of ['Send the invoice', 'Send invoice', 'Send the document', 'Send it'])
    assert.equal(isApproval(yes, 'invoice'), true, yes);
  assert.equal(isApproval('Send the estimate', 'quote'), true);
  const facts = { title: 'Website setup', fields: { client: { name: 'Jane Doe' }, terms: ['Net 30.', 'Due on receipt.'], payment: 'Payment by check.' }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const held of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test asap.', 'Invoice Jane Doe $500 for website setup. Just send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it off to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  // Readiness decision: stated terms are full sentences, so an invoice that states them waits for APPROVE.
  for (const held of ['Invoice Jane Doe $500 for website setup. Net 30. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Due on receipt. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Payment by check. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  assert.equal(sendRequested('Invoice Jane Doe $500 for website setup. Net 60. Send it to jane@example.test.', 'jane@example.test', facts), false, 'terms that are not on the document hold');
});

// Stage 2 review at ba1f5fd: "Ok to send it" approves like "Ok to send".
test('"Ok to send it" and its forms approve; a negated or questioned one does not', () => {
  for (const yes of ['Ok to send it', 'Okay to send it', 'Fine to send it', 'Good to send it out', 'Ok to send'])
    assert.equal(isApproval(yes, 'invoice'), true, yes);
  // A pronoun in place of the customer is not checked against the draft (orchestrator, 2026-12-04: QB9).
  for (const no of ['Not ok to send', 'Is it ok to send', 'Ok to send a quote', 'Ok to send it to her'])
    assert.equal(isApproval(no, 'invoice'), false, no);
});

// Readiness after d6aa18b (PR56-11/12): two documents, a second recipient or another kind of document holds a direct send.
test('a send that names a second document, a second recipient or another kind of document is held', () => {
  const facts = { kind: 'invoice', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Send the Jane Doe invoice to her and the quote to him at jane@example.test for website setup 500', 'Invoice Jane Doe $500 for website setup. Send the quote to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to her and him. Her email is jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test and a quote for 500', 'Invoice Jane Doe $500 for website setup. Send it to her. Send it to jane@example.test.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  for (const held of ['Invoice Jane Doe $500 for website setup. Send the invoice to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test asap.', 'Invoice Jane Doe $500 for website setup. Just send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it off to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  assert.equal(sendRequested('Quote Jane Doe $500 for website setup. Send the estimate to jane@example.test.', 'jane@example.test', { ...facts, kind: 'quote' }), false);
});

// Stage 2 review at 1e8b4d4: terms' words never let a question, a condition or a "no" through; two documents or people in one sentence hold.
test('a question, condition or "no" beside stated terms holds, and so does a sentence naming two documents or two people', () => {
  const facts = { kind: 'invoice', title: 'Website setup', fields: { client: { name: 'Jane Doe' }, terms: ['Payment is due on receipt.'], next_step: 'We will call you to schedule the work.' }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Payment is due on receipt. Is the total $500. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Payment is due on receipt. Send it to jane@example.test on receipt of payment.', 'Send no invoice to Jane Doe at jane@example.test for $500 for website setup. No refunds.', 'Send the Jane Doe invoice to her and the quote to him at jane@example.test for website setup 500', 'Send the Jane Doe invoice to jane@example.test and the Jane Doe quote to the customer for website setup 500', 'Forward this to jane@example.test for her and him. Invoice Jane Doe 500 for website setup', 'Send the quote to Jane Doe at jane@example.test for website setup 500', 'Quote Jane Doe $500 for website setup. Just an estimate for now. Send it to jane@example.test.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Jane Doe $500 for website setup. Send it to jane@example.test.', 'jane@example.test', facts), false);
});

// Stage 2 review 6183824896 note: "Get a quote for Mac" is a request, not an app footer.
test('"Get a quote for Mac" under a yes is not a footer', () => {
  assert.equal(isApproval('Yes\nGet a quote for Mac'), false);
  assert.equal(isApproval('Yes\nGet Outlook for iOS'), true);
});

// Stage 2 review at 6a24838: "to <name>" outside the send, another kind's word inside his own line, and approve + the draft's kind.
test('"Invoice to Jane Doe" is one person, "sewer inspection report" is one invoice, and "Approve the invoice" approves', () => {
  const facts = { kind: 'invoice', title: 'Website setup', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const held of ['Invoice to Jane Doe: $500 for website setup. Send it to jane@example.test.', 'Invoice to Jane Doe for $500, website setup. Send it to jane@example.test.', 'Bill to Jane Doe, $500 for website setup. Email it to jane@example.test.', 'New invoice to Jane Doe, $500 for website setup. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  const report = { kind: 'invoice', title: 'Sewer inspection report', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Sewer inspection report', qty: 1, unit_price: 500 }] };
  for (const held of ['Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', report), false, held);
  assert.equal(sendRequested('Invoice Jane Doe $500 for website setup per estimate. Send it to jane@example.test.', 'jane@example.test', { ...facts, items: [{ description: 'Website setup per estimate', qty: 1, unit_price: 500 }] }), false);
  assert.equal(sendRequested('Quote Jane Doe $500 for sewer inspection and report. Send it to jane@example.test.', 'jane@example.test', { ...facts, kind: 'quote', items: [{ description: 'Sewer inspection and report', qty: 1, unit_price: 500 }] }), false);
  for (const no of ['Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test and the report to him.', 'Invoice to Jane Doe $500 for website setup. Send it to her. Send it to jane@example.test.'])
    assert.equal(sendRequested(no, 'jane@example.test', report), false, no);
  for (const yes of ['Approve the invoice', 'Approve this invoice', 'Approve invoice', 'Approve the document', 'Yes, approve the invoice', 'Invoice approved', 'Send out the invoice'])
    assert.equal(isApproval(yes, 'invoice'), true, yes);
  assert.equal(isApproval('Approve the quote', 'quote'), true);
  assert.equal(isApproval('Approve the quote', 'invoice'), false);
});

// Readiness 05:34Z at 0ca67bf (PR56-14, PR56-15): outside the send sentence only the document's own words and a greeting may stand, and only known mail-app lines count as footers.
test('a sentence that states a fact beside the send holds it, and only a known mail app counts as a "Get ... for" footer', () => {
  const facts = { fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const no of [
    'Invoice Jane Doe $500 for website setup. Her email is jane@example.test. Send it to her.',
    'Invoice Jane Doe $500 for website setup. Her email is jane@example.test. Send it over to her.',
    'Invoice Jane Doe $500 for website setup. Please send it out asap. Her email is jane@example.test.',
    'Invoice Jane Doe $500 for website setup. The total is $500. Send it to jane@example.test.',
    'Invoice Jane Doe $500 for website setup. The customer is Jane Doe. Send it to jane@example.test right away.',
    'Invoice Jane Doe $500 for website setup. She is a new client. Send it to jane@example.test.',
    'Invoice Jane Doe $500 for website setup. Net 30. Send it to jane@example.test.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  assert.equal(sendRequested('Invoice Will Smith $500 for website setup. Will Smith is the customer. Send it to will@example.test.', 'will@example.test', { fields: { client: { name: 'Will Smith' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] }), false, 'a stated customer sentence holds');
  for (const held of ['Hi Darla. Invoice Jane Doe $500 for website setup. Send it to jane@example.test. Thanks.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', facts), false, held);
  for (const no of ['Yes\nGet approval for Mac', 'Yes\nGet my ok for Mac', 'Approve\nGet a new quote for iPhone', 'Yes\nGet Outlook for Mac to bill Jane'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Yes\nGet Outlook for iOS', 'Approve\nGet Outlook for Android <https://aka.ms/AAb9ysg>'])
    assert.equal(isApproval(yes), true, yes);
});

// Review 4795956485 and 4795956494 at 54d91ff: a second person or a second document anywhere in his email holds the send.
test('a second person or a repeat of the document\'s own line outside the send holds it', () => {
  const facts = { kind: 'invoice', title: 'Website setup', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  const sewer = { kind: 'invoice', title: 'Sewer inspection report', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Sewer inspection report', qty: 1, unit_price: 500 }] };
  for (const no of ['Invoice Jane Doe $500 for website setup. Send it to jane@example.test. And to him.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test. And to the client.', 'Invoice Jane Doe $500 for website setup. Her email is jane@example.test. Send it to her. And to him.', 'Invoice Jane Doe $500 for website setup. To him and to her. Send it to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Send it to jane@example.test. And the website setup.', 'Invoice Jane Doe $500 for website setup. Send it. Send it to jane@example.test.'])
    assert.equal(sendRequested(no, 'jane@example.test', facts), false, no);
  for (const no of ['Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test. Send her the sewer inspection report.', 'Invoice Jane Doe $500 for the sewer inspection report. Send the invoice to jane@example.test. Email her the sewer inspection report.', 'Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test. And the sewer inspection report.', 'Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test. With the sewer inspection report.'])
    assert.equal(sendRequested(no, 'jane@example.test', sewer), false, no);
  assert.equal(sendRequested('Invoice Jane Doe $500 for the sewer inspection report. Send it to jane@example.test.', 'jane@example.test', sewer), false);
  assert.equal(sendRequested('Invoice to Jane Doe $500 for website setup. Send it to jane@example.test.', 'jane@example.test', facts), false);
  assert.equal(sendRequested('Bill to Jane Doe $500 for website setup. Send it to jane@example.test.', 'jane@example.test', facts), false);
});

// Readiness rule 05:53Z at 54a3f85 (PR56-16, PR56-17 and the footer cases): once quoted history, his
// signature, the known app footers, a leading "Darla" or courtesy word and a trailing thanks or name are
// taken off, a send on request must be one plain send sentence and nothing else. Anything else holds.
test('a send on request is one plain send sentence and nothing else; any other text holds it', () => {
  const invoice = { kind: 'invoice', title: 'Website setup', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  const quote = { ...invoice, kind: 'quote' };
  for (const sends of ['Send it to jane@example.test.', 'Hi Darla, send it to jane@example.test.', 'Send the invoice to jane@example.test now.', 'Darla, please send it to jane@example.test, thanks.\nDoug', 'Email it out to jane@example.test asap!\nSent from my iPhone', 'Just send this to jane@example.test', 'Ok, send the document to jane@example.test right now.'])
    assert.equal(sendRequested(sends, 'jane@example.test', invoice), true, sends);
  assert.equal(sendRequested('Send the estimate to jane@example.test.', 'jane@example.test', quote), true);
  // A new request answers no email of Darla's, so quoted history under it
  // (here Jane's email) cannot be checked: it waits for APPROVE.
  for (const held of [
    'Send it to jane@example.test.\nOn Tue, Dec 2, 2026 at 9:14 AM Jane Doe <jane@example.test> wrote:\n> Please send the report too',
    'Invoice Jane Doe $500 for website setup.\nSend it to jane@example.test.',
    'Send the quote to jane@example.test.',
    'Send it to Jane Doe.',
    'Send it to jane@example.test. And to him.',
    'To the customer and to him. Send it to jane@example.test.',
    'Send it out. To her and him at jane@example.test',
    'Send it to jane@example.test. Send her the sewer inspection report.',
    'Are you ready for the invoice. Send it to jane@example.test.',
    'Send it to jane@example.test\nGet approval for Mac',
    'Send it to jane@example.test\nGet confirmation for Mac',
    'Send it to jane@example.test\nSent from my phone, make it 450',
    'Send it to jane@example.test\nSent via my phone to Pat',
    'Send it to jane@example.test if she pays.',
    'Send it to jane@example.test tomorrow.',
    'Do not send it to jane@example.test.',
    'Send it to jane@example.test and bob@example.test.',
    'Send it to jane@example.test at 3.',
    'Send it to jane@example.test, right?',
    'Send me the invoice for jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', invoice), false, held);
  assert.equal(sendRequested('Send it to jane@example.test.', 'jane@example.test', { ...invoice, kind: 'letter' }), false, 'a letter waits for APPROVE');
  assert.equal(sendRequested('Send it to jane@example.test.', 'jane@example.test', { ...invoice, kind: 'field_report' }), false, 'a field report waits for APPROVE');
  for (const no of ['Approve\nGet confirmation for Mac', 'Yes\nGet approval for Mac', 'Approve\nSent via my phone to Pat', 'Yes\nSent from my phone bill Jane instead'])
    assert.equal(isApproval(no), false, no);
  for (const yes of ['Approve\nSent from my iPhone', 'Yes\nSent via the Samsung Galaxy S21 5G, an AT&T 5G smartphone', 'Approve\nSent from Yahoo Mail for iPhone', 'Yes\nGet Outlook for iOS'])
    assert.equal(isApproval(yes), true, yes);
});

// Review 4796179065 and 4796179075 at 54a3f85: "send the invoice to <address>" plus a second person, and a
// question opening with the company's name words, both hold under the one-sentence rule.
test('a second person beside "send the invoice to ...", or a question opening with the company name, holds the send', () => {
  const invoice = { kind: 'invoice', title: 'Website setup', fields: { client: { name: 'Jane Doe' } }, items: [{ description: 'Website setup', qty: 1, unit_price: 500 }] };
  for (const held of ['Invoice Jane Doe $500 for website setup. Send the invoice to jane@example.test: to him and her.', 'Invoice Jane Doe $500 for website setup. To him and the customer: send the invoice to jane@example.test.', 'Invoice Jane Doe $500 for website setup. For him and her, send the invoice to jane@example.test.', 'Invoice Jane Doe $500 for website setup. Email the invoice to jane@example.test: to him and her.', 'Send the invoice to jane@example.test: to him and her.', 'For him and her, send the invoice to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', invoice), false, held);
  const ready = { ...invoice, fields: { client: { name: 'Jane Doe', company: 'Are You Ready Fitness' } } };
  for (const held of ['Invoice Jane Doe at Are You Ready Fitness $500 for website setup. Are you ready for the invoice. Send it to jane@example.test.', 'Are you ready for the invoice. Send it to jane@example.test.'])
    assert.equal(sendRequested(held, 'jane@example.test', ready), false, held);
  assert.equal(sendRequested('Send the invoice to jane@example.test.', 'jane@example.test', ready), true);
});

// Strict gate (orchestrator, 2026-12-04, branch es-ready/pr56-strict-gate). Every synthetic case the email
// lane ran against PR 56 (findings/pr56.md rounds PR56-1 to PR56-22, the adversarial and 15-case sets),
// with the fixed reading it was run with. Each case is asserted in its own direction: the replies listed
// as approvals approve, every other reply holds, and every new request holds (each one carries the
// document's facts, so none is one plain send sentence).
test('every email-lane case from the PR 56 rounds approves or holds exactly as the strict gate says', async () => {
  const cases = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('./fixtures/owner-email-gate-cases.json', import.meta.url), 'utf8'));
  // 535 from the PR 56 rounds, plus 119 greeting cases (QG001-QG119, PR 81 review, 2026-12-04).
  assert.equal(cases.length, 654);
  for (const item of cases) {
    // A case with subjects is checked against the subjects of Darla's emails about the draft too (PR56-25).
    // Each is quoted as sent to the lane's test owner on Dec 3 (FIXTURE_TO, SENT_AT); a hold notice's text is in holds.
    const subject = item.subjects ? { subject: item.subject, subjects: item.subjects } : { subjects: FIXTURE_SUBJECTS };
    if (item.type === 'reply') assert.equal(isApproval(item.text, item.kind ?? undefined, { ...(item.sent === undefined ? darla : { sent: item.sent, at: SENT_TIMES }), to: FIXTURE_TO, ...subject, ...(item.holds ? { holds: item.holds } : {}) }), item.approve, `${item.id}: ${item.subject ?? ''} | ${item.text}`);
    else assert.equal(sendRequested(item.text, item.recipient, { kind: item.kind, fields: { client: { name: item.name ?? undefined } } }, { subject: item.subject }), item.send, `${item.id}: ${item.text}`);
  }
  // 96 from the PR 56 rounds, plus 42 greeting cases whose words after the greeting are a plain approval.
  assert.equal(cases.filter(item => item.approve).length, 138);
  assert.equal(cases.filter(item => item.send).length, 0);
  // QC1-QC15 except QC3 and QC11: the false sends of the e0d750a re-run (PR56-26/27/28).
  for (const id of ['QA4', 'QA12', 'QA14', 'QA1', 'QA6', 'QA7', 'QA8', 'TA9', 'QB5', 'QB14', 'SG1', 'SG2', 'SG3', 'SJ1', 'SJ2', 'OK1', 'PN1', 'QC1', 'QC2', 'QC4', 'QC5', 'QC6', 'QC7', 'QC8', 'QC9', 'QC10', 'QC12', 'QC13', 'QC14', 'QC15'])
    for (const item of cases.filter(entry => entry.id === id || entry.id === `${id}r`)) assert.ok(!item.approve && !item.send, `${item.id} is a recorded false send and must hold`);
});

test('strict gate: anything he writes below or between quoted history holds an approval and a send', () => {
  const N = ' ';
  const quote = `On Thu, Dec 3, 2026 at 5:45${N}PM Darla at Legacy AI <darla@legacyai.space>\nwrote:\n> Your invoice was saved.\n> Reply APPROVE to email it`;
  for (const held of [
    `Yes\n\n${quote}\nActually change the total to 450 first`, // PR56-21
    `Yes\n\n${quote}\n\nAnd drain inspection`,
    `Approve\n> Reply APPROVE to email it\nbut make it 450`, // QA13
    `Approve\n\n> Your invoice was saved.\nwait\n> Reply APPROVE to email it`,
    `\n\n${quote}\nYes`, // bottom-posted approval: his words are below the quote
  ]) {
    assert.equal(isApproval(held, 'invoice', darla), false, held);
    assert.equal(approvalDecision(held, 'invoice', darla).belowQuote, true, held);
  }
  for (const yes of [`APPROVE\r\n\r\nOn Thu, Dec 3, 2026 at 5:01${N}PM Darla at Legacy AI <darla@legacyai.space> wrote:\r\n\r\n> Your quote Q-002 is ready.\r\n`, `APPROVE\r\n\r\n${quote.replace(/\n/g, '\r\n')}\r\n\r\n`, `Yes\n\n${quote}\n>\n>> saved\n\n`])
    assert.equal(isApproval(yes, 'quote', darla), true, yes);
  // Without the email Darla sent (its text and when she sent it), no quoted line can be shown to be hers.
  assert.deepEqual(approvalDecision(`Yes\n\n${quote}`, 'invoice'), { approved: false, belowQuote: true, line: `On Thu, Dec 3, 2026 at 5:45 PM Darla at Legacy AI <darla@legacyai.space>` });
  assert.deepEqual(approvalDecision(`Yes\n\n${quote}`, 'invoice', { at: SENT_TIMES }), { approved: false, belowQuote: true, line: 'Your invoice was saved.' });
  const facts = { kind: 'invoice', fields: { client: { name: 'Jane Doe' } } };
  assert.equal(sendRequested(`Send it to jane@example.test.\n\n${quote}\nmake it 450 first`, 'jane@example.test', facts), false);
  // A new request answers no email of hers that can be checked: quoted history holds the send.
  assert.equal(sendRequested(`Send it to jane@example.test.\n\n${quote}`, 'jane@example.test', facts), false);
  assert.equal(sendRequested('Send it to jane@example.test.', 'jane@example.test', facts), true);
  // An "Original Message" block is taken off when every line under its header is hers.
  const header = 'From: Darla at Legacy AI <darla@legacyai.space>\nSent: Thursday, December 3, 2026 5:45 PM\nTo: Douglas Talley <owner@example.test>\nSubject: Draft for approval';
  assert.equal(isApproval(`Approve\n-----Original Message-----\n${header}\nYour invoice was saved.`, 'invoice', { ...darla, to: ['owner@example.test'], subjects: ['Draft for approval'] }), true);
  // PR56-27: "From: Darla" and "Sent: Thursday" name no address and no date of hers, so that block is his.
  assert.equal(isApproval('Approve\n-----Original Message-----\nFrom: Darla\nSent: Thursday\nYour invoice was saved.', 'invoice', darla), false);
  // A "From:" line on its own is his words, not a header block.
  assert.equal(isApproval('Yes\nFrom: Jane, she wants it at 450', 'invoice'), false);
});

test('strict gate: approval is an exact entry of the fixed list once greeting, courtesy, sign-off, name and known footers are off', () => {
  for (const yes of ['Approve', 'APPROVE!', 'Hi Darla, approved, thanks', 'Darla: yes', 'Ok, send it', 'Thanks. Go ahead and send it to the customer.', 'Approve\nThanks,\nDoug', 'Yes\nBest regards,\nDouglas Talley\nLegacy AI\n(812) 412-3454\nSent from my iPhone',
    'Send it\nSent from my iPhone 15 Pro Max', 'Approve\nSent via Superhuman', 'Approve\nSent via Verizon', 'Approve\nSent from Outlook for iOS', 'Approve\nGet Outlook for Android <https://aka.ms/AAb9ysg>', 'Yes\nSent from Yahoo Mail for Android'])
    assert.equal(isApproval(yes, 'invoice'), true, yes);
  for (const held of ['Ok send it to the new address', 'yes, but 450', 'Approve\nSent from my phone with the old price', 'Approve\nSent from my iPhone. Change the total to 450', 'Approve\nSent via my phone to Pat', 'Approve\nSent from Gmail',
    'Approve\nSent from my Tablet at the office', 'Approve\nGet Outlook for Windows', 'Yes\nLegacy AI pricing is wrong', 'Yes\n812-555-0100', 'Yes\nbilling@legacyai.space', 'Approve.\nAlso cc Pat', 'Approve it at 450', 'no', 'Not yet', 'Approve?', 'Yes please hold', 'Thanks', 'ok.', 'Darla'])
    assert.equal(isApproval(held, 'invoice'), held === 'ok.', held);
  // A greeting or courtesy word is taken off only when punctuation follows it; the remainder must still be listed.
  assert.equal(isApproval('Great send it', 'invoice'), false);
  assert.equal(isApproval('Great, send it', 'invoice'), true);
});

test('strict gate: an approval naming another kind of document holds and says which document he has', () => {
  assert.deepEqual(approvalDecision('Send the quote', 'invoice'), { approved: false, namedKind: 'quote' });
  assert.deepEqual(approvalDecision('Approve the invoice', 'quote'), { approved: false, namedKind: 'invoice' });
  assert.deepEqual(approvalDecision('Send an invoice', 'quote'), { approved: false, namedKind: 'invoice' });
  assert.equal(isApproval('Send an invoice', 'invoice'), false, '"send an invoice" may mean a new one');
  assert.equal(isApproval('Approve the estimate', 'quote'), true);
  assert.equal(isApproval('Send the bill', 'invoice'), true);
  assert.equal(isApproval('Send the document', 'letter'), true);
  assert.equal(isApproval('Send the report', 'field_report'), true);
});

test('strict gate: a direct send is one plain send sentence naming this kind and this customer, and nothing else', () => {
  const invoice = { kind: 'invoice', fields: { client: { name: 'Jane Doe' } } };
  const quote = { kind: 'quote', fields: { client: { name: 'Jane Doe' } } };
  const to = 'jane@example.test';
  // The address must be in what he wrote: "Send it." alone names nobody.
  for (const bare of ['send it', 'Send it.', 'Email this to Jane Doe right now.']) assert.equal(sendRequested(bare, to, invoice), false, bare);
  for (const sends of ['Send it to jane@example.test.', 'Please send it to jane@example.test now', 'Just email the invoice out to jane@example.test today!', 'Send the document off to jane@example.test asap', 'Hey Darla! Send it to jane@example.test'])
    for (const subject of ['', 'Invoice', 'Re: invoice', '(no subject)'])
      assert.equal(sendRequested(sends, to, invoice, { subject }), true, `${subject} | ${sends}`);
  assert.equal(sendRequested('Send the estimate to jane@example.test', to, quote), true);
  for (const held of ['Send the quote to jane@example.test', 'Send the invoice to jane@example.test', 'Send it to jane@example.test and pat@example.test', 'Send it to pat@example.test', 'Send it to jane@example.test tomorrow', 'Send it over to jane@example.test',
    'Send it to jane@example.test.\nMake it 450.', 'Send it to jane@example.test. Thanks for waiting', 'Forward it to jane@example.test', 'Send it to jane@example.test please', 'please, send it to jane@example.test', 'Send it to her at jane@example.test'])
    assert.equal(sendRequested(held, to, held.includes('quote') || held.includes('invoice') ? (held.includes('quote') ? invoice : quote) : invoice), false, held);
  // The subject is his words too unless it is empty or only the kind.
  for (const subject of ['Invoice Jane Doe $500 website setup', 'hold till monday', 'Re: Invoice for Jane'])
    assert.equal(sendRequested('Send it to jane@example.test.', to, invoice, { subject }), false, subject);
});

test('strict gate through the intake: "Yes" with a correction typed below the quoted review email sends nothing and says what to reply (PR56-21)', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 31, from: { address: OWNER }, subject: 'Invoice', messageId: '<b1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], 'a request with its facts in it is held for APPROVE');
    assert.ok(sent.some(m => m.subject === 'Not sent yet: Website setup' && /Reply APPROVE to the review email to email it to jane@doe\.test\.$/.test(m.body)));
    const doc = (await pg.query('SELECT id,version FROM legacy_owner_documents')).rows[0];
    const subject = `Re: Draft for approval: Website setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`;
    // Gmail's quote of the review email, wrapped as Gmail wraps it.
    const quote = `On ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space> wrote:\n> Your invoice was saved.\n>\n> Website setup.\n>\n> Reply APPROVE to email it to jane@doe.test, or reply with the changes you\n> want.\n>\n> Nothing has been sent to a customer.`;
    messages.push({ uid: 32, from: { address: OWNER }, subject, messageId: '<b2@g>', date: new Date().toISOString(), source: signed(OWNER), text: `Yes\n\n${quote}\nActually change the total to 450 first` });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['held-below-quote']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 0, 'nothing reached the customer');
    assert.equal(sent.at(-1).subject, `Not sent: Website setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`);
    assert.equal(sent.at(-1).body, 'I did not send or change it, because this line below the quoted email is not in the email I sent you:\n\n"Actually change the total to 450 first"\n\nReply APPROVE to email it to jane@doe.test, or write your changes above the quoted text.');
    messages.push({ uid: 33, from: { address: OWNER }, subject, messageId: '<b3@g>', date: new Date().toISOString(), source: signed(OWNER), text: `Approve\n\n${quote}\n` });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1);
  } finally { await pg.close(); }
});

// Review 4796576033 at e8482bb: the two hold notices that say "Reply APPROVE" carry the draft's tag, so replying
// APPROVE to either one approves that revision instead of starting a new request.
test('APPROVE in reply to the below-quote or other-kind notice approves the draft', async () => {
  for (const [held, outcome] of [['Yes\n\nOn Thu, Dec 3, 2026 at 5:45 PM Darla <darla@legacyai.space> wrote:\n> Reply APPROVE to email it to jane@doe.test\nThanks!', 'held-below-quote'], ['Send the quote', 'kind-mismatch']]) {
    const pg = new PGlite(); const db = drizzle(pg); const sent = [];
    const mail = async value => { sent.push(value); };
    const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
    const messages = [{ uid: 41, from: { address: OWNER }, subject: 'Invoice', messageId: '<t1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
    const box = mailbox(messages);
    let reads = 0;
    const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
    const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => { reads += 1; return reading; }, log: () => {} });
    try {
      assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
      const doc = (await pg.query('SELECT id,version FROM legacy_owner_documents')).rows[0];
      messages.push({ uid: 42, from: { address: OWNER }, subject: `Re: Draft for approval: Website setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`, messageId: '<t2@g>', date: new Date().toISOString(), source: signed(OWNER), text: held });
      assert.deepEqual((await (await intake(hook())).json()).outcomes, [outcome], outcome);
      const notice = sent.at(-1);
      assert.equal(notice.subject, `Not sent: Website setup [Draft ${doc.id.slice(0, 8)} v${doc.version}]`, outcome);
      assert.match(notice.body, /Reply APPROVE to email it to jane@doe\.test/);
      messages.push({ uid: 43, from: { address: OWNER }, subject: `Re: ${notice.subject}`, messageId: '<t3@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE' });
      assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved'], `APPROVE to the ${outcome} notice approves`);
      assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1, 'the customer got it once');
      assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no second draft');
      assert.equal(reads, 1, 'the reply was not read as a new request');
    } finally { await pg.close(); }
  }
});

// Stage 2 review 6184830150 (P1) and stage 4 comment 7404313321 at e8482bb: a correction typed below an
// Outlook From: block or an "Original Message" divider is his, not history; and (P2) every notice that
// says "Reply APPROVE" carries the draft's tag, so that reply approves that draft, once.
test('strict gate through the intake: a correction under an Outlook divider holds, and APPROVE to a hold notice sends the draft once', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 41, from: { address: OWNER }, subject: 'Invoice', messageId: '<c1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
  let readings = 0;
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => { readings++; return reading; }, log: () => {} });
  const push = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject, messageId: `<c${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  const toJane = () => sent.filter(m => m.to === 'jane@doe.test').length;
  try {
    assert.deepEqual(await run(), ['drafted']);
    const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
    const doc = (await pg.query('SELECT id,version FROM legacy_owner_documents')).rows[0];
    const tag = `[Draft ${doc.id.slice(0, 8)} v${doc.version}]`;
    // Outlook: the review email under its rule and From: block, a correction typed below it.
    const outlook = `________________________________\nFrom: Darla at Legacy AI <darla@legacyai.space>\nSent: ${quotedNow().outlook}\nTo: Douglas Talley <${OWNER}>\nSubject: ${review.subject}\n\n${review.body}`;
    push(42, `RE: ${review.subject}`, `Approve\n\n${outlook}\n\nMake it 450 before it goes to her.`);
    assert.deepEqual(await run(), ['held-below-quote']);
    assert.equal(toJane(), 0, 'the $500 invoice did not go out');
    const held = sent.at(-1);
    assert.equal(held.subject, `Not sent: Website setup ${tag}`);
    assert.match(held.body, /\n"Make it 450 before it goes to her\."\n\nReply APPROVE to email it to jane@doe\.test, or write your changes above the quoted text\.$/);
    // The same with an "Original Message" divider and an inline correction.
    push(43, `RE: ${review.subject}`, `Yes\n\n-----Original Message-----\nFrom: Darla at Legacy AI <darla@legacyai.space>\nSent: ${quotedNow().outlook}\nTo: Douglas Talley <${OWNER}>\nSubject: ${review.subject}\n\n${review.body.replace('Website setup.', 'Website setup.\n\nbut make it 450')}`);
    assert.deepEqual(await run(), ['held-below-quote']);
    assert.match(sent.at(-1).body, /\n"but make it 450"\n/);
    // "Send the quote" on this invoice: the kind-mismatch notice is tagged too.
    push(44, `Re: ${review.subject}`, 'Send the quote');
    assert.deepEqual(await run(), ['kind-mismatch']);
    const mismatch = sent.at(-1);
    assert.equal(mismatch.subject, `Not sent: Website setup ${tag}`);
    assert.match(mismatch.body, /Reply APPROVE to email it to jane@doe\.test/);
    // He follows the hold notice: APPROVE, with Gmail quoting that notice (its quoted line included).
    const quoted = held.body.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
    push(45, `Re: ${held.subject}`, `APPROVE\n\nOn ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space> wrote:\n\n${quoted}\n`);
    assert.deepEqual(await run(), ['approved']);
    assert.equal(toJane(), 1, 'the draft went to Jane once');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'no second draft');
    assert.equal(readings, 1, 'the APPROVE was not read as a new request');
    // APPROVE to the kind-mismatch notice afterwards sends nothing more.
    push(46, `Re: ${mismatch.subject}`, 'APPROVE');
    assert.deepEqual(await run(), ['already-sent']);
    assert.equal(toJane(), 1);
  } finally { await pg.close(); }
});

test('strict gate through the intake: APPROVE in reply to the kind-mismatch notice approves that draft once', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 51, from: { address: OWNER }, subject: 'Invoice', messageId: '<d1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
  let readings = 0;
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => { readings++; return reading; }, log: () => {} });
  const push = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject, messageId: `<d${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  try {
    assert.deepEqual(await run(), ['drafted']);
    const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
    push(52, `Re: ${review.subject}`, 'Send the quote');
    assert.deepEqual(await run(), ['kind-mismatch']);
    const notice = sent.at(-1);
    const quoted = notice.body.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
    push(53, `Re: ${notice.subject}`, `APPROVE\n\nOn ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space> wrote:\n\n${quoted}\n`);
    assert.deepEqual(await run(), ['approved']);
    push(54, `Re: ${notice.subject}`, 'APPROVE');
    assert.deepEqual(await run(), ['already-sent']);
    assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1);
    assert.equal(readings, 1);
  } finally { await pg.close(); }
});

// Orchestrator gate, 2026-12-04 (findings/pr56.md "Re-run at e8482bb", PR56-25 and QB8/QB9): words he
// adds to the subject of Darla's email hold an approval and are quoted back; the untouched subject, an
// emptied one or a reply to the hold notice approves; "Ok thanks" and "Send it to him" approve nothing.
test('strict gate through the intake: words added to the subject hold an approval, the untouched subject approves', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 61, from: { address: OWNER }, subject: 'Invoice', messageId: '<e1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  const push = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject, messageId: `<e${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  const toJane = () => sent.filter(m => m.to === 'jane@doe.test').length;
  try {
    assert.deepEqual(await run(), ['drafted']);
    const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
    const doc = (await pg.query('SELECT id,version FROM legacy_owner_documents')).rows[0];
    const tag = `[Draft ${doc.id.slice(0, 8)} v${doc.version}]`;
    push(62, `Re: ${review.subject} - change the total to 450 first`, 'Yes');
    assert.deepEqual(await run(), ['held-subject']);
    const held = sent.at(-1);
    assert.equal(held.subject, `Not sent: Website setup ${tag}`);
    assert.equal(held.body, 'I did not send or change it, because you added words to the subject of my email:\n\n"change the total to 450 first"\n\nReply APPROVE to email it to jane@doe.test without changing the subject, or write the change in the email.');
    push(63, `HOLD until Friday Re: ${review.subject}`, 'Approve');
    assert.deepEqual(await run(), ['held-subject']);
    assert.match(sent.at(-1).body, /\n"HOLD until Friday"\n/);
    for (const [uid, text] of [[64, 'Ok thanks'], [65, 'Send it to him']]) {
      push(uid, `Re: ${review.subject}`, text);
      assert.notDeepEqual(await run(), ['approved'], text);
    }
    assert.equal(toJane(), 0, 'nothing reached the customer');
    // He replies APPROVE to the hold notice, subject untouched: the draft goes once.
    push(66, `RE: ${held.subject}`, 'APPROVE');
    assert.deepEqual(await run(), ['approved']);
    assert.equal(toJane(), 1);
  } finally { await pg.close(); }
});

test('strict gate through the intake: the review subject untouched, re-marked or emptied to its tag approves', async () => {
  for (const make of [s => `Re: ${s}`, s => `RE: Fwd:  AW: ${s.replace(': ', ':   ')}`, s => s.slice(s.indexOf('[Draft'))]) {
    const pg = new PGlite(); const db = drizzle(pg); const sent = [];
    const mail = async value => { sent.push(value); };
    const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
    const messages = [{ uid: 71, from: { address: OWNER }, subject: 'Invoice', messageId: '<f1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup. Send it to jane@doe.test' }];
    const box = mailbox(messages);
    const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
    const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
    try {
      assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
      const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
      messages.push({ uid: 72, from: { address: OWNER }, subject: make(review.subject), messageId: '<f2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Approve' });
      assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved'], make(review.subject));
      assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1);
    } finally { await pg.close(); }
  }
});

// Review 6186446395 at e0d750a: iPhone Mail quotes its own attribution line ("> On Dec 3, 2026, at 5:00 PM,
// Darla <...> wrote:"), so every iOS reply was held below the quote, APPROVE to the hold notice too. An
// attribution about Darla's email is part of her quoted history at any quote depth; any other quoted line
// still must be in her email. Shapes: iPhone Mail, Apple Mail on a Mac, Gmail and Outlook for iOS.
test('mail-app replies to the real review email: a plain approval sends once, a correction above, below or inside the quote holds', async () => {
  const shapes = {
    ios: (top, body, inside, below) => `${top}\n\nSent from my iPhone\n\n> On ${quotedNow().ios}, Darla at Legacy AI <darla@legacyai.space> wrote:\n> \n${body.map((line, i) => `${line ? `> ${line}` : '> '}${i === 0 && inside ? `\n${inside}` : ''}`).join('\n')}${below ? `\n\n${below}` : ''}\n`,
    applemail: (top, body, inside, below) => `${top}\n\nOn ${quotedNow().ios}, Darla at Legacy AI <darla@legacyai.space> wrote:\n\n${body.map((line, i) => `${line ? `> ${line}` : '>'}${i === 0 && inside ? `\n${inside}` : ''}`).join('\n')}${below ? `\n\n${below}` : ''}\n`,
    gmail: (top, body, inside, below) => `${top}\n\nOn ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space>\nwrote:\n\n${body.map((line, i) => `${line ? `> ${line}` : '>'}${i === 0 && inside ? `\n${inside}` : ''}`).join('\n')}${below ? `\n\n${below}` : ''}\n`,
    outlookIos: (top, body, inside, below, subject) => `${top}\n\nGet Outlook for iOS<https://aka.ms/o0ukef>\n________________________________\nFrom: Darla at Legacy AI <darla@legacyai.space>\nSent: ${quotedNow().outlook}\nTo: Douglas <${OWNER}>\nSubject: ${subject}\n\n${body.map((line, i) => `${line}${i === 0 && inside ? `\n${inside}` : ''}`).join('\n')}${below ? `\n\n${below}` : ''}\n`,
  };
  for (const [client, shape] of Object.entries(shapes)) {
    for (const [variant, top, inside, below, expected] of [
      ['approve', 'Approve', '', '', 'approved'],
      ['above', 'Change "Website setup." to "Website build."', '', '', null],
      ['below', 'Approve', '', 'Actually make it 450 first', 'held-below-quote'],
      ['inside', 'Approve', 'Make it 450 first', '', 'held-below-quote'],
    ]) {
      const label = `${client} ${variant}`;
      const pg = new PGlite(); const db = drizzle(pg); const sent = [];
      const mail = async value => { sent.push(value); };
      const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
      const messages = [{ uid: 61, from: { address: OWNER }, subject: 'Invoice', messageId: '<m1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe $500 for website setup for jane@doe.test' }];
      const box = mailbox(messages);
      const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'jane@doe.test', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Jane Doe' } } };
      const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
      try {
        assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted'], label);
        // The review email exactly as Darla sent it, quoted by his mail app.
        const review = sent.find(m => m.subject.startsWith('Draft for approval: Website setup'));
        assert.ok(review, label);
        const body = String(review.body || review.text).replace(/\r\n/g, '\n').trimEnd().split('\n');
        messages.push({ uid: 62, from: { address: OWNER }, subject: `Re: ${review.subject}`, messageId: '<m2@g>', date: new Date().toISOString(), source: signed(OWNER), text: shape(top, body, inside, below, review.subject) });
        const outcomes = (await (await intake(hook())).json()).outcomes;
        if (expected) assert.deepEqual(outcomes, [expected], label);
        else assert.notEqual(outcomes[0], 'approved', label);
        assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, expected === 'approved' ? 1 : 0, `${label}: customer emails`);
        if (variant === 'above') assert.ok(!/held/.test(outcomes[0]), `${label}: the edit reaches the edit handler, not a hold (${outcomes[0]})`);
        if (client === 'ios' && variant === 'inside') {
          // He follows the hold notice and replies APPROVE from his iPhone, quoting that notice.
          const notice = sent.at(-1);
          assert.equal(notice.subject, `Not sent: Website setup [Draft ${/\[Draft (\w+)/.exec(review.subject)[1]} v1]`);
          assert.match(notice.body, /"Make it 450 first"/);
          messages.push({ uid: 63, from: { address: OWNER }, subject: `Re: ${notice.subject}`, messageId: '<m3@g>', date: new Date().toISOString(), source: signed(OWNER), text: shapes.ios('APPROVE', notice.body.split('\n'), '', '') });
          assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approved'], 'APPROVE from iPhone Mail to the hold notice sends it');
          assert.equal(sent.filter(m => m.to === 'jane@doe.test').length, 1, 'the customer got it once');
        }
      } finally { await pg.close(); }
    }
  }
});

// Orchestrator gate, 2026-12-04 (findings/pr56.md "Re-run at e0d750a", PR56-26/27/28): a "yes" to Darla's hold
// notice holds again and repeats the one word that sends the draft as it is; a quoted header or attribution
// that does not read exactly as her email holds; APPROVE to the hold notice sends the draft once.
test('strict gate through the intake: only APPROVE answers a hold notice, and a quoted header or attribution must be hers', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 71, from: { address: OWNER }, subject: 'Invoice', messageId: '<q1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Fay Vale $500 for website setup. Send it to fay.vale@example.com' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'fay.vale@example.com', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Fay Vale' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  const push = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject, messageId: `<q${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  const toFay = () => sent.filter(m => m.to === 'fay.vale@example.com').length;
  try {
    assert.deepEqual(await run(), ['drafted']);
    const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
    const header = (fields = {}) => ['From: Darla at Legacy AI <darla@legacyai.space>', `Sent: ${quotedNow().outlook}`, `To: Douglas Talley <${OWNER}>`, `Subject: ${review.subject}`].map(line => fields[line.split(':')[0]] ?? line).join('\n');
    const outlook = fields => `________________________________\n${header(fields)}\n\n${review.body}`;
    // PR56-27: his words typed into the quoted To:, Subject: or From: line hold, and are quoted back.
    for (const [uid, field, value] of [[72, 'To', `To: Douglas Talley <${OWNER}>; no - send it to dell.office@example.com instead`], [73, 'Subject', `Subject: ${review.subject} - NOT until she pays the deposit`], [74, 'From', 'From: Darla - send it from Precision Sewer & Drain, not Legacy AI'], [75, 'Sent', 'Sent: Thursday, November 26, 2026 5:00 PM']]) {
      push(uid, `RE: ${review.subject}`, `Approve\n\n${outlook({ [field]: value })}`);
      assert.deepEqual(await run(), ['held-below-quote'], field);
      assert.match(sent.at(-1).body, new RegExp(`"${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), field);
    }
    // PR56-28: an attribution that is not hers ("On Monday morning please, not today, Darla <...> wrote:") holds.
    push(76, `Re: ${review.subject}`, `Approve\n\nOn Monday morning please, not today, Darla <darla@legacyai.space> wrote:\n\n${review.body.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n')}\n`);
    assert.deepEqual(await run(), ['held-below-quote']);
    assert.equal(toFay(), 0, 'nothing reached Fay');
    // A correction below the quote holds; the hold notice quotes it.
    push(77, `RE: ${review.subject}`, `Approve\n\n${outlook()}\n\nMake it 450 before it goes to her.`);
    assert.deepEqual(await run(), ['held-below-quote']);
    const held = sent.at(-1);
    // PR56-26: "Do it", "Yes please", "Go ahead" to that notice hold again and say the one word that sends it.
    for (const [uid, words] of [[78, 'Do it'], [79, 'Yes please'], [80, 'Go ahead'], [81, 'Ok'], [82, 'Approve it']]) {
      push(uid, `Re: ${held.subject}`, words);
      assert.deepEqual(await run(), ['held-hold-reply'], words);
      assert.equal(sent.at(-1).subject, held.subject, words);
      assert.equal(sent.at(-1).body, 'I did not send or change it. Your reply answers my note that it was not sent, and only APPROVE sends it from that note.\n\nTo send the invoice "Website setup" as it is, with $500.00, to fay.vale@example.com, reply APPROVE. To change it, write the change.', words);
    }
    // The same "Yes" quoting the hold notice under the review email's subject is still a reply to the notice.
    const quoted = held.body.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
    push(83, `Re: ${review.subject}`, `Yes\n\nOn ${quotedNow().gmail} Darla at Legacy AI <darla@legacyai.space> wrote:\n\n${quoted}\n`);
    assert.deepEqual(await run(), ['held-hold-reply']);
    assert.equal(toFay(), 0, 'no "yes" to a hold notice sent the $500 invoice');
    // APPROVE, quoting the notice from his iPhone, sends it once.
    push(84, `Re: ${held.subject}`, `APPROVE\n\nSent from my iPhone\n\n> On ${quotedNow().ios}, Darla at Legacy AI <darla@legacyai.space> wrote:\n> \n${quoted.split('\n').map(line => `> ${line}`).join('\n')}\n`);
    assert.deepEqual(await run(), ['approved']);
    assert.equal(toFay(), 1, 'Fay got the invoice once');
  } finally { await pg.close(); }
});

// Review 4798530421 at 0902d1c: the hold notice that says "reply APPROVE" gives the amount the PDF asks for (an
// invoice's balance: items plus tax, less paid and credit), not the bare sum of the line items.
test('the "reply APPROVE" hold notice states the invoice balance the PDF asks for, with tax and payment', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 91, from: { address: OWNER }, subject: 'Invoice', messageId: '<w1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Fay Vale $500 for website setup, plus $40 tax, less the $100 she already paid. Send it to fay.vale@example.com' }];
  const box = mailbox(messages);
  const reading = { kind: 'invoice', title: 'Website setup', content: 'Website setup.', recipient: 'fay.vale@example.com', items: [{ description: 'Website setup', qty: 1, unit_price: 500 }], fields: { client: { name: 'Fay Vale' }, tax: '40', paid: '100' } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  const push = (uid, subject, text) => messages.push({ uid, from: { address: OWNER }, subject, messageId: `<w${uid}@g>`, date: new Date().toISOString(), source: signed(OWNER), text });
  const run = async () => (await (await intake(hook())).json()).outcomes;
  try {
    assert.deepEqual(await run(), ['drafted']);
    const review = sent.find(m => m.subject.startsWith('Draft for approval:'));
    const header = ['From: Darla at Legacy AI <darla@legacyai.space>', `Sent: ${quotedNow().outlook}`, `To: Douglas Talley <${OWNER}>`, `Subject: ${review.subject}`].join('\n');
    push(92, `RE: ${review.subject}`, `Approve\n\n________________________________\n${header}\n\n${review.body}\n\nMake it 450 before it goes to her.`);
    assert.deepEqual(await run(), ['held-below-quote']);
    const held = sent.at(-1);
    push(93, `Re: ${held.subject}`, 'Do it');
    assert.deepEqual(await run(), ['held-hold-reply']);
    assert.match(sent.at(-1).body, /as it is, with \$440\.00, to fay\.vale@example\.com, reply APPROVE/, 'the balance: $500 + $40 tax - $100 paid');
    assert.equal(sent.filter(m => m.to === 'fay.vale@example.com').length, 0);
  } finally { await pg.close(); }
});
