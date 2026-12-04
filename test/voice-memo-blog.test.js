import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, requestSchema, requestInstructions } from '../lib/owner-email-intake.js';
import { createVoiceMemoBlog, createMemoTranscriber, createMemoWriter, audioAttachments, unsaidFigures, slugFor, memoPostSchema } from '../lib/voice-memo.js';
import { renderBody } from '../lib/blog-pages.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Blog From A Voice Memo, end to end, with the two model steps (hearing the
// recording, writing it up) replaced by fixed outputs. No audio is decoded
// and no model is called anywhere in this file.

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' };
const OWNER = OWNER_ADDRESSES[0];
const B = 'Apple-Mail-7F3A';
const AUDIO = Buffer.from('not real audio, only bytes standing in for a recording '.repeat(40)).toString('base64').replace(/(.{76})/g, '$1\r\n');
const part = (headers, body) => `--${B}\r\n${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
const audioPart = (filename = 'New Recording 12.m4a', type = 'audio/x-m4a', data = AUDIO) => part([`Content-Type: ${type};\r\n\tname="${filename}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment;\r\n\tfilename="${filename}"`], data);
const raw = (from, subject, parts) => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: Owner <${from}>\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed;\r\n\tboundary="${B}"\r\n\r\n${parts.join('')}--${B}--\r\n`;
const textPart = text => part(['Content-Type: text/plain; charset=us-ascii', 'Content-Transfer-Encoding: 7bit'], text);
const memoMessage = (uid, { subject = 'New Recording 12', text = '', filename = 'New Recording 12.m4a', type = 'audio/x-m4a', data = AUDIO, from = OWNER } = {}) => ({ uid, from: { address: from }, subject, messageId: `<memo-${uid}@mail.test>`, date: new Date().toISOString(), source: raw(from, subject, [textPart(text), audioPart(filename, type, data)]), text });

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
  return { fetchImpl, messages };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });

const TRANSCRIPT = 'Okay so this is about the job on Maple Street this morning. Dana called because her water heater was leaking from the bottom. It was a forty gallon gas unit about twelve years old. The tank had rusted through so there was no fixing it. We drained it, hauled it out and put in a new forty gallon unit with a new shutoff valve and an expansion tank. If your heater is over ten years old, look at the bottom for rust once a year.';
const POST = {
  title: 'A leaking water heater on Maple Street',
  summary: 'A twelve year old water heater rusted through at the bottom. Here is what we found and what we put in.',
  body: 'Dana called us this morning because her water heater was leaking from the bottom.\n\n## What we found\n\nIt was a forty gallon gas unit about twelve years old. The tank had rusted through, so there was no fixing it.\n\n## What we did\n\nWe drained it, hauled it out and put in a new forty gallon unit with a new shutoff valve and an expansion tank.\n\nIf your heater is over ten years old, look at the bottom for rust once a year. Call us if you see any.',
  email: { subject: 'A water heater that rusted through', body: 'This week we replaced a twelve year old water heater that had rusted through at the bottom. If yours is over ten years old, look at the bottom for rust once a year.\n\nRead the full write-up:' },
  social: ['A leak at the bottom of a water heater usually means the tank has rusted through.', 'Twelve years is a good run for a gas water heater. This one was done.', 'New forty gallon unit, new shutoff valve, new expansion tank. Hot water the same day.', 'Homeowner tip: once a year, look at the bottom of your water heater for rust.', 'Water heater over ten years old? Call us and we will take a look.'],
};

async function setup({ messages = [], transcribe, write, extract, withMemo = true, extraEnv = {} } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async message => { sent.push(message); return true; };
  const calls = { hear: 0, write: 0, extract: [] };
  const useEnv = { ...env, ...extraEnv };
  const voiceMemo = createVoiceMemoBlog({ getDb: () => db, mail, env: useEnv, log: () => {},
    transcribe: transcribe || (async () => { calls.hear++; return { text: TRANSCRIPT, seconds: 61 }; }),
    write: write || (async () => { calls.write++; return POST; }) });
  const documents = createOwnerDocumentHandler({ getDb: () => db, env: useEnv, mail });
  const box = mailbox(messages);
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env: useEnv, fetchImpl: box.fetchImpl, log: () => {}, ...(withMemo ? { voiceMemo } : {}),
    extract: async (...args) => { calls.extract.push(args); if (!extract) throw new Error('the reading was not expected'); return extract(...args); } });
  const get = path => voiceMemo.site(new Request(`https://legacyai.space/api/blog${path}`));
  const reviewUrl = () => /https:\/\/legacyai\.space\/api\/frontdesk\/blog-post\?token=\S+/.exec(sent.find(m => /^Blog draft for approval/.test(m.subject)).body)[0];
  const act = async (fields) => {
    const url = new URL(reviewUrl());
    const page = await (await voiceMemo.review(new Request(url))).text();
    const version = /name="version" value="(\d+)"/.exec(page)[1];
    return voiceMemo.review(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: url.searchParams.get('token'), version, ...fields }) }));
  };
  return { pg, db, sent, calls, voiceMemo, intake, box, get, reviewUrl, act };
}

test('audio attachments: m4a, mp3 and wav are found by type or by name; nothing else is', () => {
  const found = audioAttachments(raw(OWNER, 'x', [
    textPart('hello'),
    audioPart('New Recording 12.m4a', 'audio/x-m4a'),
    audioPart('job.mp3', 'application/octet-stream'),
    audioPart('site walk.WAV', 'audio/wav'),
    audioPart('photo.jpg', 'image/jpeg'),
    audioPart('notes.pdf', 'application/octet-stream'),
    part(['Content-Type: audio/mpeg; name="plain.mp3"', 'Content-Transfer-Encoding: 7bit'], 'not base64'),
    audioPart('empty.m4a', 'audio/mp4', ''),
  ]));
  assert.deepEqual(found.map(a => [a.filename, a.format, a.mime]), [['New Recording 12.m4a', 'm4a', 'audio/mp4'], ['job.mp3', 'mp3', 'audio/mpeg'], ['site walk.WAV', 'wav', 'audio/wav']]);
  assert.equal(Buffer.from(found[0].base64, 'base64').toString().startsWith('not real audio'), true);
  assert.equal(found[0].bytes > 2000, true);
  assert.deepEqual(audioAttachments('Subject: x\r\n\r\nplain body with audio/mp4 written in it'), []);
});

test('figures the owner did not say are found; a slug is plain; the body is escaped', () => {
  assert.deepEqual(unsaidFigures({ ...POST, body: `${POST.body} It cost $1,850 and saves 30% on gas.` }, TRANSCRIPT), ['$1850', '30%']);
  assert.deepEqual(unsaidFigures(POST, TRANSCRIPT), []);
  assert.deepEqual(unsaidFigures({ ...POST, summary: 'We charged $900 for the job, start to finish, same day.' }, `${TRANSCRIPT} It was nine hundred dollars, $900.`), []);
  assert.equal(slugFor('A leaking water heater on Maple Street!'), 'a-leaking-water-heater-on-maple-street');
  assert.equal(slugFor('???'), 'post');
  const { html, headings } = renderBody('First <script>alert(1)</script>\n\n## What we "found"\n\nSecond & last');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.deepEqual(headings, [{ id: 'what-we-found', text: 'What we "found"' }]);
  assert.equal(memoPostSchema.safeParse({ ...POST, social: POST.social.slice(0, 4) }).success, false);
});

test('a memo shared from the phone becomes one draft and one review email; nothing is public', async () => {
  const s = await setup({ messages: [memoMessage(21, { text: 'Sent from my iPhone' })] });
  try {
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['voice-memo-drafted']);
    assert.equal(s.calls.hear, 1); assert.equal(s.calls.write, 1);
    assert.equal(s.calls.extract.length, 0, 'a memo with no words of his own is not sent to the reading');
    assert.equal(s.sent.length, 1);
    const notice = s.sent[0];
    assert.equal(notice.to, OWNER_ADDRESSES.length === 1 ? OWNER_ADDRESSES[0] : notice.to);
    assert.deepEqual([].concat(notice.to), OWNER_ADDRESSES);
    assert.match(notice.subject, /^Blog draft for approval: A leaking water heater on Maple Street \[Post [0-9a-f]{8} v1\]$/);
    assert.match(notice.body, /New Recording 12\.m4a/);
    assert.match(notice.body, /reply APPROVE to publish it as it is at https:\/\/legacyai\.space\/blog\/a-leaking-water-heater-on-maple-street/);
    assert.match(notice.body, /Nothing is published until you approve\./);
    assert.equal(notice.replyTo, 'darla@legacyai.space');
    const row = (await s.pg.query('SELECT status, version, transcript, social FROM legacy_blog_posts')).rows[0];
    assert.equal(row.status, 'draft'); assert.equal(row.transcript, TRANSCRIPT); assert.equal(row.social.length, 5);
    // Nothing public yet.
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 404);
    assert.match(await (await s.get('')).text(), /Nothing has been published here yet\./);
    assert.doesNotMatch(await (await s.get('?view=sitemap')).text(), /maple-street/);
    // The same email delivered again makes nothing new.
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, []);
    assert.equal(s.sent.length, 1);
    assert.equal((await s.pg.query('SELECT count(*)::int AS n FROM legacy_blog_posts')).rows[0].n, 1);
  } finally { await s.pg.close(); }
});

test('the review page shows the post, what he said, the email and five social posts; approve publishes his edit', async () => {
  const s = await setup({ messages: [memoMessage(22)] });
  try {
    await s.intake(hook());
    const page = await s.voiceMemo.review(new Request(s.reviewUrl()));
    assert.equal(page.status, 200);
    assert.match(page.headers.get('x-robots-tag'), /noindex/);
    const html = await page.text();
    assert.match(html, /Draft, not published/);
    assert.match(html, /Okay so this is about the job on Maple Street/);
    assert.match(html, /A water heater that rusted through/);
    assert.equal((html.match(/aria-label="Social post \d"/g) || []).length, 5);
    assert.match(html, /value="approve"[^>]*>Approve and publish/);
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}]/u);

    const edited = `${POST.body}\n\nWe <b>stand</b> behind the work.`;
    const done = await s.act({ action: 'approve', title: 'A leaking water heater on Maple Street', summary: POST.summary, body: edited });
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Published\. It is live now\./);

    const post = await s.get('?slug=a-leaking-water-heater-on-maple-street');
    assert.equal(post.status, 200);
    assert.match(post.headers.get('cache-control'), /public/);
    const live = await post.text();
    assert.match(live, /<h1>A leaking water heater on Maple Street<\/h1>/);
    assert.match(live, /We &lt;b&gt;stand&lt;\/b&gt; behind the work\./);
    assert.match(live, /<h2 id="what-we-found">What we found<\/h2>/);
    assert.match(live, /<link rel="canonical" href="https:\/\/legacyai\.space\/blog\/a-leaking-water-heater-on-maple-street">/);
    assert.match(live, /"@type":"BlogPosting"/);
    assert.match(live, /<title>A leaking water heater on Maple Street \| Legacy AI<\/title>/);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street/')).status, 200);
    assert.match(await (await s.get('')).text(), /href="\/blog\/a-leaking-water-heater-on-maple-street">A leaking water heater on Maple Street<\/a>/);
    const sitemap = await s.get('?slug=sitemap.xml');
    assert.match(sitemap.headers.get('content-type'), /application\/xml/);
    const map = await sitemap.text();
    assert.match(map, /<loc>https:\/\/legacyai\.space\/blog\/<\/loc>/);
    assert.match(map, /<loc>https:\/\/legacyai\.space\/blog\/a-leaking-water-heater-on-maple-street<\/loc>\s*<lastmod>\d{4}-\d\d-\d\d<\/lastmod>/);
    assert.match(await (await s.get('?slug=feed.xml')).text(), /<item><title>A leaking water heater on Maple Street<\/title>/);

    // He gets the live link with the email and the five social posts to copy.
    assert.equal(s.sent.length, 2);
    assert.equal(s.sent[1].subject, 'Published: A leaking water heater on Maple Street');
    assert.match(s.sent[1].body, /Your post is live:\nhttps:\/\/legacyai\.space\/blog\/a-leaking-water-heater-on-maple-street/);
    assert.match(s.sent[1].body, /Subject: A water heater that rusted through/);
    assert.match(s.sent[1].body, /\n5\. Water heater over ten years old\?/);
    assert.match(s.sent[1].body, /I do not send the email or post to your social pages/);
    assert.equal((await s.voiceMemo.site(new Request('https://legacyai.space/api/blog', { method: 'POST' }))).status, 405);
  } finally { await s.pg.close(); }
});

test('an old page cannot approve; a live post can be edited and taken down; a rejected draft stays unpublished', async () => {
  const s = await setup({ messages: [memoMessage(23), memoMessage(24, { subject: 'Crawl space', filename: 'Crawl space.m4a' })], write: async () => ({ ...POST }) });
  try {
    await s.intake(hook());
    const drafts = s.sent.filter(m => /^Blog draft/.test(m.subject));
    assert.equal(drafts.length, 2);
    // The second memo wrote the same title: its address gets its own ending.
    const slugs = (await s.pg.query('SELECT slug FROM legacy_blog_posts ORDER BY created_at, slug')).rows.map(r => r.slug).sort((a, b) => a.length - b.length);
    assert.equal(slugs[0], 'a-leaking-water-heater-on-maple-street');
    assert.match(slugs[1], /^a-leaking-water-heater-on-maple-street-[0-9a-f]{6}$/);

    const url = new URL(s.reviewUrl());
    const token = url.searchParams.get('token');
    const post = body => s.voiceMemo.review(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, ...body }) }));
    assert.equal((await post({ action: 'save', version: '1', title: 'A new title for it', summary: POST.summary, body: POST.body })).status, 200);
    // The page he had open before the save is now old.
    const stale = await post({ action: 'approve', version: '1', title: 'x', summary: 'x', body: 'x' });
    assert.equal(stale.status, 409);
    assert.match(await stale.text(), /out of date/);
    assert.equal((await s.pg.query(`SELECT count(*)::int AS n FROM legacy_blog_posts WHERE status='published'`)).rows[0].n, 0);
    assert.equal((await post({ action: 'approve', version: '2', title: 'Hi', summary: '', body: 'too short' })).status, 400);
    assert.equal((await post({ action: 'approve', version: '2', title: 'A new title for it', summary: POST.summary, body: POST.body })).status, 200);
    const slug = (await s.pg.query(`SELECT slug FROM legacy_blog_posts WHERE status='published'`)).rows[0].slug;
    assert.match(await (await s.get(`?slug=${slug}`)).text(), /<h1>A new title for it<\/h1>/);
    // Editing a live post keeps its address and replaces its text.
    const version = async () => String((await s.pg.query(`SELECT version FROM legacy_blog_posts WHERE slug=$1`, [slug])).rows[0].version);
    const saved = await post({ action: 'save', version: await version(), title: 'A new title, corrected', summary: POST.summary, body: POST.body });
    assert.match(await saved.text(), /The live post now shows this text\./);
    assert.match(await (await s.get(`?slug=${slug}`)).text(), /<h1>A new title, corrected<\/h1>/);
    assert.match(await (await post({ action: 'reject', version: await version() })).text(), /Unpublish it to take it down/);
    // Taken down: the page, the index and the sitemap drop it.
    assert.match(await (await post({ action: 'unpublish', version: await version() })).text(), /Taken down\./);
    assert.equal((await s.get(`?slug=${slug}`)).status, 404);
    assert.doesNotMatch(await (await s.get('?view=sitemap')).text(), new RegExp(slug));
    assert.doesNotMatch(await (await s.get('')).text(), new RegExp(slug));
    assert.match(await (await post({ action: 'reject', version: await version() })).text(), /Rejected\. Nothing was published\./);
    assert.match(await (await post({ action: 'approve', version: await version(), title: 'A new title, corrected', summary: POST.summary, body: POST.body })).text(), /This draft was rejected\. Nothing was changed\./);
    assert.equal((await s.get(`?slug=${slug}`)).status, 404);

    // A link that is not his opens nothing.
    assert.equal((await s.voiceMemo.review(new Request('https://legacyai.space/api/frontdesk/blog-post?token=forged'))).status, 401);
    assert.equal((await post({ action: 'approve', version: '1', token: 'forged' })).status, 401);
  } finally { await s.pg.close(); }
});

test('replying APPROVE to the draft email publishes that revision; other replies and old revisions do not', async () => {
  const s = await setup({ messages: [memoMessage(31)] });
  try {
    await s.intake(hook());
    const subject = `Re: ${s.sent[0].subject}`;
    const reply = (uid, text, re = subject) => ({ uid, from: { address: OWNER }, subject: re, messageId: `<reply-${uid}@mail.test>`, date: new Date().toISOString(), source: raw(OWNER, re, [textPart(text)]), text });
    s.box.messages.push(reply(32, 'Can you make it funnier?'));
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['post-reply-held']);
    assert.match(s.sent.at(-1).subject, /^Not changed: A leaking water heater/);
    assert.match(s.sent.at(-1).body, /api\/frontdesk\/blog-post\?token=/);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 404);

    // He edits on the page, then approves the old email: held.
    await s.act({ action: 'save', title: POST.title, summary: POST.summary, body: `${POST.body}\n\nOne more line.` });
    s.box.messages.push(reply(33, 'APPROVE'));
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['publish-failed']);
    assert.match(s.sent.at(-1).body, /the draft was changed after that email was sent, so that approval no longer matches it\.\n\nRead it as it is now and approve it on its review page:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/blog-post\?token=/);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 404);

    s.box.messages.push(reply(34, 'Approve', subject.replace(' v1]', ' v2]')));
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['published']);
    assert.equal(s.sent.at(-1).subject, 'Published: A leaking water heater on Maple Street');
    assert.match(await (await s.get('?slug=a-leaking-water-heater-on-maple-street')).text(), /One more line\./);
    // Approving twice publishes nothing twice.
    const count = s.sent.length;
    s.box.messages.push(reply(35, 'APPROVE', subject.replace(' v1]', ' v2]')));
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['already-published']);
    assert.equal(s.sent.length, count);
    s.box.messages.push(reply(36, 'APPROVE', 'Re: Blog draft [Post 00000000 v1]'));
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['unmatched']);
  } finally { await s.pg.close(); }
});

test('with words of his own, the reading decides whether the recording is for the blog', async () => {
  const quote = { kind: 'quote', title: 'Water heater replacement', content: 'Replacement of the water heater.', recipient: 'dana@customer.test', items: [{ description: 'Water heater replacement', qty: 1, unit_price: 1850 }], fields: { client: { name: 'Dana Reyes' } } };
  const s = await setup({
    messages: [
      memoMessage(41, { subject: 'Blog this one', text: 'Darla, write this recording up for the blog.', filename: 'Maple St.m4a' }),
      memoMessage(42, { subject: 'Quote for Dana Reyes', text: 'Quote Dana Reyes, dana@customer.test: water heater replacement $1850. Her voicemail is attached for your records.', filename: 'voicemail.mp3', type: 'audio/mpeg' }),
    ],
    extract: async email => /Blog this one/.test(email) ? { kind: 'question', title: 'Blog post', content: 'Write the recording up for the blog.', from_memo: true } : quote,
  });
  try {
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['voice-memo-drafted', 'drafted']);
    assert.equal(s.calls.hear, 1, 'the customer voicemail was not transcribed');
    assert.deepEqual(s.calls.extract.map(args => args[2]), [{ attachedAudio: ['Maple St.m4a'] }, { attachedAudio: ['voicemail.mp3'] }]);
    assert.equal((await s.pg.query('SELECT count(*)::int AS n FROM legacy_blog_posts')).rows[0].n, 1);
    assert.equal((await s.pg.query(`SELECT kind FROM legacy_owner_documents`)).rows[0].kind, 'quote');
    assert.equal(requestSchema.safeParse({ ...quote, from_memo: true }).success, true);
    assert.match(requestInstructions, /attachedAudio/);
  } finally { await s.pg.close(); }
});

test('a subject of his own with an empty body is read, not assumed to be a memo; without the service nothing changes', async () => {
  const s = await setup({ messages: [memoMessage(51, { subject: 'Invoice Pat $400 for the drain, voicemail attached' })], extract: async () => ({ kind: 'question', title: 'Unclear', content: 'What should be invoiced?' }), withMemo: true });
  const off = await setup({ messages: [memoMessage(52)], withMemo: false });
  try {
    await s.intake(hook()).then(r => r.json());
    assert.equal(s.calls.extract.length >= 1, true);
    assert.equal(s.calls.hear, 0);
    // When that reading is not available, he is told about the recording, not sent the document checklist.
    const down = await setup({ messages: [memoMessage(53, { subject: 'for the website' })] });
    assert.deepEqual((await (await down.intake(hook())).json()).outcomes, ['unreadable']);
    assert.match(down.sent[0].body, /has a recording attached \(New Recording 12\.m4a\)/);
    assert.match(down.sent[0].body, /send it again with nothing but the recording/);
    assert.equal(down.calls.hear, 0);
    await down.pg.close();
    assert.deepEqual((await (await off.intake(hook())).json()).outcomes, ['empty']);
    assert.equal(off.calls.hear, 0);
  } finally { await s.pg.close(); await off.pg.close(); }
});

test('a recording that cannot be used is answered once, and nothing is written', async () => {
  const short = await setup({ messages: [memoMessage(61)], transcribe: async () => ({ text: 'Testing testing.' }) });
  const big = await setup({ messages: [] });
  const offEnv = { ...env };
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const unplugged = createVoiceMemoBlog({ getDb: () => db, mail: async m => { sent.push(m); }, env: offEnv, log: () => {}, write: async () => POST });
  try {
    assert.deepEqual((await (await short.intake(hook())).json()).outcomes, ['voice-memo-refused']);
    assert.equal(short.sent.length, 1);
    assert.match(short.sent[0].subject, /^Voice memo not used: New Recording 12$/);
    assert.match(short.sent[0].body, /could not make out enough words/);
    assert.match(short.sent[0].body, /Nothing was written or published\./);
    assert.equal(short.calls.write, 0);
    assert.equal((await short.pg.query('SELECT count(*)::int AS n FROM legacy_blog_posts')).rows[0].n, 0);

    const owner = { addresses: [OWNER] };
    const huge = await big.voiceMemo.transcript({ key: 'a'.repeat(64), audio: { filename: 'long.wav', bytes: 30 * 1048576, base64: '' } });
    assert.match(huge.refusal, /30 MB and the limit is 24 MB/);
    assert.equal(big.calls.hear, 0);
    assert.equal(await big.voiceMemo.tellRefusal({ owner, key: 'a'.repeat(64), subject: 'Long one', filename: 'long.wav', refusal: huge.refusal }), true);
    assert.equal(await big.voiceMemo.tellRefusal({ owner, key: 'a'.repeat(64), subject: 'Long one', filename: 'long.wav', refusal: huge.refusal }), false);
    assert.equal(big.sent.length, 1);

    // No provider key: the default transcriber says so instead of failing forever.
    const none = await unplugged.transcript({ key: 'b'.repeat(64), audio: { filename: 'a.m4a', bytes: 10, base64: 'AAAA' } });
    assert.match(none.refusal, /not switched on for this account yet/);
  } finally { await short.pg.close(); await big.pg.close(); await pg.close(); }
});

test('a failing provider is retried without paying to hear the memo twice, and one draft results', async () => {
  let hearFails = 1, writeFails = 1, mailFails = 1; const count = { hear: 0, write: 0 };
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const memo = createVoiceMemoBlog({ getDb: () => db, env, log: () => {},
    mail: async m => { if (mailFails-- > 0) throw new Error('mail down'); sent.push(m); },
    transcribe: async () => { count.hear++; if (hearFails-- > 0) throw new Error('503 from provider'); return { text: TRANSCRIPT }; },
    write: async () => { count.write++; if (writeFails-- > 0) throw new Error('timeout'); return POST; } });
  const key = 'c'.repeat(64), audio = { filename: 'm.m4a', bytes: 5000, base64: 'AAAA' }, owner = { addresses: [OWNER] };
  try {
    await assert.rejects(memo.transcript({ key, audio }), error => error.retryable === true && /could not be transcribed/.test(error.message));
    assert.equal((await memo.transcript({ key, audio })).transcript, TRANSCRIPT);
    await assert.rejects(memo.draftFromMemo({ owner, key, subject: 'm' }), error => error.retryable === true && /could not be written/.test(error.message));
    await assert.rejects(memo.draftFromMemo({ owner, key, subject: 'm' }), error => error.retryable === true && /notice was not delivered/.test(error.message));
    assert.equal((await memo.transcript({ key, audio })).transcript, TRANSCRIPT);
    assert.deepEqual(await memo.draftFromMemo({ owner, key, subject: 'm' }).then(r => r.outcome), 'voice-memo-drafted');
    assert.deepEqual(await memo.draftFromMemo({ owner, key, subject: 'm' }).then(r => r.outcome), 'voice-memo-repeat');
    assert.deepEqual(count, { hear: 2, write: 2 });
    assert.equal(sent.length, 1);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_blog_posts')).rows[0].n, 1);
    // A writer that returns the wrong shape (four social posts) is refused, not published.
    const bad = createVoiceMemoBlog({ getDb: () => db, env, mail: async () => {}, log: () => {}, transcribe: async () => ({ text: TRANSCRIPT }), write: async () => ({ ...POST, social: POST.social.slice(1) }) });
    await bad.transcript({ key: 'd'.repeat(64), audio });
    await assert.rejects(bad.draftFromMemo({ owner, key: 'd'.repeat(64), subject: 'm' }), /could not be written/);
  } finally { await pg.close(); }
});

test('a figure he did not say is pointed out in the email and on the review page', async () => {
  const s = await setup({ messages: [memoMessage(71)], write: async () => ({ ...POST, body: `${POST.body}\n\nThe new unit saves 30% on gas.` }) });
  try {
    await s.intake(hook());
    assert.match(s.sent[0].body, /these figures are in the draft but I did not hear them in your memo: 30%\./);
    assert.match(await (await s.voiceMemo.review(new Request(s.reviewUrl()))).text(), /this figure is in the writing but I did not hear it in your memo: <b>30%<\/b>/);
    // He removes it and saves: the warning goes.
    assert.doesNotMatch(await (await s.act({ action: 'save', title: POST.title, summary: POST.summary, body: POST.body })).text(), /did not hear/);
  } finally { await s.pg.close(); }
});

test('a client company gets its own name, its own owner and its own addresses on its blog', async () => {
  const client = 'owner@simple-man.example.test';
  const extraEnv = { TENANT_SLUG: 'simple-man', FRONTDESK_PUBLIC_ORIGIN: 'https://simplemanplumbing.example.test', OWNER_INTAKE_ADDRESS: 'darla@simplemanplumbing.example.test' };
  const s = await setup({ messages: [memoMessage(81, { from: client })], extraEnv });
  try {
    await s.pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, status text, platform jsonb)`);
    await s.pg.query(`INSERT INTO legacy_tenants VALUES ('simple-man', 'ready', $1)`, [JSON.stringify({ company: { name: 'Simple Man Plumbing', domain: 'simplemanplumbing.example.test', brandColor: '#1f4e79', trade: 'a plumbing company', phone: '317-555-0142' }, owner: { signInEmail: client, notificationEmails: [client] } })]);
    let seen;
    const memo = createVoiceMemoBlog({ getDb: () => s.db, mail: async m => { s.sent.push(m); }, env: { ...env, ...extraEnv }, log: () => {}, transcribe: async () => ({ text: TRANSCRIPT }), write: async input => { seen = input; return POST; } });
    const intake = createOwnerEmailIntake({ getDb: () => s.db, documents: createOwnerDocumentHandler({ getDb: () => s.db, env: { ...env, ...extraEnv }, mail: async () => {} }), mail: async m => { s.sent.push(m); }, env: { ...env, ...extraEnv }, fetchImpl: s.box.fetchImpl, voiceMemo: memo, log: () => {} });
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['voice-memo-drafted']);
    assert.equal(s.sent[0].to, client);
    assert.equal(seen.company.name, 'Simple Man Plumbing');
    assert.equal(seen.company.trade, 'a plumbing company');
    assert.match(s.sent[0].body, /https:\/\/simplemanplumbing\.example\.test\/blog\/a-leaking-water-heater/);
    const url = new URL(/https:\/\/\S+blog-post\?token=\S+/.exec(s.sent[0].body)[0]);
    const done = await memo.review(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: url.searchParams.get('token'), version: '1', action: 'approve', title: POST.title, summary: POST.summary, body: POST.body }) }));
    assert.equal(done.status, 200);
    assert.equal(s.sent.at(-1).to, client);
    const live = await (await memo.site(new Request('https://x/api/blog?slug=a-leaking-water-heater-on-maple-street'))).text();
    assert.match(live, /\| Simple Man Plumbing<\/title>/);
    assert.match(live, /--accent:#1f4e79/);
    assert.match(live, /href="tel:3175550142">Call 317-555-0142/);
    assert.doesNotMatch(live, /Legacy AI|LEGACY|812-412-3454|\/solutions\//);
    // The next post is written with his earlier one as the voice to match.
    await memo.transcript({ key: 'e'.repeat(64), audio: { filename: 'n.m4a', bytes: 9, base64: 'AAAA' } });
    await memo.draftFromMemo({ owner: { addresses: [client] }, key: 'e'.repeat(64), subject: 'n' });
    assert.equal(seen.examples.length, 1);
    assert.match(seen.examples[0], /^Dana called us this morning/);
  } finally { await s.pg.close(); }
});

test('the default hearing and writing steps call the gateway with the audio and the transcript, and a client key plugs in by environment', async () => {
  const keyed = { AI_GATEWAY_API_KEY: 'test-key-not-real', VOICE_MEMO_TRANSCRIBE_MODEL: 'openai/whisper-1', VOICE_MEMO_WRITER_MODEL: 'anthropic/claude-haiku-4.5' };
  const asked = {};
  const gateway = Object.assign(id => ({ languageModel: id }), { transcriptionModel: id => ({ transcriptionModel: id }) });
  const hear = createMemoTranscriber({ env: keyed, gateway, transcribe: async input => { asked.hear = input; return { text: ' heard words ', durationInSeconds: 42.4 }; } });
  assert.deepEqual(await hear({ audio: { base64: Buffer.from('abc').toString('base64') } }), { text: 'heard words', seconds: 42.4 });
  assert.deepEqual(asked.hear.model, { transcriptionModel: 'openai/whisper-1' });
  assert.equal(Buffer.from(asked.hear.audio).toString(), 'abc');
  const write = createMemoWriter({ env: keyed, gateway, generate: async input => { asked.write = input; return { output: POST }; } });
  assert.equal(await write({ transcript: TRANSCRIPT, company: { name: 'Simple Man Plumbing', trade: 'a plumbing company' }, examples: ['An earlier post.'] }), POST);
  assert.deepEqual(asked.write.model, { languageModel: 'anthropic/claude-haiku-4.5' });
  assert.match(asked.write.instructions, /You write for Simple Man Plumbing, a plumbing company\./);
  assert.match(asked.write.instructions, /Never add a fact/);
  assert.match(asked.write.instructions, /An earlier post\./);
  assert.deepEqual(JSON.parse(asked.write.prompt), { transcript: TRANSCRIPT });
  await assert.rejects(createMemoWriter({ env: {}, gateway })({ transcript: TRANSCRIPT, company: { name: 'x' } }), error => error.notConnected === true);
});
