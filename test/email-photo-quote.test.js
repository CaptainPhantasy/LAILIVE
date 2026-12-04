import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, asksForPhotoQuote, customerAddress } from '../lib/owner-email-intake.js';
import { createQuotePhotoHandler } from '../lib/quote-photo.js';
import { createAdminTenantsHandler } from '../lib/platform-admin.js';
import { imageAttachments } from '../lib/email-attachments.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// A job photo emailed to Darla with "quote this" starts the Quote-From-Photo tool.
const base = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const BUILT_IN = OWNER_ADDRESSES[1];
const head = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=s1;\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: Owner <${from}>\r\nSubject: x`;
const jpeg = bytes => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(bytes, 7), Buffer.from([0xff, 0xd9])]).toString('base64');
const JPEG = jpeg(600), PHONE_JPEG = jpeg(40000);
const wrap = text => text.replace(/(.{76})/g, '$1\r\n');
const photoPart = (name = 'fence.jpg', data = JPEG) => `Content-Type: image/jpeg; name="${name}"\r\nContent-Disposition: attachment;\r\n filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(data)}`;
const applePart = (name, data = JPEG, cid = 'ABCD-1234@home') => `Content-Type: image/jpeg;\r\n\tname=${name}\r\nContent-Disposition: inline;\r\n\tfilename=${name}\r\nContent-Transfer-Encoding: base64\r\nContent-Id: <${cid}>\r\nX-Apple-Part-Url: ${cid}\r\n\r\n${wrap(data)}`;
const mime = (parts, from = BUILT_IN) => `${head(from)}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n${parts.map(part => `--b1\r\n${part}\r\n`).join('')}--b1--\r\n`;
const plain = text => `Content-Type: text/plain; charset=utf-8\r\n\r\n${text}`;
const htmlPart = html => `Content-Type: text/html; charset=utf-8\r\n\r\n${html}`;

function mailbox(messages) {
  return async url => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(item => item.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{}' });
const sweep = () => new Request('https://legacyai.space/api/frontdesk/intake', { headers: { Authorization: 'Bearer cron-secret' } });
const email = (uid, subject, text, parts, extra = {}) => ({ uid, from: { address: extra.from || BUILT_IN }, subject, messageId: `<pq${uid}@g>`, date: new Date().toISOString(), text, source: mime([plain(text), ...parts], extra.from || BUILT_IN), ...extra });
async function world(messages, { describePhoto, mailDown = () => false, extract, tenant, failStatement } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const readings = [];
  const env = { ...base, ...(tenant ? { TENANT_SLUG: tenant.slug } : {}) };
  if (tenant) {
    const tenants = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({}), env });
    const record = { slug: tenant.slug, status: 'ready', company: { name: 'Brown County Lawn Care', domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: tenant.owner, notificationEmails: [tenant.owner], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, services: { enabled: ['receptionist'] }, readiness: { record: true, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } };
    const saved = await tenants(new Request('https://x/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record }) }));
    assert.equal(saved.status < 300, true, await saved.clone().text());
  }
  // failStatement: { match, times } makes that many statements containing the text fail.
  const fail = failStatement ? { ...failStatement, hits: 0 } : null;
  const getDb = () => fail ? new Proxy(db, { get: (target, key) => key === 'execute' ? async query => { if (fail.times > 0 && fail.match.test(JSON.stringify(query))) { fail.times--; fail.hits++; throw new Error('connection terminated'); } return target.execute(query); } : Reflect.get(target, key) }) : db;
  const mail = async value => { if (mailDown(value)) throw new Error('Resend 503'); sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb, env, mail });
  const intake = createOwnerEmailIntake({ getDb, documents, mail, env, fetchImpl: mailbox(messages), describePhoto, log: () => {}, extract: async text => { readings.push(text); if (extract) return extract(text); throw Object.assign(new Error('the reading model is not expected here'), { name: 'ZodError' }); } });
  const run = async request => (await (await intake(request || hook())).json()).outcomes;
  const drafts = async () => (await pg.query("SELECT to_regclass('legacy_quote_photos') AS t")).rows[0].t ? (await pg.query('SELECT id, filename, mime, note, description, customer_email, status, length(photo) AS size FROM legacy_quote_photos')).rows : [];
  const due = () => pg.query("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'; UPDATE legacy_owner_photo_quote_runs SET notice_claimed_at = now() - interval '10 minutes' WHERE notice_claimed_at IS NOT NULL").catch(() => pg.exec("UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes'; UPDATE legacy_owner_photo_quote_runs SET notice_claimed_at = now() - interval '10 minutes' WHERE notice_claimed_at IS NOT NULL"));
  const links = () => sent.filter(m => m.subject.startsWith('Photo quote draft'));
  return { pg, env, sent, readings, run, drafts, due, links, fail };
}

test('the photos he attached are found; a signature logo and pasted header text are not', () => {
  assert.deepEqual(imageAttachments(mime([plain('see pic'), photoPart()])).map(p => [p.filename, p.mime, p.base64 === JPEG]), [['fence.jpg', 'image/jpeg', true]]);
  assert.deepEqual(imageAttachments(mime([plain('see pic'), applePart('IMG_2041.jpeg')])).map(p => p.filename), ['IMG_2041.jpeg'], 'Apple Mail marks an attached photo inline with a file name');
  // Apple Mail also shows the attached photo in the HTML body by its Content-ID. It is still his photo.
  const shown = mime([htmlPart('<p>Please quote this fence</p><img src="cid:ABCD-1234@home">'), applePart('IMG_2041.jpeg', PHONE_JPEG)]);
  assert.deepEqual(imageAttachments(shown).map(p => p.filename), ['IMG_2041.jpeg'], 'a phone photo the message renders is the job photo');
  // A signature logo is rendered the same way; it is small, or not a camera format.
  const logo = mime([htmlPart('<p>hi</p><img src="cid:ABCD-1234@home">'), applePart('logo.jpeg', jpeg(6000))]);
  assert.deepEqual(imageAttachments(logo), [], 'a small rendered image is a logo');
  const png = mime([htmlPart('<p>hi</p><img src="cid:LOGO-1@sig">'), `Content-Type: image/png; name="logo.png"\r\nContent-Disposition: inline; filename="logo.png"\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <LOGO-1@sig>\r\n\r\n${wrap(jpeg(60000))}`]);
  assert.deepEqual(imageAttachments(png), [], 'a rendered PNG is a logo whatever its size');
  const both = mime([htmlPart('<img src="cid:PHOTO-1@home"><p>Doug</p><img src="cid:LOGO-1@sig">'), applePart('IMG_7.jpeg', PHONE_JPEG, 'PHOTO-1@home'), applePart('sig.jpeg', jpeg(3000), 'LOGO-1@sig')]);
  assert.deepEqual(imageAttachments(both).map(p => p.filename), ['IMG_7.jpeg'], 'the photo is kept and the logo beside it is not');
  assert.deepEqual(imageAttachments(mime([plain('what is this?\r\nContent-Type: image/jpeg; name="x.jpg"\r\nContent-Disposition: attachment; filename="x.jpg"')])), []);
  assert.deepEqual(imageAttachments(mime([plain('hi'), 'Content-Type: image/jpeg; name="empty.jpg"\r\nContent-Disposition: attachment; filename="empty.jpg"\r\nContent-Transfer-Encoding: base64\r\n\r\n'])), [], 'an image part with no data is not a photo');
  assert.deepEqual(imageAttachments(mime([plain('hi'), 'Content-Type: application/pdf; name="plan.pdf"\r\nContent-Disposition: attachment; filename="plan.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA'])), [], 'a PDF is not a photo');
});

const REQUESTS = ['quote this', 'price this out for the Millers', 'how much for this fence', 'how much to fix this', 'need an estimate on the gate', 'what would we charge for this', 'how much would we charge to redo this', 'can you get me a price on this', 'a price on this fence please', 'quote please', 'quote for the Millers', 'estimate the gate repair', 'please price out the deck'];
// Emails that mention a price or a quote without asking Darla to price the pictured work.
const NOT_REQUESTS = [
  ['a question about past billing', 'How much did we bill the Hendersons last month?'],
  ['a question about what is owed', 'How much do we still owe the lumber yard? Picture of their statement attached.'],
  ['a complaint about a price', 'Dana Miller is unhappy about the price on the fence. Photo of the finished work attached so you have it.'],
  ['a remark about an old price', 'The price for the Miller job was too low, see photo'],
  ['a reminder to bid', 'remind me to bid on the school job, site photo attached'],
  ['a status update on a quote', 'FYI, the customer already accepted our quote. Here is the finished fence'],
  ['an instruction to send a quote', 'send the quote to greg@example.com, pic attached'],
  ['a sentence where the words only sit together', 'at that price this job loses money, see the photo'],
  ['a reference to an existing price', 'tell Dana we can do it for the price on that quote'],
];
test('only a request to price the pictured work starts a photo quote', () => {
  for (const text of REQUESTS) assert.equal(asksForPhotoQuote(text), true, text);
  for (const [, text] of NOT_REQUESTS) assert.equal(asksForPhotoQuote(text), false, text);
  for (const text of ['see pic', 'invoice this, 400, see pic', 'write a letter about the quote', 'field report, photo attached', 'fyi', 'she signed the estimate, photo of the finished gate', 'what did we charge the Hendersons', 'how much is the lumber yard charging us now']) assert.equal(asksForPhotoQuote(text), false, text);
});

// Each of these, with a real-sized JPEG on the email, must reach the ordinary reading as it does on main.
for (const [what, text] of NOT_REQUESTS) {
  test(`${what} with a photo attached goes to the ordinary reading, not a photo quote: "${text.slice(0, 48)}"`, async () => {
    const w = await world([email(90, 'question', text, [photoPart('IMG_3001.jpeg', PHONE_JPEG)])], { extract: async () => ({ kind: 'nonsense' }) });
    try {
      assert.deepEqual(await w.run(), ['unreadable'], 'handled by the ordinary path (this stand-in reading is not usable, which is beside the point)');
      assert.equal(w.readings.length >= 1, true, 'his words reached the reading');
      assert.match(w.readings[0], new RegExp(text.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.equal((await w.drafts()).length, 0, 'no photo quote draft');
      assert.equal(w.links().length, 0);
    } finally { await w.pg.close(); }
  });
}

test('a question with only a JPEG banner in his signature is read as the question it is', async () => {
  // No attachment: the only image is a 125 KB banner the signature shows by its Content-ID.
  const banner = jpeg(125000);
  for (const name of ['signature-banner.jpg', 'IMG_0001.jpg']) {
    const source = mime([htmlPart('<p>How much did we bill the Hendersons last month?</p><p>Doug</p><img src="cid:BANNER-1@sig">'), applePart(name, banner, 'BANNER-1@sig')]);
    const w = await world([email(91, 'hendersons', 'How much did we bill the Hendersons last month?', [], { source })], { extract: async () => ({ kind: 'nonsense' }) });
    try {
      assert.deepEqual(await w.run(), ['unreadable'], `${name}: the ordinary path`);
      assert.equal(w.readings.length >= 1, true, 'the question reached the reading');
      assert.equal((await w.drafts()).length, 0, 'no draft of his own banner');
    } finally { await w.pg.close(); }
  }
  // And a rendered image that names itself a banner is never taken for the job photo, even under a real request.
  assert.deepEqual(imageAttachments(mime([htmlPart('<p>quote this</p><img src="cid:BANNER-1@sig">'), applePart('signature-banner.jpg', banner, 'BANNER-1@sig')])), []);
});

test('the customer address is carried only when his words leave no doubt whose it is', () => {
  const own = [BUILT_IN, 'darla@legacyai.space'];
  assert.equal(customerAddress('Please quote this fence. The supplier is parts@supplier.test. The customer is jo@customer.test', own), 'jo@customer.test');
  assert.equal(customerAddress('quote this, customer: ray@miller.test', own), 'ray@miller.test');
  assert.equal(customerAddress('price this out for the Halls, hall@example.com', own), 'hall@example.com', 'the only address he wrote');
  assert.equal(customerAddress('quote this. cc bob@a.test and amy@b.test', own), '', 'two addresses and neither named as the customer');
  assert.equal(customerAddress(`quote this, reply to me at ${BUILT_IN}`, own), '', 'his own address is not the customer\'s');
  assert.equal(customerAddress('quote this', own), '');
});

test('a job photo emailed with "quote this" becomes one photo quote draft and one notice, and nothing reaches a customer', async () => {
  const messages = [email(71, 'fence', 'quote this, its the fence at the Miller place. customer is ray@miller.test', [photoPart()])];
  const w = await world(messages);
  try {
    assert.deepEqual(await w.run(), ['photo-quote-undescribed'], 'no vision model here: the draft is made without a description');
    const [draft] = await w.drafts();
    assert.equal(draft.filename, 'fence.jpg'); assert.equal(draft.mime, 'image/jpeg'); assert.equal(draft.status, 'draft');
    assert.equal(Number(draft.size), JPEG.length, 'the whole photo is stored');
    assert.equal(draft.note, 'quote this, its the fence at the Miller place. customer is ray@miller.test');
    assert.equal(draft.customer_email, 'ray@miller.test'); assert.equal(draft.description, '');
    assert.equal(w.links().length, 1, 'one notice, from one place');
    assert.deepEqual([].concat(w.links()[0].to).sort(), [...OWNER_ADDRESSES].sort());
    assert.match(w.links()[0].body, /No description was generated\.[\s\S]*Open the draft:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/quote-photo\?token=[\s\S]*Nothing was sent to a customer\./);
    assert.equal(w.sent.length, 1, 'the tool itself sent nothing');
    assert.equal(w.readings.length, 0, 'the photo quote does not depend on the reading model');
    assert.equal((await w.pg.query("SELECT to_regclass('legacy_owner_documents') AS t")).rows[0].t, null, 'no ordinary draft was made beside it');
    // The link opens the tool's own pricing page for this photo.
    const tool = createQuotePhotoHandler({ getDb: () => drizzle(w.pg), mail: async () => {}, env: w.env });
    const page = await tool(new Request(/https:\/\/\S+/.exec(w.links()[0].body)[0]));
    assert.equal(page.status, 200); assert.match(await page.text(), /Photo quote draft[\s\S]*its the fence at the Miller place/);
    // The same message delivered again (a new uid) makes no second draft and no second email.
    messages.push({ ...messages[0], uid: 72 });
    assert.deepEqual(await w.run(), ['photo-quote-repeat']);
    assert.equal((await w.drafts()).length, 1); assert.equal(w.sent.length, 1);
  } finally { await w.pg.close(); }
});

test('a company\'s photo quote notice goes to that company\'s owner, never to Legacy AI', async () => {
  const OWNER = 'greg@lawncare.example.test';
  const w = await world([email(73, 'quote this', 'quote this hedge job', [photoPart('hedge.jpg')], { from: OWNER })], { tenant: { slug: 'brown-county-lawn', owner: OWNER } });
  try {
    assert.deepEqual(await w.run(), ['photo-quote-undescribed']);
    assert.equal(w.links().length, 1);
    assert.deepEqual([].concat(w.links()[0].to), [OWNER], 'the note and the signed draft link went to the company\'s own owner');
    assert.equal(w.sent.filter(m => [].concat(m.to).some(to => OWNER_ADDRESSES.includes(to))).length, 0, 'nothing went to the built-in Legacy AI addresses');
    assert.equal((await w.pg.query('SELECT told FROM legacy_owner_photo_quote_runs')).rows[0].told, true, 'told means the company\'s owner was told');
  } finally { await w.pg.close(); }
});

test('with the vision model on, the draft carries what the photo shows; an iPhone photo shown in the message works the same', async () => {
  const seen = [];
  const source = mime([htmlPart('<p>price this out</p><img src="cid:ABCD-1234@home">'), applePart('IMG_2041.jpeg', PHONE_JPEG)]);
  const w = await world([email(74, 'price this out for the Halls', '', [], { source })], { describePhoto: async input => { seen.push(input); return 'A wooden gate hangs off its top hinge. The latch post leans.'; } });
  try {
    assert.deepEqual(await w.run(), ['photo-quote'], 'the subject alone can ask; the photo arrived inline and rendered');
    const [draft] = await w.drafts();
    assert.equal(draft.filename, 'IMG_2041.jpeg'); assert.equal(draft.note, 'price this out for the Halls');
    assert.equal(draft.description, 'A wooden gate hangs off its top hinge. The latch post leans.');
    assert.equal(seen.length, 1); assert.equal(seen[0].base64, PHONE_JPEG);
    assert.match(w.links()[0].body, /Visible conditions:\nA wooden gate hangs off its top hinge/);
  } finally { await w.pg.close(); }
});

test('a photo on an email that asks for something else, or only reports on a quote, is not a photo quote', async () => {
  const w = await world([
    email(75, 'invoice', 'invoice Mark Rivera at Rivera Plumbing, drain page 400, mark@rivera.test, pic of the finished page attached', [photoPart('page.jpg')]),
    email(76, 'fence done', 'FYI, the customer already accepted our quote. Here is the finished fence', [photoPart('done.jpg')]),
  ], { extract: async text => /invoice Mark/.test(text) ? { kind: 'invoice', title: 'Drain page', content: 'A new drain services page.', recipient: 'mark@rivera.test', items: [{ description: 'Drain page', qty: 1, unit_price: 400 }], fields: { client: { name: 'Mark Rivera', company: 'Rivera Plumbing' } } } : { kind: 'nonsense' } });
  try {
    assert.deepEqual(await w.run(), ['drafted', 'unreadable']);
    assert.equal((await w.drafts()).length, 0, 'no photo quote draft for either');
    assert.equal(w.readings.length >= 2, true, 'both went to the ordinary reading');
  } finally { await w.pg.close(); }
});

test('a photo the tool cannot take is refused in words he can act on, and the refusal waits until it is delivered', async () => {
  const big = Buffer.alloc(2600000, 1).toString('base64');
  const heic = 'Content-Type: image/heic; name="IMG_1.HEIC"\r\nContent-Disposition: attachment; filename="IMG_1.HEIC"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + wrap(JPEG);
  let down = true;
  const messages = [email(77, 'quote this', 'quote this deck', [photoPart('deck.jpg', big)]), email(78, 'quote this', 'quote this', [heic])];
  const w = await world(messages, { mailDown: () => down });
  try {
    // Outbound mail is failing: neither refusal is recorded as told.
    assert.deepEqual(await w.run(), ['retry', 'retry']);
    assert.equal(w.sent.length, 0);
    assert.deepEqual((await w.pg.query('SELECT told FROM legacy_owner_photo_quote_runs')).rows.map(row => row.told), [false, false]);
    down = false; await w.due();
    assert.deepEqual(await w.run(sweep()), ['photo-quote-refused', 'photo-quote-refused'], 'the sweep delivers them once mail is back');
    const told = w.sent.filter(m => m.subject.startsWith('Photo quote not started'));
    assert.equal(told.length, 2);
    assert.match(told[0].body, /deck\.jpg[\s\S]*2\.5 MB or smaller[\s\S]*Medium or Large[\s\S]*Nothing was saved or sent/);
    assert.match(told[1].body, /IMG_1\.HEIC[\s\S]*Use a JPEG, PNG, or WebP photo/); assert.doesNotMatch(told[1].body, /Medium or Large/);
    assert.equal((await w.drafts()).length, 0);
    // The refused message delivered again says nothing more.
    messages.push({ ...messages[0], uid: 79 });
    assert.deepEqual(await w.run(), ['photo-quote-repeat']);
    assert.equal(w.sent.filter(m => m.subject.startsWith('Photo quote not started')).length, 2);
  } finally { await w.pg.close(); }
});

test('if the draft link could not be emailed, the retry sends it once and makes no second draft', async () => {
  let down = true;
  const w = await world([email(80, 'quote', 'quote this fence', [photoPart()])], { mailDown: () => down });
  try {
    assert.deepEqual(await w.run(), ['retry'], 'the email is not closed while he has not been told');
    assert.equal(w.sent.length, 0); assert.equal((await w.drafts()).length, 1);
    down = false; await w.due();
    assert.deepEqual(await w.run(sweep()), ['photo-quote-undescribed']);
    assert.equal((await w.drafts()).length, 1, 'still one draft');
    assert.equal(w.links().length, 1, 'one notice in all, to everyone at once');
    assert.deepEqual([].concat(w.links()[0].to).sort(), [...OWNER_ADDRESSES].sort());
  } finally { await w.pg.close(); }
});

test('a run interrupted after the tool saved the draft finds that draft again instead of making another', async () => {
  // The write that records "he was told" fails once, after the draft was saved and its link sent.
  const w = await world([email(81, 'quote', 'quote this fence', [photoPart()])], { failStatement: { match: /SET told=true/, times: 1 } });
  try {
    assert.deepEqual(await w.run(), ['retry']);
    assert.equal(w.fail.hits, 1); assert.equal((await w.drafts()).length, 1);
    const first = (await w.drafts())[0].id;
    await w.due();
    assert.deepEqual(await w.run(sweep()), ['photo-quote-undescribed']);
    const after = await w.drafts();
    assert.equal(after.length, 1, 'no second draft');
    assert.equal(after[0].id, first, 'the same draft, named from the email\'s Message-ID');
    assert.ok(w.links().every(m => m.body.includes('/api/frontdesk/quote-photo?token=')));
  } finally { await w.pg.close(); }
});

test('two deliveries of one email handled at the same moment make one draft and one notice', async () => {
  const one = email(82, 'quote', 'quote this fence', [photoPart()]);
  const messages = [one, { ...one, uid: 83 }];
  const w = await world(messages, { describePhoto: async () => { await new Promise(resolve => setTimeout(resolve, 40)); return 'A fence.'; } });
  try {
    const [a, b] = await Promise.all([w.run(), w.run()]);
    assert.equal((await w.drafts()).length, 1, 'one draft');
    assert.equal(w.links().length, 1, 'one notice');
    await w.due();
    await w.run(sweep());
    assert.equal((await w.drafts()).length, 1); assert.equal(w.links().length, 1, 'still one notice after the leftover delivery is swept');
    assert.ok([...a, ...b].length >= 2);
  } finally { await w.pg.close(); }
});

test('two photos: the first starts the quote and the same notice says the other was not used', async () => {
  const w = await world([email(84, 'quote these', 'quote this', [photoPart('front.jpg'), photoPart('back.jpg')])]);
  try {
    assert.deepEqual(await w.run(), ['photo-quote-undescribed']);
    assert.deepEqual((await w.drafts()).map(d => d.filename), ['front.jpg']);
    assert.equal(w.sent.length, 1);
    assert.match(w.links()[0].body, /had 2 photos[\s\S]*front\.jpg[\s\S]*back\.jpg/);
  } finally { await w.pg.close(); }
});
