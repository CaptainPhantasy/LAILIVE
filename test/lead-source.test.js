import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readTouch, firstTouch, FIRST_TOUCH_KEY } from '../dist/lead-source.js';
import { classifyLeadSource, leadSourceInput, leadSourcesFor, NOT_RECORDED } from '../lib/lead-source.js';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { visitorInput, noticeVersion } from '../lib/concierge/identifiers.js';

// The site sells "The Traffic Tattletale" (see where customers came from) and "Where The
// Money Came From" (connect advertising to booked jobs and revenue). Before this change
// no lead path recorded a source at all.
const GOOGLE = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-gutters', gclid: 'Cj0KCQtest', landing: '/solutions/', at: '2026-11-03T15:00:00.000Z' };
const FACEBOOK = { referrer: 'https://www.facebook.com/', landing: '/', at: '2026-11-04T15:00:00.000Z' };
const DIRECT = { landing: '/intake/', at: '2026-11-05T15:00:00.000Z' };

test('the browser reads the first touch from the address and the referrer, and keeps the first one', () => {
  const touch = readTouch({ href: 'https://legacyai.space/solutions/?utm_source=google&utm_medium=cpc&utm_campaign=spring-gutters&gclid=Cj0KCQtest&x=1#top', referrer: 'https://www.google.com/search?q=gutter+cleaning+nashville+indiana', now: Date.parse('2026-11-03T15:00:00Z') });
  assert.deepEqual(touch, { landing: '/solutions/', at: '2026-11-03T15:00:00.000Z', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring-gutters', gclid: 'Cj0KCQtest', referrer: 'https://www.google.com/search' });
  assert.equal(touch.referrer.includes('gutter'), false, 'what the visitor searched for is not kept');
  assert.equal(readTouch({ href: 'https://legacyai.space/deal/', referrer: 'https://legacyai.space/' }).referrer, undefined, 'a move inside the site is not a referrer');
  assert.ok(leadSourceInput.safeParse(touch).success, 'the server accepts exactly what the browser sends');

  const stored = new Map();
  const win = (href, extra = {}) => ({ location: { href }, navigator: {}, localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }, ...extra });
  const first = firstTouch(win('https://legacyai.space/?utm_source=mailer&utm_medium=print'), { referrer: '' });
  assert.equal(first.utm_source, 'mailer');
  const later = firstTouch(win('https://legacyai.space/intake/'), { referrer: 'https://www.google.com/' });
  assert.equal(later.utm_source, 'mailer', 'a later visit does not replace the first touch');
  assert.equal(firstTouch(win('https://legacyai.space/', { navigator: { globalPrivacyControl: true } }), { referrer: '' }), null, 'Global Privacy Control: nothing is read');
  assert.equal(stored.has(FIRST_TOUCH_KEY), false, 'and what was stored is removed');
  stored.set('legacyai_visitor_capture_stopped_v1', 'true');
  assert.equal(firstTouch(win('https://legacyai.space/?gclid=abc'), { referrer: '' }), null, 'a visitor who stopped detail saving is not tracked');
});

test('a first touch gets one plain name', () => {
  const label = touch => classifyLeadSource(touch).label;
  assert.equal(label(GOOGLE), 'Google Ads (spring-gutters)');
  assert.equal(label({ msclkid: 'x', landing: '/' }), 'Microsoft Ads');
  assert.equal(label({ fbclid: 'x', utm_medium: 'paid_social', utm_source: 'facebook', landing: '/' }), 'Facebook or Instagram ads');
  assert.equal(label({ fbclid: 'x', landing: '/' }), 'Facebook or Instagram', 'a click id alone does not prove the post was paid for');
  assert.equal(label({ utm_source: 'yard_sign', utm_medium: 'qr', landing: '/' }), 'Yard Sign (qr)');
  assert.equal(label({ utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'november', landing: '/' }), 'Email: Newsletter (november)');
  assert.equal(label({ referrer: 'https://www.google.com/search', landing: '/' }), 'Google search');
  assert.equal(label(FACEBOOK), 'Facebook');
  assert.equal(label({ referrer: 'https://browncountychamber.example/members', landing: '/' }), 'Link from browncountychamber.example');
  assert.match(label(DIRECT), /^Direct/);
  assert.equal(label({}), NOT_RECORDED);
  assert.equal(leadSourceInput.safeParse({ landing: '/x', extra: 'no' }).success, false, 'unknown fields are refused');
  assert.equal(leadSourceInput.safeParse({ referrer: 'https://a.example/p?q=secret' }).success, false, 'a referrer with a query is refused');
});

async function world(t) {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client);
  const store = createStore(db);
  const inquire = (name, email, source) => store.saveInquiry(inquiryInput.parse({ name, email, message: 'Please quote gutter cleaning for my house.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, ...(source ? { source } : {}) }), randomUUID());
  return { client, db, store, inquire };
}

test('every site lead keeps where it came from', async t => {
  const { client, db, store, inquire } = await world(t);
  const ads = await inquire('Pat Rivera', 'pat@example.test', GOOGLE);
  const others = [await inquire('Sam Cole', 'sam@example.test', FACEBOOK), await inquire('Lee Park', 'lee@example.test', DIRECT), await inquire('No Script', 'none@example.test')];
  const by = Object.fromEntries(await Promise.all([ads, ...others].map(async saved => { const inquiry = await store.getInquiry(saved.id); return [inquiry.name, inquiry.source]; })));
  assert.equal(by['Pat Rivera'].label, 'Google Ads (spring-gutters)');
  assert.equal(by['Pat Rivera'].landing, '/solutions/');
  assert.equal(by['Sam Cole'].label, 'Facebook');
  assert.match(by['Lee Park'].label, /^Direct/);
  assert.equal(by['No Script'], null, 'a lead with no reading says so instead of guessing');
  assert.equal((await store.getInquiry(ads.id)).source.label, 'Google Ads (spring-gutters)');
  assert.deepEqual((await client.query(`SELECT touch->>'gclid' AS gclid, touch->>'utm_campaign' AS campaign FROM legacy_lead_sources WHERE subject=$1`, [ads.id])).rows[0], { gclid: 'Cj0KCQtest', campaign: 'spring-gutters' }, 'the click id and the campaign are kept with the record');

  // Visitor contacts: first touch kept, a later page does not replace it.
  const visitorId = randomUUID();
  const typed = source => visitorInput.parse({ visitorId, page: '/intake/', fieldName: 'cg-email', value: 'visitor@example.test', noticeVersion, signals: { collection: 'notice-shown', inquiryReply: false, marketing: false }, source });
  await store.saveContact(typed({ utm_source: 'yard_sign', utm_medium: 'qr', landing: '/' }), [{ kind: 'email', value: 'visitor@example.test' }], '198.51.100.7');
  await store.saveContact(typed({ referrer: 'https://www.google.com/search', landing: '/deal/' }), [{ kind: 'email', value: 'visitor@example.test' }], '198.51.100.7');
  assert.equal((await leadSourcesFor(db, 'visitor', [visitorId])).get(visitorId).label, 'Yard Sign (qr)');
});

test('the pages that take details send the first touch with them', () => {
  assert.match(readFileSync(new URL('../dist/areas/index.html', import.meta.url), 'utf8'), /<script type="module" src="\/lead-source\.js"><\/script>/, 'a town landing page reads the first touch too');
  for (const page of ['concierge-core.js', 'visitor-contact.js']) assert.match(readFileSync(new URL(`../dist/${page}`, import.meta.url), 'utf8'), /firstTouch\(/, `${page} sends the first touch`);
});

test('with browser storage blocked, the first touch stays the same across retries', () => {
  const win = { location: { href: 'https://legacyai.space/?utm_source=mailer' }, navigator: {}, localStorage: { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} } };
  const first = firstTouch(win, { referrer: '' });
  const until = Date.now() + 5; while (Date.now() < until) { /* let the clock move, as it does between a send and its retry */ }
  const again = firstTouch(win, { referrer: '' });
  assert.equal(JSON.stringify(again), JSON.stringify(first), 'the same bytes, so a retried inquiry keeps its idempotency key');
  assert.equal(again.utm_source, 'mailer');
});

test('every public page reads the first touch when it loads', () => {
  const root = new URL('../dist/', import.meta.url);
  const pages = []; const walk = dir => { for (const name of readdirSync(new URL(dir, root))) { const rel = `${dir}${name}`; if (statSync(new URL(rel, root)).isDirectory()) walk(`${rel}/`); else if (name.endsWith('.html')) pages.push(rel); } };
  walk('');
  const publicPages = pages;
  assert.ok(publicPages.includes('reviews/index.html'));
  for (const page of publicPages) assert.match(readFileSync(new URL(page, root), 'utf8'), /src="\/(lead-source|visitor-contact|concierge)\.js"/, `${page} loads the first-touch reader`);
  assert.match(readFileSync(new URL('../lib/testimonials.js', import.meta.url), 'utf8'), /lead-source\.js/, 'the reviews page generator keeps it');
});
