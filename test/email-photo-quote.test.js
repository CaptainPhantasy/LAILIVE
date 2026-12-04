import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, asksForPhotoQuote } from '../lib/owner-email-intake.js';
import { createQuotePhotoHandler } from '../lib/quote-photo.js';
import { imageAttachments } from '../lib/email-attachments.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// A job photo emailed to Darla with "quote this" starts the Quote-From-Photo tool.
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const OWNER = OWNER_ADDRESSES[1];
const head = `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${OWNER.split('@')[1]} header.s=20230601;\r\n dmarc=pass (p=NONE) header.from=${OWNER.split('@')[1]}\r\nFrom: Douglas <${OWNER}>\r\nSubject: x`;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 7), Buffer.from([0xff, 0xd9])]).toString('base64');
const wrap = text => text.replace(/(.{76})/g, '$1\r\n');
const photoPart = (name = 'fence.jpg', data = JPEG) => `Content-Type: image/jpeg; name="${name}"\r\nContent-Disposition: attachment;\r\n filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(data)}`;
const applePart = name => `Content-Type: image/jpeg;\r\n\tname=${name}\r\nContent-Disposition: inline;\r\n\tfilename=${name}\r\nContent-Transfer-Encoding: base64\r\nContent-Id: <ABCD-1234@home>\r\nX-Apple-Part-Url: ABCD-1234\r\n\r\n${wrap(JPEG)}`;
const mime = parts => `${head}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n${parts.map(part => `--b1\r\n${part}\r\n`).join('')}--b1--\r\n`;
const plain = text => `Content-Type: text/plain; charset=utf-8\r\n\r\n${text}`;

function mailbox(messages) {
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(item => item.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
  return { fetchImpl };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{}' });
const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
const email = (uid, subject, text, parts, extra = {}) => ({ uid, from: { address: OWNER }, subject, messageId: `<pq${uid}@g>`, date: new Date().toISOString(), text, source: mime([plain(text), ...parts]), ...extra });
function world(messages, { describePhoto, mailDown = () => false, extract } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const readings = [];
  const mail = async value => { if (mailDown(value)) throw new Error('Resend 503'); sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages).fetchImpl, describePhoto, log: () => {}, extract: async text => { readings.push(text); if (extract) return extract(text); throw Object.assign(new Error('the reading model is not expected here'), { name: 'ZodError' }); } });
  const run = async request => (await (await intake(request || hook())).json()).outcomes;
  const drafts = async () => (await pg.query('SELECT id, filename, mime, note, description, customer_email, status, length(photo) AS size FROM legacy_quote_photos')).rows;
  return { pg, sent, readings, run, drafts };
}

test('the photos he attached are found; a signature logo and pasted header text are not', () => {
  assert.deepEqual(imageAttachments(mime([plain('see pic'), photoPart()])).map(p => [p.filename, p.mime, p.base64 === JPEG]), [['fence.jpg', 'image/jpeg', true]]);
  assert.deepEqual(imageAttachments(mime([plain('see pic'), applePart('IMG_2041.jpeg')])).map(p => p.filename), ['IMG_2041.jpeg'], 'Apple Mail marks an attached photo inline with a file name');
  const logo = mime(['Content-Type: text/html\r\n\r\n<p>hi</p><img src="cid:ABCD-1234@home">', applePart('logo.jpeg')]);
  assert.deepEqual(imageAttachments(logo), [], 'a picture the message itself shows is not a job photo');
  assert.deepEqual(imageAttachments(mime([plain('what is this?\r\nContent-Type: image/jpeg; name="x.jpg"\r\nContent-Disposition: attachment; filename="x.jpg"')])), []);
  assert.deepEqual(imageAttachments(mime([plain('hi'), 'Content-Type: image/jpeg; name="empty.jpg"\r\nContent-Disposition: attachment; filename="empty.jpg"\r\nContent-Transfer-Encoding: base64\r\n\r\n'])), [], 'an image part with no data is not a photo');
  assert.deepEqual(imageAttachments(mime([plain('hi'), 'Content-Type: application/pdf; name="plan.pdf"\r\nContent-Disposition: attachment; filename="plan.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA'])), [], 'a PDF is not a photo');
});

test('only words that ask for a quote or a price start a photo quote', () => {
  for (const text of ['quote this', 'price this out for the Millers', 'how much for this fence', 'need an estimate on the gate', 'what would we charge for this']) assert.equal(asksForPhotoQuote(text), true, text);
  for (const text of ['see pic', 'invoice this, 400, see pic', 'write a letter about the quote', 'field report, photo attached', 'fyi']) assert.equal(asksForPhotoQuote(text), false, text);
});

test('a job photo emailed with "quote this" becomes a photo quote draft, once, and nothing reaches a customer', async () => {
  const messages = [email(71, 'fence', 'quote this, its the fence at the Miller place. customer is ray@miller.test', [photoPart()])];
  const w = world(messages);
  try {
    assert.deepEqual(await w.run(), ['photo-quote-undescribed'], 'no vision model here: the draft is made without a description');
    const [draft] = await w.drafts();
    assert.equal(draft.filename, 'fence.jpg'); assert.equal(draft.mime, 'image/jpeg'); assert.equal(draft.status, 'draft');
    assert.equal(Number(draft.size), JPEG.length, 'the whole photo is stored');
    assert.equal(draft.note, 'quote this, its the fence at the Miller place. customer is ray@miller.test');
    assert.equal(draft.customer_email, 'ray@miller.test', 'the customer address he wrote is carried to the draft');
    assert.equal(draft.description, '');
    const notices = w.sent.filter(m => m.subject === 'Photo quote draft: fence.jpg');
    assert.deepEqual(notices.map(m => m.to).sort(), [...OWNER_ADDRESSES].sort(), 'he gets the draft link');
    assert.match(notices[0].body, /No description was generated\.[\s\S]*Open the draft:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/quote-photo\?token=[\s\S]*Nothing was sent to a customer\./);
    assert.equal(w.readings.length, 0, 'the photo quote does not depend on the reading model');
    assert.equal(w.sent.filter(m => [].concat(m.to).includes('ray@miller.test')).length, 0);
    assert.equal((await w.pg.query("SELECT to_regclass('legacy_owner_documents') AS t")).rows[0].t, null, 'no ordinary draft was made beside it');
    // The link in his email opens the tool's own pricing page for this photo.
    const tool = createQuotePhotoHandler({ getDb: () => drizzle(w.pg), mail: async () => {}, env });
    const page = await tool(new Request(/https:\/\/\S+/.exec(notices[0].body)[0]));
    assert.equal(page.status, 200); assert.match(await page.text(), /Photo quote draft[\s\S]*its the fence at the Miller place/);
    // The same message delivered again (a new uid) makes no second draft and no second email.
    messages.push({ ...messages[0], uid: 72 });
    assert.deepEqual(await w.run(), ['photo-quote-repeat']);
    assert.equal((await w.drafts()).length, 1); assert.equal(w.sent.filter(m => m.subject.startsWith('Photo quote draft')).length, 2);
  } finally { await w.pg.close(); }
});

test('with the vision model on, the draft carries what the photo shows; an iPhone photo works the same', async () => {
  const seen = [];
  const w = world([email(73, 'price this out for the Halls', '', [applePart('IMG_2041.jpeg')])], { describePhoto: async input => { seen.push(input); return 'A wooden gate hangs off its top hinge. The latch post leans.'; } });
  try {
    assert.deepEqual(await w.run(), ['photo-quote'], 'the subject alone can ask; the photo arrived marked inline');
    const [draft] = await w.drafts();
    assert.equal(draft.filename, 'IMG_2041.jpeg'); assert.equal(draft.note, 'price this out for the Halls');
    assert.equal(draft.description, 'A wooden gate hangs off its top hinge. The latch post leans.');
    assert.equal(seen[0].mime, 'image/jpeg'); assert.equal(seen[0].base64, JPEG);
    assert.match(w.sent.find(m => m.subject === 'Photo quote draft: IMG_2041.jpeg').body, /Visible conditions:\nA wooden gate hangs off its top hinge/);
  } finally { await w.pg.close(); }
});

test('a photo on an email that asks for something else is not a photo quote', async () => {
  const w = world([
    email(74, 'invoice', 'invoice Mark Rivera at Rivera Plumbing, drain page 400, mark@rivera.test, pic of the finished page attached', [photoPart('page.jpg')]),
    email(75, 'fyi', 'look at this mess', [photoPart('mess.jpg')]),
  ], { extract: async text => /invoice Mark/.test(text) ? { kind: 'invoice', title: 'Drain page', content: 'A new drain services page.', recipient: 'mark@rivera.test', items: [{ description: 'Drain page', qty: 1, unit_price: 400 }], fields: { client: { name: 'Mark Rivera', company: 'Rivera Plumbing' } } } : { kind: 'nonsense' } });
  try {
    assert.deepEqual(await w.run(), ['drafted', 'unreadable']);
    assert.equal((await w.pg.query("SELECT to_regclass('legacy_quote_photos') AS t")).rows[0].t === null || (await w.drafts()).length === 0, true);
    assert.equal(w.readings.length >= 2, true, 'both went to the ordinary reading');
  } finally { await w.pg.close(); }
});

test('a photo the tool cannot take is refused in words he can act on', async () => {
  const big = Buffer.alloc(2600000, 1).toString('base64');
  const messages = [email(76, 'quote this', 'quote this deck', [photoPart('deck.jpg', big)]), email(77, 'quote this', 'quote this', ['Content-Type: image/heic; name="IMG_1.HEIC"\r\nContent-Disposition: attachment; filename="IMG_1.HEIC"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + wrap(JPEG)])];
  const w = world(messages);
  try {
    assert.deepEqual(await w.run(), ['photo-quote-refused', 'photo-quote-refused']);
    const told = w.sent.filter(m => m.subject.startsWith('Photo quote not started'));
    assert.equal(told.length, 2);
    assert.match(told[0].body, /deck\.jpg[\s\S]*2\.5 MB or smaller[\s\S]*Nothing was saved or sent/);
    assert.match(told[1].body, /IMG_1\.HEIC[\s\S]*Use a JPEG, PNG, or WebP photo/);
    assert.match(told[0].body, /Medium or Large/); assert.doesNotMatch(told[1].body, /Medium or Large/, 'the size advice is given only for a size problem');
    assert.equal((await w.drafts()).length, 0);
    // The refused message delivered again says nothing more.
    messages.push({ ...messages[0], uid: 80 });
    assert.deepEqual(await w.run(), ['photo-quote-repeat']);
    assert.equal(w.sent.filter(m => m.subject.startsWith('Photo quote not started')).length, 2);
  } finally { await w.pg.close(); }
});

test('if the draft link could not be emailed, the retry sends it and makes no second draft', async () => {
  let down = true;
  const w = world([email(78, 'quote', 'quote this fence', [photoPart()])], { mailDown: () => down });
  try {
    assert.deepEqual(await w.run(), ['retry'], 'the email is not closed while he has not been told');
    assert.equal(w.sent.length, 0); assert.equal((await w.drafts()).length, 1);
    down = false;
    await w.pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'");
    assert.deepEqual(await w.run(sweep()), ['photo-quote-undescribed']);
    assert.equal((await w.drafts()).length, 1, 'still one draft');
    const link = w.sent.filter(m => m.subject === 'Photo quote draft: fence.jpg');
    assert.equal(link.length, 1); assert.match(link[0].body, /Open the draft:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/quote-photo\?token=/);
  } finally { await w.pg.close(); }
});

test('two photos: the first starts the quote and he is told the other was not used', async () => {
  const w = world([email(79, 'quote these', 'quote this', [photoPart('front.jpg'), photoPart('back.jpg')])]);
  try {
    assert.deepEqual(await w.run(), ['photo-quote-undescribed']);
    assert.deepEqual((await w.drafts()).map(d => d.filename), ['front.jpg']);
    assert.match(w.sent.find(m => m.subject.startsWith('Photo quote: one photo used')).body, /had 2 photos[\s\S]*front\.jpg[\s\S]*back\.jpg/);
  } finally { await w.pg.close(); }
});
