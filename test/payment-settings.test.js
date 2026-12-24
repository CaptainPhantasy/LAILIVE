import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, scryptSync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createPaymentSettingsHandler, loadStripeConfig, seal, unseal, keyHint } from '../lib/payment-settings.js';
import { createStripeWebhookHandler } from '../lib/stripe-payments.js';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { OWNER_ADDRESSES } from '../lib/owner-defaults.js';

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }; // steward:allow
const KEY = 'rk_test_abcdefghij0123456789'; // steward:allow (fixture, not a real key)
const WHSEC = 'whsec_fixturesigningsecret'; // steward:allow (fixture)
const ok = async () => true;
const denied = async () => { throw Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 }); };

function fakeStripe({ refuse = {}, revoked = null } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    const path = url.replace('https://api.stripe.com/v1', '');
    calls.push({ path, method: init.method, auth: init.headers.Authorization, body: new URLSearchParams(init.body || '') });
    for (const [prefix, status] of Object.entries(refuse)) if (path.startsWith(prefix)) return Response.json({ error: { message: 'The provided key does not have the required permissions' } }, { status });
    if (revoked && init.headers.Authorization === `Bearer ${revoked}`) return Response.json({ error: { message: 'Invalid API Key provided' } }, { status: 401 });
    // An empty create request: the key may write, the parameters are missing.
    if (init.method === 'POST' && !init.body) return Response.json({ error: { type: 'invalid_request_error', message: 'Missing required param: x.' } }, { status: 400 });
    if (path === '/webhook_endpoints' && init.method === 'POST') return Response.json({ id: 'we_TEST1', secret: WHSEC });
    if (/^\/payment_links\/plink_/.test(path)) return Response.json({ id: path.split('/').pop(), active: false });
    if (path.startsWith('/webhook_endpoints/') && init.method === 'DELETE') return Response.json({ id: 'we_TEST1', deleted: true });
    if (path === '/prices') return Response.json({ id: 'price_T1' });
    if (path === '/payment_links') return Response.json({ id: 'plink_CHECK1', url: 'https://buy.stripe.com/test_check' });
    return Response.json({ error: { message: 'unexpected' } }, { status: 404 });
  };
  return { calls, fetcher };
}
const post = body => new Request('https://legacyai.space/api/owner/payments', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = () => new Request('https://legacyai.space/api/owner/payments');
async function setup(options = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const stripe = fakeStripe(options);
  const handler = createPaymentSettingsHandler({ getDb: () => db, requireAuth: options.auth || ok, env: options.env || env, fetcher: stripe.fetcher });
  return { pg, db, stripe, handler };
}

test('sealed keys round-trip, differ every time, and fail closed under another server secret', () => {
  const a = seal(env, KEY), b = seal(env, KEY);
  assert.notEqual(a, b);
  assert.ok(!a.includes(KEY));
  assert.equal(unseal(env, a), KEY);
  assert.equal(unseal({ RECEPTIONIST_SESSION_SECRET: 'a-different-secret-of-24-chars' }, a), null);
  assert.equal(unseal(env, a.slice(0, -2) + 'AA'), null, 'tampering is detected');
  assert.equal(keyHint(KEY), 'rk_test_…6789');
});

test('only a signed-in owner or admin reaches the panel', async () => {
  const { pg, handler } = await setup({ auth: denied });
  try { assert.equal((await handler(get())).status, 401); } finally { await pg.close(); }
});

test('adding a key tests it at once and reports in plain words; the key never comes back', async () => {
  const { pg, handler, stripe } = await setup();
  try {
    assert.equal((await handler(post({ action: 'save', key: 'pk_test_123' }))).status, 400);
    assert.match((await (await handler(post({ action: 'save', key: 'nonsense' }))).json()).error, /starts with rk_test_/);
    const saved = await handler(post({ action: 'save', key: KEY }));
    const body = await saved.json();
    assert.equal(saved.status, 200);
    assert.equal(body.state, 'tested');
    assert.equal(body.keyHint, 'rk_test_…6789');
    assert.equal(body.mode, 'test');
    assert.equal(body.result.passed, true);
    assert.match(body.result.summary, /Connected to Stripe in test mode/);
    assert.ok(stripe.calls.every(call => call.auth === `Bearer ${KEY}` && call.method === 'POST' && [...call.body.keys()].length === 0), 'the test sends only empty create requests, so nothing is created');
    const view = JSON.stringify(await (await handler(get())).json());
    assert.ok(!view.includes(KEY), 'the full key is never sent back');
    const stored = (await pg.query('SELECT secret_sealed FROM legacy_payment_settings')).rows[0].secret_sealed;
    assert.ok(!stored.includes(KEY), 'stored encrypted');
    const log = (await pg.query('SELECT detail FROM legacy_payment_audit')).rows.map(r => r.detail || '').join(' ');
    assert.ok(!log.includes(KEY), 'the log holds only the key ending');
  } finally { await pg.close(); }
});

test('a key missing a permission fails the test with the exact fix', async () => {
  const { pg, handler } = await setup({ refuse: { '/prices': 403 } });
  try {
    const body = await (await handler(post({ action: 'save', key: KEY }))).json();
    assert.equal(body.state, 'failed');
    assert.equal(body.result.passed, false);
    assert.equal(body.result.summary, 'This key is not allowed to create prices. In Stripe, edit the key and set that to Write.');
    assert.equal((await handler(post({ action: 'enable' }))).status, 409, 'it cannot be switched on');
  } finally { await pg.close(); }
});

test('switching on registers the webhook itself; LAILIVE then uses these settings everywhere', async () => {
  const { pg, db, handler, stripe } = await setup();
  try {
    await handler(post({ action: 'save', key: KEY }));
    const on = await (await handler(post({ action: 'enable' }))).json();
    assert.equal(on.state, 'on');
    const create = stripe.calls.find(call => call.path === '/webhook_endpoints' && call.method === 'POST' && call.body.get('url'));
    assert.equal(create.body.get('url'), 'https://legacyai.space/api/stripe/webhook');
    assert.deepEqual(create.body.getAll('enabled_events[0]').concat(create.body.getAll('enabled_events[1]')), ['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
    assert.ok(!JSON.stringify(on).includes(WHSEC), 'the signing secret is never sent back');
    const config = await loadStripeConfig(db, env);
    assert.deepEqual(config, { secretKey: KEY, webhookSecret: WHSEC, mode: 'test', source: 'settings', creating: true });
    // Under a changed server secret the panel asks for the key again.
    const other = { ...env, RECEPTIONIST_SESSION_SECRET: 'a-changed-secret-of-24-characters' };
    const reenter = createPaymentSettingsHandler({ getDb: () => db, requireAuth: ok, env: other, fetcher: stripe.fetcher });
    assert.equal((await (await reenter(get())).json()).state, 'reenter');
    // Switching off stops new links but keeps payment notices for invoices already sent.
    const off = await (await handler(post({ action: 'disable' }))).json();
    assert.equal(off.state, 'paused');
    assert.ok(!stripe.calls.some(call => call.method === 'DELETE'), 'the webhook stays');
    assert.equal((await loadStripeConfig(db, env)).creating, false);
    // Switching back on reuses the same webhook.
    const before = stripe.calls.length;
    assert.equal((await (await handler(post({ action: 'enable' }))).json()).state, 'on');
    assert.equal(stripe.calls.length, before, 'no second webhook');
  } finally { await pg.close(); }
});

test('the $1 check is test mode only and the webhook marks it received', async () => {
  const { pg, db, handler } = await setup();
  try {
    await handler(post({ action: 'save', key: KEY }));
    assert.equal((await handler(post({ action: 'test_link' }))).status, 409, 'switch on first');
    await handler(post({ action: 'enable' }));
    const made = await (await handler(post({ action: 'test_link' }))).json();
    assert.equal(made.testLink, 'https://buy.stripe.com/test_check');
    const body = JSON.stringify({ id: 'evt_check', type: 'checkout.session.completed', livemode: false, data: { object: { id: 'cs_check', payment_status: 'paid', payment_link: 'plink_CHECK1', amount_total: 100, currency: 'usd', metadata: { lailive_test: '1' } } } });
    const t = Math.floor(Date.now() / 1000);
    const signature = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`;
    const mails = [];
    const webhook = createStripeWebhookHandler({ getDb: () => db, env, mail: async value => mails.push(value) });
    const res = await webhook(new Request('https://legacyai.space/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': signature }, body }));
    assert.equal((await res.json()).test, true);
    assert.ok((await (await handler(get())).json()).testPaidAt, 'the panel shows the test payment');
    assert.equal(mails.length, 0, 'a check payment emails nobody');
  } finally { await pg.close(); }
});

test('a live key cannot make the $1 check, and replacing a key closes the old webhook first', async () => {
  const { pg, handler, stripe } = await setup();
  try {
    await handler(post({ action: 'save', key: KEY }));
    await handler(post({ action: 'enable' }));
    const live = await (await handler(post({ action: 'save', key: 'rk_live_zyxwvutsrq9876543210' }))).json(); // steward:allow (fixture)
    assert.equal(live.mode, 'live');
    assert.ok(stripe.calls.some(call => call.path === '/webhook_endpoints/we_TEST1' && call.method === 'DELETE'));
    await handler(post({ action: 'enable' }));
    assert.match((await (await handler(post({ action: 'test_link' }))).json()).error, /test mode only/);
    const actions = (await pg.query('SELECT action FROM legacy_payment_audit ORDER BY id')).rows.map(r => r.action);
    assert.ok(actions.includes('key_replaced'));
    const removed = await (await handler(post({ action: 'remove' }))).json();
    assert.equal(removed.state, 'none');
    assert.equal((await pg.query('SELECT secret_sealed FROM legacy_payment_settings')).rows[0].secret_sealed, null);
  } finally { await pg.close(); }
});

test('in test mode only an invoice to the owner gets a pay link; a customer\'s goes out without one', async () => {
  const { pg, db, handler } = await setup();
  const salt = '0123456789abcdef0123456789abcdef';
  const docEnv = { ...env, RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', FRONTDESK_OWNER_PIN_HASH: `${salt}:${scryptSync('123456', salt, 32).toString('hex')}` }; // steward:allow
  try {
    await handler(post({ action: 'save', key: KEY }));
    await handler(post({ action: 'enable' }));
    const used = [];
    const invoiceStripe = async (url, init) => { used.push(init.headers.Authorization); if (url.endsWith('/prices')) return Response.json({ id: 'price_X' }); return Response.json({ id: 'plink_X1', url: 'https://buy.stripe.com/test_x' }); };
    const sent = [];
    const docs = createOwnerDocumentHandler({ getDb: () => db, env: docEnv, mail: async value => sent.push(value), stripeFetch: invoiceStripe });
    const req = (payload, url = 'https://legacyai.space/api/frontdesk/owner', secret = true) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-frontdesk-secret': 'test-webhook' } : {}) }, body: JSON.stringify(payload) });
    const approveFor = async (callId, recipient) => {
      const verified = await (await docs.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
      const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
      const before = sent.length;
      await docs.owner(req({ call_id: callId, arguments: { kind: 'invoice', title: 'Panel invoice', content: 'Work done.', recipient, items: [{ description: 'Labor', qty: 1, unit_price: 120 }] } }, tool.web_hook_url, false));
      const link = sent.slice(before).map(value => value.body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)?.[0]).find(Boolean);
      const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '1'); approve.set('title', 'Panel invoice'); approve.set('content', 'Work done.');
      assert.equal((await docs.document(new Request(link, { method: 'POST', body: approve }))).status, 303);
      return sent.at(-1);
    };
    const toCustomer = await approveFor('call-c', 'customer@example.test');
    assert.equal(used.length, 0, 'no test-mode link is made for a customer');
    assert.doesNotMatch(toCustomer.body, /buy\.stripe\.com/, 'the customer gets no link they could not pay');
    const toOwner = await approveFor('call-p', OWNER_ADDRESSES[0]);
    assert.ok(used.length === 2 && used.every(auth => auth === `Bearer ${KEY}`), 'the panel key made the owner\'s link');
    assert.match(toOwner.body, /https:\/\/buy\.stripe\.com\/test_x/);
  } finally { await pg.close(); }
});

test('once the panel is used, environment keys never silently take over', async () => {
  const { pg, db, handler } = await setup();
  const withEnv = { ...env, STRIPE_SECRET_KEY: 'rk_live_environmentkey123', STRIPE_WEBHOOK_SECRET: 'whsec_envsecret' }; // steward:allow (fixtures)
  try {
    assert.equal((await loadStripeConfig(db, withEnv)).source, 'environment', 'a deployment set up the older way keeps working');
    await handler(post({ action: 'save', key: KEY }));
    await handler(post({ action: 'remove' }));
    assert.equal(await loadStripeConfig(db, withEnv), null);
  } finally { await pg.close(); }
});

test('removing a key closes the pay links already sent with it; a revoked key can still be replaced', async () => {
  const { pg, db, handler, stripe } = await setup({ revoked: KEY });
  try {
    // Stored while the key still worked.
    const healthy = createPaymentSettingsHandler({ getDb: () => db, requireAuth: ok, env, fetcher: fakeStripe().fetcher });
    await healthy(post({ action: 'save', key: KEY }));
    await healthy(post({ action: 'enable' }));
    await pg.query(`CREATE TABLE IF NOT EXISTS legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', stripe_link_id text, stripe_link_url text)`);
    await pg.query(`INSERT INTO legacy_invoices VALUES ('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 5000, '2026-12-09', 'open', 'plink_OLD1', 'https://buy.stripe.com/old')`);
    // The key is then revoked in Stripe; replacing it must still work.
    const replaced = await (await handler(post({ action: 'save', key: 'rk_test_replacementkey99' }))).json(); // steward:allow (fixture)
    assert.equal(replaced.keyHint, 'rk_test_…ey99');
    assert.equal(replaced.state, 'tested');
    assert.match(replaced.result.summary, /1 could not be closed because the old key no longer works/);
    assert.ok(stripe.calls.some(call => call.method === 'DELETE' && call.auth === 'Bearer rk_test_replacementkey99'), 'the new key tried to remove the old notices');
    // With a working key, remove closes the open links.
    await pg.query(`UPDATE legacy_invoices SET stripe_link_url='https://buy.stripe.com/old'`);
    // A voided invoice whose link was left open (Stripe down when it was voided) is closed too.
    await pg.query(`INSERT INTO legacy_invoices VALUES ('bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', 7500, '2026-12-09', 'void', 'plink_VOID1', 'https://buy.stripe.com/void')`);
    const removed = await (await handler(post({ action: 'remove' }))).json();
    assert.equal(removed.state, 'none');
    assert.ok(stripe.calls.some(call => call.path === '/payment_links/plink_OLD1' && call.body.get('active') === 'false'));
    assert.ok(stripe.calls.some(call => call.path === '/payment_links/plink_VOID1' && call.body.get('active') === 'false'), 'the void invoice\'s link is switched off');
    assert.deepEqual((await pg.query('SELECT stripe_link_url FROM legacy_invoices')).rows.map(row => row.stripe_link_url), [null, null]);
    assert.match(removed.result.summary, /2 pay links on invoices were closed\./);
  } finally { await pg.close(); }
});
