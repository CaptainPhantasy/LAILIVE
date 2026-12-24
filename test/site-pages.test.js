import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createBlog } from '../lib/blog.js';
import { createSiteMailer } from '../lib/site-mail.js';
import { noticeAddresses } from '../lib/site-facts.js';
import termsRoute from '../api/texting-terms.js';

test('the blog shows published posts only, and never writes one', async t => {
  const pg = new PGlite(); t.after(() => pg.close());
  const blog = createBlog({ getDb: () => drizzle(pg), log: entry => assert.fail(JSON.stringify(entry)) });
  const get = (query = '', init) => blog(new Request(`https://legacyai.space/api/blog${query}`, init));
  const empty = await get();
  assert.equal(empty.status, 200);
  assert.match(await empty.text(), /Nothing has been published here yet\./);
  await pg.query("INSERT INTO legacy_blog_posts(id,slug,title,summary,body,status,published_at) VALUES ($1,'sump-pump','A <b>pump</b> saved','Short.','Para one.','published',now()), ($2,'not-yet','Hidden draft','x','y','draft',NULL)", [randomUUID(), randomUUID()]);
  const index = await (await get()).text();
  assert.match(index, /href="\/blog\/sump-pump"/); assert.doesNotMatch(index, /Hidden draft|<b>pump/);
  const post = await get('?slug=sump-pump');
  assert.equal(post.status, 200); assert.match(await post.text(), /Para one\./);
  assert.equal((await get('?slug=sump-pump', { headers: { 'if-none-match': post.headers.get('etag') } })).status, 304);
  assert.equal((await get('?slug=not-yet')).status, 404);
  assert.match(await (await get('?slug=sitemap.xml')).text(), /https:\/\/legacyai\.space\/blog\/sump-pump/);
  assert.match(await (await get('?slug=feed.xml')).text(), /<rss/);
  assert.equal((await get('', { method: 'POST', body: 'x' })).status, 405);
});

test('the texting terms are Legacy AI\'s own and need no records', async () => {
  const page = await termsRoute.fetch(new Request('https://legacyai.space/api/texting-terms'));
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const words of [/<h1>Legacy AI<\/h1>/, /812-412-3454/, /between 9 AM and 8 PM Indiana time/, /Reply STOP/, /id="privacy"/]) assert.match(html, words);
});

test('the website\'s mail can reach only its owner, and the practice copy sends none', async () => {
  const sent = [], fetcher = async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return new Response('{}'); };
  const env = { RESEND_API_KEY: 'fixture', SITE_NOTICE_EMAILS: 'owner@example.test, not an address' };
  assert.deepEqual(noticeAddresses(env), ['owner@example.test']);
  const mail = createSiteMailer({ env, fetcher, log: () => {} });
  assert.equal(await mail({ to: 'owner@example.test', subject: 'Hi', body: 'x' }), true);
  await assert.rejects(mail({ to: 'visitor@example.test', subject: 'Hi', body: 'x' }), /only to its owner/);
  await assert.rejects(mail({ to: ['owner@example.test', 'visitor@example.test'], subject: 'Hi', body: 'x' }), /only to its owner/);
  assert.equal(sent.length, 1);
  assert.equal(await createSiteMailer({ env: { ...env, SITE_PRACTICE: 'true' }, fetcher: () => assert.fail('mail left the practice copy'), log: () => {} })({ to: 'owner@example.test', subject: 'Hi', body: 'x' }), true);
  await assert.rejects(createSiteMailer({ env: {}, log: () => {} })({ to: 'douglas@legacyai.space', subject: 'Hi', body: 'x' }), /No mail service/);
  // Refused by one service, the other carries it.
  const calls = [], both = createSiteMailer({ env: { RESEND_API_KEY: 'fixture', OWNER_NOTIFY_WEBHOOK_URL: 'https://hooks.example/x' }, fetcher: async url => { calls.push(url); return new Response('{}', { status: calls.length === 1 ? 500 : 200 }); }, log: () => {} });
  assert.equal(await both({ to: 'douglas@legacyai.space', subject: 'Hi', body: 'x' }), true);
  assert.deepEqual(calls, ['https://api.resend.com/emails', 'https://hooks.example/x']);
});
