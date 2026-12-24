import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import * as webauthn from '@simplewebauthn/server';
import { COOKIE, createSignIn } from '../console/lib/sign-in.js';
import { consoleOrigin } from '../console/lib/settings.js';
import { createDevice } from './helpers/passkey-device.js';

const ORIGIN = 'https://console.example.com';
const PHRASE = 'a phrase he made up himself';

function setup(env = {}) {
  const pg = new PGlite(), db = drizzle(pg);
  const settings = { CONSOLE_ORIGIN: ORIGIN, CONSOLE_SETUP_CODE: PHRASE, ...env };
  const clock = { at: Date.UTC(2026, 11, 24, 17) };
  const service = createSignIn({ getDb: () => db, env: settings, now: () => clock.at, webauthn });
  // One browser: keeps its cookie the way a browser does.
  const browser = (origin = ORIGIN) => {
    let cookie = '';
    const send = async (action, body = {}) => {
      const request = new Request(`${ORIGIN}/api/session`, action ? { method: 'POST', headers: { origin, 'content-type': 'application/json', cookie }, body: JSON.stringify({ action, ...body }) } : { headers: { cookie } });
      const response = await service.handler(request);
      const set = response.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0];
      return { status: response.status, set, ...(await response.json()) };
    };
    return { send, state: () => send(''), get cookie() { return cookie; }, request: () => new Request(`${ORIGIN}/api/clients`, { headers: { cookie } }) };
  };
  return { pg, db, clock, settings, service, browser };
}
async function enrol(browser, device, name = 'My phone', extra = {}) {
  const { id, options } = await browser.send('add-passkey-options', extra);
  return browser.send('add-passkey', { id, name, response: device.create(options) });
}
async function firstTime(t) {
  const browser = t.browser(), device = createDevice({ origin: ORIGIN });
  assert.equal((await browser.send('use-setup-phrase', { phrase: PHRASE })).status, 200);
  const added = await enrol(browser, device);
  assert.equal(added.status, 200);
  return { browser, device, codes: added.recoveryCodes };
}
const signIn = async (browser, device) => { const { id, options } = await browser.send('sign-in-options'); return browser.send('sign-in', { id, response: device.touch(options) }); };
const confirm = async (browser, device, purpose) => { const { id, options } = await browser.send('touch-options', { purpose }); return { id, response: device.touch(options) }; };

test('nobody can add a passkey without the set-up phrase', async () => {
  const t = setup();
  const stranger = t.browser();
  assert.deepEqual(await stranger.state(), { status: 200, set: null, signedIn: false, adding: false, setUp: false, phraseReady: true, phraseTooShort: false });
  assert.equal((await stranger.send('add-passkey-options')).status, 401);
  assert.equal((await stranger.send('use-setup-phrase', { phrase: 'a guess that is long enough' })).status, 403);
  assert.equal((await stranger.send('add-passkey-options')).status, 401);
  await assert.rejects(t.service.requireAdministrator(stranger.request()), { status: 401 });
  await t.pg.close();
});

test('set-up finishes with one passkey: he is in, with eight recovery codes, and the phrase is spent', async () => {
  const t = setup();
  const { browser, codes } = await firstTime(t);
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes).size, 8);
  const state = await browser.state();
  assert.equal(state.signedIn, true); assert.equal(state.passkeys.length, 1); assert.equal(state.recoveryCodesLeft, 8); assert.equal(state.phraseReady, false);
  await t.service.requireAdministrator(browser.request());
  const again = t.browser();
  assert.equal((await again.send('use-setup-phrase', { phrase: PHRASE })).status, 409, 'the same phrase does not work twice');
  // Only fingerprints are stored: neither the phrase, a code nor the session is in the database.
  const everything = JSON.stringify((await Promise.all(['console_sessions', 'console_recovery_codes', 'console_setup_phrases', 'console_passkeys', 'console_events'].map(name => t.pg.query(`SELECT * FROM ${name}`)))).map(result => result.rows));
  for (const secret of [PHRASE, codes[0], codes[0].replaceAll('-', ''), browser.cookie.split('=')[1]]) assert.ok(!everything.includes(secret));
  await t.pg.close();
});

test('two people holding the same phrase cannot both get in', async () => {
  const t = setup();
  const [one, two] = [t.browser(), t.browser()];
  for (const person of [one, two]) assert.equal((await person.send('use-setup-phrase', { phrase: PHRASE })).status, 200);
  assert.equal((await enrol(one, createDevice({ origin: ORIGIN }))).status, 200);
  assert.equal((await enrol(two, createDevice({ origin: ORIGIN }))).status, 409);
  assert.equal((await t.pg.query('SELECT 1 FROM console_passkeys')).rows.length, 1);
  await t.pg.close();
});

test('the session cookie is out of reach of page code and other sites, and ends after twelve hours', async () => {
  const t = setup();
  const { device } = await firstTime(t);
  const browser = t.browser();
  const { set } = await signIn(browser, device);
  assert.match(set, new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$`));
  t.clock.at += 12 * 3600_000 - 1000; assert.equal((await browser.state()).signedIn, true);
  t.clock.at += 2000; assert.equal((await browser.state()).signedIn, false);
  await t.pg.close();
});

test('a passkey answer works once, for five minutes, from this address, with the person checked', async () => {
  const t = setup();
  const { device } = await firstTime(t);
  const browser = t.browser();
  const { id, options } = await browser.send('sign-in-options');
  assert.equal(options.userVerification, 'required');
  const answer = device.touch(options);
  assert.equal((await browser.send('sign-in', { id, response: answer })).status, 200);
  assert.equal((await t.browser().send('sign-in', { id, response: answer })).status, 403, 'replayed');
  const late = await browser.send('sign-in-options'); t.clock.at += 5 * 60_000 + 1;
  assert.equal((await t.browser().send('sign-in', { id: late.id, response: device.touch(late.options) })).status, 403, 'late');
  const copied = await browser.send('sign-in-options');
  assert.equal((await t.browser().send('sign-in', { id: copied.id, response: device.touch(copied.options, { from: 'https://console.example.net' }) })).status, 403, 'made on a look-alike page');
  const other = await browser.send('sign-in-options');
  assert.equal((await t.browser().send('sign-in', { id: other.id, response: createDevice({ origin: ORIGIN }).touch(other.options) })).status, 403, 'a device nobody added');
  await t.pg.close();
});

test('a key that cannot check the person (an old U2F-only key) is refused by the server too', async () => {
  const t = setup();
  const browser = t.browser();
  await browser.send('use-setup-phrase', { phrase: PHRASE });
  assert.equal((await enrol(browser, createDevice({ origin: ORIGIN, transports: ['usb'], verifiesPerson: false }))).status, 400);
  assert.equal((await t.pg.query('SELECT 1 FROM console_passkeys')).rows.length, 0);
  await t.pg.close();
});

test('a YubiKey is added later from inside the console, signs in alone and confirms alone', async () => {
  const t = setup();
  const { browser, device } = await firstTime(t);
  const yubikey = createDevice({ origin: ORIGIN, transports: ['usb', 'nfc'] });
  assert.equal((await browser.send('add-passkey-options', { securityKey: true })).status, 403, 'being signed in is not enough');
  const { id, options } = await browser.send('add-passkey-options', { securityKey: true, confirm: await confirm(browser, device, 'add-passkey') });
  assert.equal(options.authenticatorSelection.authenticatorAttachment, 'cross-platform'); assert.deepEqual(options.hints, ['security-key']);
  assert.equal(options.authenticatorSelection.residentKey, 'required'); assert.equal(options.authenticatorSelection.userVerification, 'required');
  const added = await browser.send('add-passkey', { id, name: 'YubiKey', response: yubikey.create(options) });
  assert.equal(added.status, 200); assert.equal(added.recoveryCodes, null, 'the first codes stay good');
  const elsewhere = t.browser();
  assert.equal((await signIn(elsewhere, yubikey)).status, 200);
  const current = await t.service.requireAdministrator(elsewhere.request());
  await t.service.confirm({ confirm: await confirm(elsewhere, yubikey, 'open:hilltop') }, 'open:hilltop', current);
  assert.equal((await elsewhere.send('remove-passkey', { passkey: device.id, confirm: await confirm(elsewhere, yubikey, 'remove-passkey') })).status, 200);
  assert.equal((await browser.state()).signedIn, false, 'whoever holds the removed one is signed out');
  assert.equal((await elsewhere.send('remove-passkey', { passkey: yubikey.id, confirm: await confirm(elsewhere, yubikey, 'remove-passkey') })).status, 409, 'the last one stays');
  await t.pg.close();
});

test('a touch given for one thing never counts for another, nor in another browser', async () => {
  const t = setup();
  const { browser, device } = await firstTime(t);
  const current = await t.service.requireAdministrator(browser.request());
  await assert.rejects(t.service.confirm({ confirm: await confirm(browser, device, 'open:one') }, 'open:two', current), { status: 403 });
  await assert.rejects(t.service.confirm({}, 'open:one', current), { status: 403 });
  const second = t.browser(); await signIn(second, device);
  await assert.rejects(t.service.confirm({ confirm: await confirm(browser, device, 'open:one') }, 'open:one', await t.service.requireAdministrator(second.request())), { status: 403 });
  assert.equal((await browser.send('touch-options', { purpose: 'sign-in' })).status, 400);
  await t.pg.close();
});

test('a recovery code only allows one new passkey, once; wrong ones never lock out a right one', async () => {
  const t = setup();
  const { codes } = await firstTime(t);
  const lost = t.browser();
  assert.equal((await lost.send('use-recovery-code', { code: ` ${codes[2].toLowerCase()} ` })).status, 200);
  assert.equal((await lost.state()).signedIn, false);
  await assert.rejects(t.service.requireAdministrator(lost.request()), { status: 401 });
  assert.equal((await enrol(lost, createDevice({ origin: ORIGIN }), 'New phone')).status, 200);
  assert.equal((await t.browser().send('use-recovery-code', { code: codes[2] })).status, 403);
  for (let i = 0; i < 12; i++) assert.equal((await t.browser().send('use-recovery-code', { code: 'AAAA-BBBB-CCCC-DDDD' })).status, 403);
  // Two answers sent together from one code: one passkey, not two.
  const pair = t.browser(); await pair.send('use-recovery-code', { code: codes[4] });
  const asked = [await pair.send('add-passkey-options'), await pair.send('add-passkey-options')];
  const before = (await t.pg.query('SELECT count(*)::int AS n FROM console_passkeys')).rows[0].n;
  const both = await Promise.all(asked.map(({ id, options }) => pair.send('add-passkey', { id, name: 'Two', response: createDevice({ origin: ORIGIN }).create(options) })));
  assert.deepEqual(both.map(answer => answer.status).sort(), [200, 409]);
  assert.equal((await t.pg.query('SELECT count(*)::int AS n FROM console_passkeys')).rows[0].n, before + 1);
  assert.equal((await t.browser().send('use-recovery-code', { code: codes[3] })).status, 200, 'a right code still works');

  await t.pg.close();
});

test('guessing the set-up phrase stops after ten tries an hour from one address, and does not shut him out', async () => {
  const t = setup();
  const guess = async from => (await t.service.handler(new Request(`${ORIGIN}/api/session`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ action: 'use-setup-phrase', phrase: 'a guess that is long enough' }) }))).status;
  const answers = []; for (let i = 0; i < 11; i++) answers.push(await guess('203.0.113.9'));
  assert.deepEqual([answers[9], answers[10]], [403, 429]);
  assert.equal((await t.browser().send('use-setup-phrase', { phrase: PHRASE })).status, 200, 'he is at another address');
  t.clock.at += 3600_001; assert.equal(await guess('203.0.113.9'), 403);
  await t.pg.close();
});

test('a change must come from the console\'s own page', async () => {
  const t = setup();
  assert.equal((await t.browser('https://evil.example').send('sign-in-options')).status, 403);
  assert.equal((await t.service.handler(new Request(`${ORIGIN}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"sign-in-options"}' }))).status, 403);
  await t.pg.close();
});

test('a short phrase or no phrase opens nothing, and the page says which', async () => {
  for (const [phrase, short] of [['too short', true], ['', false]]) {
    const t = setup({ CONSOLE_SETUP_CODE: phrase });
    const state = await t.browser().state();
    assert.equal(state.phraseReady, false); assert.equal(state.phraseTooShort, short);
    assert.equal((await t.browser().send('use-setup-phrase', { phrase })).status, 409);
    await t.pg.close();
  }
});

test('the console\'s address comes from its settings, https only, with localhost allowed off Vercel', () => {
  assert.equal(consoleOrigin({ VERCEL_PROJECT_PRODUCTION_URL: 'console.example.com' }), ORIGIN);
  assert.equal(consoleOrigin({ CONSOLE_ORIGIN: 'http://console.example.com' }), '');
  assert.equal(consoleOrigin({ CONSOLE_ORIGIN: 'http://localhost:4400' }), 'http://localhost:4400');
  assert.equal(consoleOrigin({ CONSOLE_ORIGIN: 'http://localhost:4400', VERCEL: '1' }), '');
  assert.equal(consoleOrigin({ CONSOLE_ORIGIN: 'https://console.example.com/path' }), '');
  assert.equal(consoleOrigin({}), '');
});
