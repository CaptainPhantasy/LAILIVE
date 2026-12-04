import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, senderAuthenticated, isApproval, groundRequest, sendRequested, splitForwarded, attachmentNames, htmlToText } from '../lib/owner-email-intake.js';
import { canSendDraft } from '../lib/owner-documents.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';
import { applyPriceCorrection, mentionsPriceCorrection } from '../lib/owner-reply-edit.js';

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = 'douglastalley1977@gmail.com';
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
  assert.equal(isApproval('APPROVE\n\nOn Tue Douglas wrote:'), true);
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
    // Approving a revision that is no longer current is refused.
    messages.push({ uid: 12, from: { address: OWNER }, subject: `Re: Draft for approval: Receptionist setup [Draft ${row[0].id.slice(0, 8)} v7]`, messageId: '<a4@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['approve-failed']);
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test'));
    // Douglas replies APPROVE to the review notice; a long Re: Fwd: subject keeps its tag.
    messages.push({ uid: 10, from: { address: OWNER }, subject: `Re: Fwd: Re: ${'x'.repeat(190)} ${notices[0].subject}`, messageId: '<a2@mail.gmail.com>', date: new Date().toISOString(), source: signed(OWNER), text: 'APPROVE\n\nOn Tue, Dec 2 Douglas wrote:\n> Draft for approval' });
    const second = await (await intake(hook())).json();
    assert.deepEqual(second.outcomes, ['approved']);
    const customer = sent.find(m => m.to === 'pat@rivera.test');
    assert.ok(customer, 'the customer got the document');
    assert.match(customer.subject, /^Quote Q-/); assert.ok(customer.html && customer.attachment?.url);
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
    assert.ok(sent.some(m => m.subject === 'Sent: Receptionist setup' && /pat@rivera\.test/.test(m.body)));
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

// Rigid rule 1 (2026-12-03): any clear approval counts; a change, a question or a hold never does.
test('approval accepts any clear approval on the first line, and never a change, question or hold', () => {
  for (const yes of ['APPROVE', 'Approved.', 'yes', 'Yes!', 'yes send it', 'Looks good, send it', 'ok go ahead', 'OK, go ahead.', 'approved, thanks', 'Send to the customer', 'Send the invoice', 'Send it', 'send', 'Yep', 'LGTM', 'It’s good to go', 'Sounds good, send it out', 'Yes please',
    'Yes\n\nDouglas Talley\nLegacy AI\n(812) 412-3454\nSent from my iPhone', 'APPROVE\n\nOn Tue Douglas wrote:']) assert.equal(isApproval(yes), true, yes);
  for (const no of ['', 'no', 'No.', 'not yet', 'Hold', 'hold off', 'wait', 'Wait until Monday', "don't send", 'Don’t send it', 'do not send', 'send it?', 'Can you send it', 'Should I send it?', 'thanks', 'Thank you', 'great', 'ok but wait',
    'approve but change the price to 500', 'yes, change the date to Friday', 'Approve the $500 price', 'Send it after lunch', 'Send it to Pat', 'Yes send it to pat@rivera.test', 'Change "Monday" to "Tuesday"', 'yes\nbut change the price to 500', 'Yes\nWait until Monday', 'Looks good\nCan you add the tax?'])
    assert.equal(isApproval(no), false, no);
});

// Rigid rule 2 (2026-12-03): a request that says to send it is sent once drafted, with a copy to him.
test('a send request is aimed at an address in the same email and is held by any review wording', () => {
  const to = 'jane@doe.test';
  for (const yes of ['Invoice Jane Doe at Doe LLC for setup $500. Send this invoice to jane@doe.test.', 'Quote Jane, jane@doe.test, website $3,500, and send it to the customer.', 'Letter to Jane (jane@doe.test): thanks. Email it to Jane at jane@doe.test', 'Invoice jane@doe.test $40 and send it out'])
    assert.equal(sendRequested(yes, to), true, yes);
  for (const no of ['Send me a quote for Jane at jane@doe.test, website $3,500.', 'Quote Jane at jane@doe.test $500.', 'Invoice jane@doe.test $40. Send it to jane@doe.test but let me see it first.', "Invoice jane@doe.test $40. Don't send it yet.", 'Send this to jane@doe.test for my review', 'Email it to me. Jane is jane@doe.test', 'Invoice $40, send it to xjane@doe.test'])
    assert.equal(sendRequested(no, to), false, no);
  assert.equal(sendRequested('Send it to jane@doe.test', ''), false, 'no recipient, no send');
  assert.equal(sendRequested('Send it to the customer', 'other@doe.test'), false, 'the address must be in the same email');
});

test('an email that says to send the invoice sends it once drafted and emails him the copy; "send me" still waits for review', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 21, from: { address: OWNER }, subject: 'Invoice for Jane Doe', messageId: '<s1@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Invoice Jane Doe at Doe LLC for the receptionist setup, $640. Send this invoice to jane@doe.test.' }];
  const box = mailbox(messages);
  let reading = { kind: 'invoice', title: 'Receptionist setup', content: 'Receptionist setup for Doe LLC.', recipient: 'jane@doe.test', items: [{ description: 'Receptionist setup', qty: 1, unit_price: 640 }], fields: { client: { name: 'Jane Doe', company: 'Doe LLC' } } };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: box.fetchImpl, extract: async () => reading, log: () => {} });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['sent-on-request']);
    const customer = sent.filter(m => m.to === 'jane@doe.test');
    assert.equal(customer.length, 1, 'the customer got the invoice once');
    assert.match(customer[0].subject, /^Invoice INV-/); assert.ok(customer[0].attachment?.url);
    const copy = sent.find(m => m.subject.startsWith('Sent to jane@doe.test: Invoice INV-'));
    assert.ok(copy, 'he got a copy of exactly what went out'); assert.deepEqual(copy.to, OWNER_ADDRESSES);
    assert.equal(copy.html, customer[0].html); assert.equal(copy.attachment.url, customer[0].attachment.url);
    assert.match(copy.body, /^Your copy\. This was emailed to jane@doe\.test as your request asked\./);
    assert.ok(!sent.some(m => m.subject.startsWith('Draft for approval')), 'no review notice when he said to send it');
    assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
    // "Send me a quote" asks for a draft for him: review stays the default.
    reading = { kind: 'quote', title: 'Website refresh', content: 'A refresh of your website.', recipient: 'pat@rivera.test', items: [{ description: 'Website refresh', qty: 1, unit_price: 3500 }], fields: { client: { name: 'Pat Rivera' } } };
    messages.push({ uid: 22, from: { address: OWNER }, subject: 'Quote', messageId: '<s2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'Send me a quote for Pat Rivera, pat@rivera.test, website refresh $3,500.' });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['drafted']);
    assert.ok(!sent.some(m => m.to === 'pat@rivera.test'));
    assert.ok(sent.some(m => m.subject.startsWith('Draft for approval: Website refresh')));
  } finally { await pg.close(); }
});

test('a send request that cannot go out falls back to review with the reason, and APPROVE sends it later', async () => {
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
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['send-failed']);
    assert.ok(!sent.some(m => m.to === 'jane@doe.test'), 'nothing reached the customer');
    const doc = (await pg.query('SELECT id,status,version FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.status, 'draft');
    assert.ok(sent.some(m => m.subject.startsWith('Draft for approval: Setup') && /Reply APPROVE to email it to jane@doe\.test/.test(m.body)), 'the review email went out');
    assert.ok(sent.some(m => m.subject === 'Not sent yet: Setup' && /Stripe could not create the pay link/.test(m.body)));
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
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['sent-on-request'], 'his own send instruction still stands');
    assert.equal(seen[0] || '', '', 'the old thread is not passed on as a forwarded message');
    assert.equal(sent.filter(m => [].concat(m.to).includes('old@other.test')).length, 0);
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
