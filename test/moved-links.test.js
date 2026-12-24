import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMovedLinks, oldAddress } from '../lib/moved-links.js';
import { rewriteFor, apiRoutes, matchApi } from '../scripts/proving-ground/routes.mjs';

const env = { OFFICE_URL: 'https://office.example', CONSOLE_URL: 'https://console.example' };
const config = JSON.parse(readFileSync('vercel.json', 'utf8')), routes = apiRoutes(process.cwd());
// A request the way the website receives it: the rewrite in vercel.json first, then the function.
const arrive = (link, init) => {
  const url = new URL(link, 'https://legacyai.space');
  assert.equal(matchApi(routes, url.pathname), null, `${url.pathname} has no page of its own here`);
  const to = rewriteFor(config, url);
  assert.match(String(to), /^\/api\/moved\?moved=\//, `${link} is passed on`);
  return new Request(new URL(to, 'https://legacyai.space'), init);
};

const SENT = ['document', 'signoff', 'review', 'quote-photo'].map(name => `/api/frontdesk/${name}?token=eyJhIjoxfQ.sig%2B%2F%3D&action=accept`);
const HIS = ['jobs', 'invoices', 'content', 'testimonials', 'upsells', 'subscriptions', 'review-response', 'revenue', 'prospects', 'monitor', 'followups', 'contact-audit', 'blog-post', 'dispatch', 'owner'].map(name => `/api/frontdesk/${name}?token=eyJhIjoxfQ.sig%2B%2F%3D&action=approve`);

test('his bookmarks open the same page at the new address', async () => {
  const moved = createMovedLinks({ env, fetcher: () => assert.fail('the owner is sent on, not carried') });
  for (const link of ['/owner', '/owner/', '/owner/?tab=jobs', '/api/owner/calendar?id=3', ...HIS]) {
    const answer = await moved(arrive(link));
    assert.equal(answer.status, 307, link);
    assert.equal(answer.headers.get('location'), `https://office.example${link}`, 'the same path and the same query, character for character');
    assert.equal(answer.headers.get('cache-control'), 'no-store');
  }
  for (const link of ['/admin', '/admin/', '/api/admin/tenants']) assert.equal((await moved(arrive(link))).headers.get('location'), `https://console.example${link}`);
});

test('a customer\'s link shows the website\'s own page, and nobody else is ever asked', async () => {
  for (const settings of [env, {}]) {
    const said = [], moved = createMovedLinks({ env: settings, log: entry => said.push(entry), fetcher: () => assert.fail('nobody is asked') });
    for (const link of SENT) for (const init of [undefined, { method: 'HEAD' }, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=A&action=accept' }]) {
      const answer = await moved(arrive(link, init)), html = await answer.text();
      assert.equal(answer.status, 410, link); assert.equal(answer.headers.get('location'), null);
      assert.equal(answer.headers.get('x-robots-tag'), 'noindex, nofollow'); assert.equal(answer.headers.get('cache-control'), 'no-store');
      assert.match(html, /This link has ended/); assert.match(html, /Reply to the email it came in, or call <a href="tel:\+18124123454">812-412-3454<\/a>, and we\u2019ll send it to you again\./);
      assert.doesNotMatch(html, /office|console/i);
    }
    assert.doesNotMatch(JSON.stringify(said), /eyJ/, 'the link\'s own key is not written down');
    const json = await moved(arrive(SENT[0], { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    assert.equal(json.status, 410); assert.deepEqual(await json.json(), { error: 'This address has ended.' });
  }
});

test('a form from an old page of his says that nothing was saved', async () => {
  const answer = await createMovedLinks({ env, log: () => {}, fetcher: () => assert.fail('nothing is sent') })(arrive(HIS[0], { method: 'POST', body: 'x=1' }));
  assert.equal(answer.status, 409); assert.match(await answer.text(), /Nothing was saved\. Open it again from your bookmark\./);
});

test('a call from the phone line, the card company or the mail service arrives whole, with its proof', async () => {
  const seen = [], moved = createMovedLinks({ env, fetcher: async (url, init) => { seen.push({ url, init }); return new Response('{"ok":true}', { status: 202, headers: { 'content-type': 'application/json', 'content-length': '999' } }); } });
  const raw = '{"id":"evt_1",  "amount": 100 }';
  const answer = await moved(arrive('/api/stripe/webhook?a=1', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=abc', authorization: 'Basic dTpw', 'content-type': 'application/json', 'x-vercel-id': 'x', 'x-forwarded-host': 'legacyai.space' }, body: raw }));
  assert.equal(answer.status, 202);
  assert.deepEqual(await answer.json(), { ok: true });
  assert.equal(answer.headers.get('content-length'), null);
  assert.equal(seen[0].url, 'https://office.example/api/stripe/webhook?a=1');
  assert.equal(Buffer.from(seen[0].init.body).toString(), raw, 'not one byte changed, so a signature still matches');
  assert.equal(seen[0].init.headers.get('stripe-signature'), 't=1,v1=abc');
  assert.equal(seen[0].init.headers.get('authorization'), 'Basic dTpw');
  assert.equal(seen[0].init.headers.get('x-vercel-id'), null);
  assert.equal(seen[0].init.redirect, 'manual');
  for (const path of ['/api/receptionist-agent', '/api/receptionist-agent/swaig', '/api/assistant/notify', '/api/flipspeak/access', '/api/frontdesk/sms']) await moved(arrive(path, { method: 'POST', body: 'x=1' }));
  assert.equal(seen.length, 6); assert.ok(seen.some(call => call.url === 'https://console.example/api/flipspeak/access'));
  await moved(arrive('/api/receptionist-agent', { headers: { authorization: 'Basic dTpw' } }));
  assert.equal(seen.length, 7); assert.equal(seen[6].init.method, 'GET');
  assert.equal((await createMovedLinks({ env, log: () => {}, fetcher: () => assert.fail('a visitor is not a service') })(arrive('/api/receptionist-agent'))).status, 410);
  const down = createMovedLinks({ env, fetcher: async () => { throw new Error('unreachable'); }, log: () => {} });
  assert.equal((await down(arrive('/api/frontdesk/sms', { method: 'POST', body: 'x' }))).status, 502, 'the caller is told, so it tries again');
});

test('while the new address is not set, a person is told plainly and a caller gets an error, never a false yes', async () => {
  for (const value of [undefined, '', 'http://office.example', 'https://legacyai.space', 'https://user:pw@office.example', 'https://office.example/path', 'office.example']) {
    const moved = createMovedLinks({ env: { OFFICE_URL: value }, fetcher: () => assert.fail('nothing is sent') });
    const page = await moved(arrive('/owner'));
    assert.equal(page.status, 503, String(value));
    const html = await page.text();
    assert.match(html, /This page has moved/); assert.match(html, /812-412-3454/);
    assert.equal((await moved(arrive('/api/stripe/webhook', { method: 'POST', body: 'x' }))).status, 503);
  }
});

test('nothing else is passed on, and a link cannot name another website', async () => {
  const moved = createMovedLinks({ env, fetcher: () => assert.fail('nothing is sent') });
  for (const named of ['//evil.example/owner', '/owner//evil.example', '/owner/../api/book', 'https://evil.example/', '/book/', '/', '/ownerx', '/api/ownerx/a', '/owner\\evil']) { const none = await moved(new Request(`https://legacyai.space/api/moved?moved=${encodeURIComponent(named)}`)); assert.equal(none.status, 404, named); }
  assert.deepEqual(oldAddress('https://legacyai.space/api/moved?moved=/owner/a&x=1&y=%20'), { path: '/owner/a', search: '?x=1&y=%20' });
  assert.deepEqual(oldAddress('https://legacyai.space/owner/a?x=1'), { path: '/owner/a', search: '?x=1' });
});

test('the website keeps its own missed-call address', () => {
  assert.ok(matchApi(routes, '/api/frontdesk/missed-call'));
});
