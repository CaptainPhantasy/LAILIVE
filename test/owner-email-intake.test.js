import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, senderAuthenticated, isApproval, groundRequest } from '../lib/owner-email-intake.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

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
