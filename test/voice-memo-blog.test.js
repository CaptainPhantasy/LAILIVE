import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake, requestSchema, requestInstructions } from '../lib/owner-email-intake.js';
import { createVoiceMemoBlog, createMemoTranscriber, createMemoWriter, audioAttachments, unsaidFigures, slugFor, memoPostSchema, isPublishApproval, isTakeDown, chooseRecording } from '../lib/voice-memo.js';
import { createOwnerMailer } from '../lib/assistant.js';
import { renderBody, noticePage, blogIndexPage } from '../lib/blog-pages.js';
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
    assert.match(notice.body, /reply with the one word APPROVE to publish it as it is at https:\/\/legacyai\.space\/blog\/a-leaking-water-heater-on-maple-street/);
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
    assert.equal(post.headers.get('cache-control'), 'public, max-age=0, s-maxage=0, must-revalidate');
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
    assert.match(s.sent[1].subject, /^Published: A leaking water heater on Maple Street \[Post [0-9a-f]{8} v\d+\]$/);
    assert.match(s.sent[1].body, /To change the post or take it down, open its review page:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/blog-post\?token=/);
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
    assert.match(s.sent.at(-1).subject, /^Published: A leaking water heater on Maple Street \[Post/);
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

test('a client company voice memo becomes a post in its own name, for its owner to copy; nothing is published', async () => {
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
    // Easy Street is separate from the client's website, so it writes the post and publishes nowhere.
    assert.match(s.sent[0].subject, /^Blog post written: /);
    assert.match(s.sent[0].body, /copy it here:[\s\S]*Nothing is published\. Easy Street is separate from your website/);
    assert.doesNotMatch(s.sent[0].body, /\/blog\/|APPROVE/);
    const url = new URL(/https:\/\/\S+blog-post\?token=\S+/.exec(s.sent[0].body)[0]);
    const page = await (await memo.review(new Request(url))).text();
    assert.doesNotMatch(page, /Approve and publish|Legacy AI|LEGACY/);
    assert.match(page, /Copy it onto your website/);
    await memo.review(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: url.searchParams.get('token'), version: '1', action: 'approve', title: POST.title, summary: POST.summary, body: POST.body }) }));
    assert.equal((await s.pg.query(`SELECT count(*)::int AS n FROM legacy_blog_posts WHERE status = 'published'`)).rows[0].n, 0);
    // His edited post is the voice the next one is written to match.
    const { version } = (await s.pg.query('SELECT version FROM legacy_blog_posts')).rows[0];
    await memo.review(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: url.searchParams.get('token'), version: String(version), action: 'save', title: POST.title, summary: POST.summary, body: `${POST.body}\n\nCall us if yours is that old.` }) }));
    await memo.transcript({ key: 'e'.repeat(64), audio: { filename: 'n.m4a', bytes: 9, base64: 'AAAA' } });
    await memo.draftFromMemo({ owner: { addresses: [client] }, key: 'e'.repeat(64), subject: 'n' });
    assert.equal(seen.examples.length, 1);
    assert.match(seen.examples[0], /Call us if yours is that old\.$/);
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
  assert.doesNotMatch(asked.write.instructions, /directions/);
  // What he wrote with the recording reaches the writer as directions.
  await write({ transcript: TRANSCRIPT, company: { name: 'Simple Man Plumbing' }, note: 'Write this up for the blog, but leave out the street name.' });
  assert.deepEqual(JSON.parse(asked.write.prompt), { transcript: TRANSCRIPT, directions: 'Write this up for the blog, but leave out the street name.' });
  assert.match(asked.write.instructions, /The input also carries directions: what he wrote in the email with the recording\. Follow them where they say what to leave out/);
  await assert.rejects(createMemoWriter({ env: {}, gateway })({ transcript: TRANSCRIPT, company: { name: 'x' } }), error => error.notConnected === true);
});

// ---- Review 6182663938 and the automated review ------------------------------

const replyTo = (s, uid, text, subject) => { s.box.messages.push({ uid, from: { address: OWNER }, subject, messageId: `<reply-${uid}@mail.test>`, date: new Date().toISOString(), source: raw(OWNER, subject, [textPart(text)]), text }); return s.intake(hook()).then(r => r.json()).then(j => j.outcomes); };

test('only an instruction to publish publishes: "send it to the customer" and other approvals of a document do not', async () => {
  for (const text of ['APPROVE', 'Approve', 'approved.', 'Publish it', 'Yes, publish it please', 'Approve and publish', 'APPROVE\n\nSent from my iPhone', 'OK, approve. Thanks Darla']) assert.equal(isPublishApproval(text), true, text);
  for (const text of ['Please send it to the customer.', 'Send it', 'Yes, send it to Dana', 'Looks good', 'Go ahead', 'Yes', 'Approve, but change the title first', 'Approve it and email it to my customers', 'Do not publish', 'Publish it?', 'Unpublish it', '']) assert.equal(isPublishApproval(text), false, text);
  const s = await setup({ messages: [memoMessage(91)] });
  try {
    await s.intake(hook());
    const subject = `Re: ${s.sent[0].subject}`;
    assert.deepEqual(await replyTo(s, 92, 'Please send it to the customer.', subject), ['post-reply-held']);
    assert.deepEqual(await replyTo(s, 93, 'Looks good, go ahead', subject), ['post-reply-held']);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 404);
    assert.equal((await s.pg.query('SELECT status FROM legacy_blog_posts')).rows[0].status, 'draft');
    assert.match(s.sent.at(-1).body, /Nothing was changed, published or sent to anyone: by email I publish a post only on a reply of the one word APPROVE, and I do not send it to customers\./);
    assert.deepEqual(await replyTo(s, 94, 'Approve', subject), ['published']);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 200);
  } finally { await s.pg.close(); }
});

test('with several recordings the one he names is used; when none is named he is asked and nothing is heard', async () => {
  const two = [{ filename: 'Customer voicemail.mp3' }, { filename: 'Job walk.m4a' }];
  assert.equal(chooseRecording(two, 'Write up Job walk.m4a for the blog. The voicemail is background.').filename, 'Job walk.m4a');
  assert.equal(chooseRecording(two, 'write up the job walk for the blog').filename, 'Job walk.m4a');
  assert.equal(chooseRecording(two, 'Write this up for the blog'), null);
  assert.equal(chooseRecording(two, 'Use Job walk.m4a and Customer voicemail.mp3'), null);
  assert.equal(chooseRecording([two[0]], 'anything').filename, 'Customer voicemail.mp3');
  const both = (uid, subject, text) => ({ uid, from: { address: OWNER }, subject, messageId: `<two-${uid}@mail.test>`, date: new Date().toISOString(), text, source: raw(OWNER, subject, [textPart(text), audioPart('Customer voicemail.mp3', 'audio/mpeg'), audioPart('Job walk.m4a', 'audio/x-m4a')]) });
  const heard = [];
  const s = await setup({
    messages: [both(101, 'Blog post', 'Darla, write up Job walk.m4a for the blog. The customer voicemail is only background.'), both(102, 'Another one', 'Write the recording up for the blog.'), both(103, 'Job walk', '')],
    transcribe: async ({ audio }) => { heard.push(audio.filename); return { text: TRANSCRIPT }; },
    extract: async () => ({ kind: 'question', title: 'Blog post', content: 'Write the recording up for the blog.', from_memo: true }),
  });
  try {
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['voice-memo-drafted', 'voice-memo-which', 'voice-memo-which']);
    assert.deepEqual(heard, ['Job walk.m4a'], 'the customer voicemail was never sent to the transcriber');
    assert.match(s.sent[0].body, /I wrote up your voice memo \(Job walk\.m4a\)/);
    assert.match(s.sent[1].subject, /^Which recording\? Another one$/);
    assert.match(s.sent[1].body, /has 2 recordings attached \(Customer voicemail\.mp3, Job walk\.m4a\), and I could not tell which one/);
    assert.equal((await s.pg.query('SELECT count(*)::int AS n FROM legacy_blog_posts')).rows[0].n, 1);
  } finally { await s.pg.close(); }
});

test('a notice whose send had an unknown result is retried under the same key, so the provider sends it once', async () => {
  const requests = []; let lose = 1;
  // The production mailer with a stand-in provider that accepts the first request and loses its response.
  const provider = async (url, init) => { requests.push({ key: init.headers['Idempotency-Key'], subject: JSON.parse(init.body).subject }); if (lose-- > 0) throw new Error('socket hang up'); return Response.json({ id: 'sent' }); };
  const mailEnv = { ...env, RESEND_API_KEY: 'test-key-not-real' };
  const pg = new PGlite(); const db = drizzle(pg);
  const memo = createVoiceMemoBlog({ getDb: () => db, env: mailEnv, log: () => {}, mail: createOwnerMailer({ env: mailEnv, fetcher: provider }), transcribe: async () => ({ text: TRANSCRIPT }), write: async () => POST });
  const key = 'f'.repeat(64), other = '9'.repeat(64), audio = { filename: 'm.m4a', bytes: 5000, base64: 'AAAA' }, owner = { addresses: [OWNER] };
  try {
    await memo.transcript({ key, audio });
    await assert.rejects(memo.draftFromMemo({ owner, key, subject: 'm' }), /notice was not delivered/);
    assert.equal((await memo.draftFromMemo({ owner, key, subject: 'm' })).outcome, 'voice-memo-drafted');
    assert.equal(requests.length, 2);
    assert.match(requests[0].key, /^[0-9a-f]{48}$/);
    assert.equal(requests[0].key, requests[1].key, 'the retry reuses the key');
    // The refusal path carries its own stable key, different from another memo's.
    lose = 1;
    const refused = await memo.transcript({ key: other, audio: { ...audio, bytes: 30 * 1048576 } });
    await assert.rejects(memo.tellRefusal({ owner, key: other, subject: 'big', filename: 'm.m4a', refusal: refused.refusal }), /was not delivered/);
    assert.equal(await memo.tellRefusal({ owner, key: other, subject: 'big', filename: 'm.m4a', refusal: refused.refusal }), true);
    assert.equal(requests[2].key, requests[3].key);
    assert.notEqual(requests[2].key, requests[0].key);
    assert.equal(requests.every(r => r.key), true);
  } finally { await pg.close(); }
});

test('a published post stays manageable after its link runs out: a new link is emailed, and TAKE IT DOWN works by reply', async () => {
  let clock = Date.now();
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const memo = createVoiceMemoBlog({ getDb: () => db, env, now: () => clock, log: () => {}, mail: async m => { sent.push(m); }, transcribe: async () => ({ text: TRANSCRIPT }), write: async () => POST });
  const key = '7'.repeat(64), owner = { addresses: [OWNER] };
  const linkIn = message => new URL(/https:\/\/\S+blog-post\?token=\S+/.exec(message.body)[0]);
  try {
    await memo.transcript({ key, audio: { filename: 'm.m4a', bytes: 5000, base64: 'AAAA' } });
    await memo.draftFromMemo({ owner, key, subject: 'm' });
    const first = linkIn(sent[0]);
    const id = (await pg.query('SELECT id FROM legacy_blog_posts')).rows[0].id;
    assert.equal((await memo.publish(id, 1, { owner })).ok, true);
    assert.match(sent[1].subject, /^Published: .* \[Post [0-9a-f]{8} v2\]$/);
    assert.match(sent[1].body, /reply to this email with the words TAKE IT DOWN/);
    clock += 31 * 86400000;
    // The old link: nothing is shown, a new link goes to his email only, once.
    const expired = await memo.review(new Request(first));
    assert.equal(expired.status, 401);
    const page = await expired.text();
    assert.match(page, /A new link has been sent to your email\. Nothing was changed\./);
    assert.doesNotMatch(page, /token=/);
    assert.equal(sent.length, 3);
    assert.match(sent[2].subject, /^New link for your blog post: A leaking water heater on Maple Street \[Post/);
    assert.deepEqual([].concat(sent[2].to), OWNER_ADDRESSES);
    assert.equal((await memo.review(new Request(first))).status, 401);
    assert.equal((await memo.review(new Request(first, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: first.searchParams.get('token'), version: '2', action: 'unpublish' }) }))).status, 401);
    assert.equal(sent.length, 3, 'one new link an hour, and an old link changes nothing');
    assert.equal((await memo.site(new Request('https://x/api/blog?slug=a-leaking-water-heater-on-maple-street'))).status, 200);
    // A forged or foreign token gets no email.
    assert.equal((await memo.review(new Request('https://legacyai.space/api/frontdesk/blog-post?token=forged.sig'))).status, 401);
    assert.equal(sent.length, 3);
    // The new link opens the editor and takes the post down.
    const renewed = linkIn(sent[2]);
    assert.equal((await memo.review(new Request(renewed))).status, 200);
    const down = await memo.review(new Request(renewed, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: renewed.searchParams.get('token'), version: '2', action: 'unpublish' }) }));
    assert.match(await down.text(), /Taken down\./);
    assert.equal((await memo.site(new Request('https://x/api/blog?slug=a-leaking-water-heater-on-maple-street'))).status, 404);
  } finally { await pg.close(); }
  // By email: a reply to the Published email takes it down; any other reply brings a fresh link.
  for (const text of ['TAKE IT DOWN', 'Unpublish', 'please take it down', 'Take this down, thanks']) assert.equal(isTakeDown(text), true, text);
  for (const text of ['Do not take it down', 'Take it down a notch', 'APPROVE', '']) assert.equal(isTakeDown(text), false, text);
  const s = await setup({ messages: [memoMessage(111)] });
  try {
    await s.intake(hook());
    assert.deepEqual(await replyTo(s, 112, 'APPROVE', `Re: ${s.sent[0].subject}`), ['published']);
    const published = s.sent.at(-1);
    assert.equal(published.replyTo, 'darla@legacyai.space');
    assert.deepEqual(await replyTo(s, 113, 'I lost the link', `Re: ${published.subject}`), ['post-reply-held']);
    assert.match(s.sent.at(-1).body, /open its review page:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/blog-post\?token=/);
    assert.deepEqual(await replyTo(s, 114, 'Take it down', `Re: ${published.subject}`), ['taken-down']);
    assert.match(s.sent.at(-1).subject, /^Taken down: A leaking water heater on Maple Street$/);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 404);
    assert.deepEqual(await replyTo(s, 115, 'Take it down', `Re: ${published.subject}`), ['post-reply-held']);
  } finally { await s.pg.close(); }
});

test('public pages are revalidated on every request, so a take-down is not outlived by a stored copy', async () => {
  const s = await setup({ messages: [memoMessage(121)] });
  try {
    await s.intake(hook());
    await s.act({ action: 'approve', title: POST.title, summary: POST.summary, body: POST.body });
    const paths = ['?slug=a-leaking-water-heater-on-maple-street', '', '?slug=sitemap.xml', '?slug=feed.xml'];
    const tags = {};
    for (const path of paths) {
      const response = await s.get(path);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=0, s-maxage=0, must-revalidate', path);
      tags[path] = response.headers.get('etag');
      assert.match(tags[path], /^"[\w-]{27}"$/);
      // Unchanged: a conditional request costs a 304 with no body.
      const again = await s.voiceMemo.site(new Request(`https://legacyai.space/api/blog${path}`, { headers: { 'If-None-Match': tags[path] } }));
      assert.equal(again.status, 304); assert.equal(await again.text(), '');
    }
    await s.act({ action: 'unpublish' });
    // The same conditional requests a cache would make now get the new truth.
    const gone = await s.voiceMemo.site(new Request(`https://legacyai.space/api/blog${paths[0]}`, { headers: { 'If-None-Match': tags[paths[0]] } }));
    assert.equal(gone.status, 404); assert.equal(gone.headers.get('cache-control'), 'no-store');
    for (const path of paths.slice(1)) {
      const now = await s.voiceMemo.site(new Request(`https://legacyai.space/api/blog${path}`, { headers: { 'If-None-Match': tags[path] } }));
      assert.equal(now.status, 200, path);
      assert.doesNotMatch(await now.text(), /maple-street/);
    }
  } finally { await s.pg.close(); }
});

test('every published post keeps its page and its sitemap line, however many there are', async () => {
  const s = await setup();
  try {
    await s.voiceMemo.ensure();
    await s.pg.query(`INSERT INTO legacy_blog_posts(id, slug, title, summary, body, status, published_at) SELECT gen_random_uuid(), 'post-' || n, 'Post ' || n, 'Summary of post ' || n, repeat('Body text. ', 30), 'published', now() - (n || ' minutes')::interval FROM generate_series(1, 230) AS n`);
    const oldest = await s.get('?slug=post-230');
    assert.equal(oldest.status, 200);
    assert.match(await oldest.text(), /<h1>Post 230<\/h1>/);
    const map = await (await s.get('?view=sitemap')).text();
    assert.equal((map.match(/<loc>/g) || []).length, 231);
    assert.match(map, /\/blog\/post-230<\/loc>/);
    assert.equal(((await (await s.get('?view=feed')).text()).match(/<item>/g) || []).length, 30);
  } finally { await s.pg.close(); }
});

test('a post published while mail is down is still announced: the reply is retried and the notice goes once', async () => {
  let down = false; const sent = [];
  const pg = new PGlite(); const db = drizzle(pg);
  const mail = async m => { if (down) throw new Error('mail provider down'); sent.push(m); };
  const memo = createVoiceMemoBlog({ getDb: () => db, env, log: () => {}, mail, transcribe: async () => ({ text: TRANSCRIPT }), write: async () => POST });
  const key = '5'.repeat(64), owner = { addresses: [OWNER] };
  try {
    await memo.transcript({ key, audio: { filename: 'm.m4a', bytes: 5000, base64: 'AAAA' } });
    await memo.draftFromMemo({ owner, key, subject: 'm' });
    const id = (await pg.query('SELECT id FROM legacy_blog_posts')).rows[0].id;
    down = true;
    const first = await memo.publish(id, 1, { owner });
    assert.deepEqual([first.ok, first.told], [true, false]);
    assert.equal((await pg.query('SELECT status, published_told FROM legacy_blog_posts')).rows[0].published_told, false);
    down = false;
    // The same APPROVE processed again: nothing is published twice, the notice goes now.
    const second = await memo.publish(id, 1, { owner });
    assert.deepEqual([second.ok, second.told, second.already], [true, true, false]);
    const third = await memo.publish(id, 1, { owner });
    assert.deepEqual([third.ok, third.already], [true, true]);
    assert.equal(sent.filter(m => /^Published:/.test(m.subject)).length, 1);
    assert.match(sent.at(-1).idempotencyKey, /^blog-published-[0-9a-f-]{36}-v2$/);
  } finally { await pg.close(); }
  // Through the intake the receipt is left for a retry, not closed.
  let fail = false;
  const s = await setup({ messages: [memoMessage(131)] });
  try {
    await s.intake(hook());
    const realPush = s.sent.push.bind(s.sent);
    s.sent.push = m => { if (fail && /^Published:/.test(m.subject)) throw new Error('mail provider down'); return realPush(m); };
    fail = true;
    assert.deepEqual(await replyTo(s, 132, 'APPROVE', `Re: ${s.sent[0].subject}`), ['retry']);
    assert.equal((await s.get('?slug=a-leaking-water-heater-on-maple-street')).status, 200);
    fail = false;
    await s.pg.query(`UPDATE legacy_owner_email_receipts SET claimed_at = now() - interval '10 minutes' WHERE outcome='retry'`);
    assert.deepEqual((await (await s.intake(hook())).json()).outcomes, ['published']);
    assert.equal(s.sent.filter(m => /^Published:/.test(m.subject)).length, 1);
  } finally { await s.pg.close(); }
});

test('public blog pages record where a visitor came from; owner pages do not', () => {
  const company = { name: 'Legacy AI', phone: '', color: '#123456' };
  assert.match(blogIndexPage({ origin: 'https://example.test', posts: [], company }), /<script type="module" src="\/lead-source\.js"><\/script><\/body>/, 'the public blog loads the first-touch script (PR 72)');
  assert.doesNotMatch(noticePage({ title: 'Published', text: 'Done.', company }), /lead-source\.js/, 'an owner notice page never records a first touch');
});
