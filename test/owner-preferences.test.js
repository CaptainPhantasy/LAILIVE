import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerPreferencesHandler, notificationChoices } from '../lib/owner-preferences.js';
import { createOwnerAuth } from '../lib/concierge/auth.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_COOKIE } from '../lib/owner-login.js';

const secret = 'owner-preferences-test-secret-123456'; // steward:allow
process.env.RECEPTIONIST_SESSION_SECRET = secret;
const cookie = () => `${OWNER_COOKIE}=${encodeURIComponent(signOwnerToken({ subject: 'owner', scope: 'owner-workspace', exp: Date.now() + 600000 }, secret))}`;
const request = (method = 'GET', body, authorized = true) => new Request('https://legacyai.space/api/owner/preferences', {
  method,
  headers: { ...(authorized ? { cookie: cookie() } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

test('notification choices default on and persist each choice separately', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handler = createOwnerPreferencesHandler({ getDb: () => db, requireOwner: createOwnerAuth() });
    const initial = await (await handler(request())).json();
    assert.deepEqual(initial.choices, { digest: true, chase: true });
    assert.deepEqual(initial.schedule.times, ['12:00', '18:00']);
    const digestOff = await (await handler(request('POST', { digest: false }))).json();
    assert.deepEqual(digestOff.choices, { digest: false, chase: true });
    const reloaded = await (await handler(request())).json();
    assert.deepEqual(reloaded.choices, { digest: false, chase: true });
    const both = await (await handler(request('POST', { digest: true, chase: false }))).json();
    assert.deepEqual(both.choices, { digest: true, chase: false });
    assert.deepEqual(await notificationChoices(db), { digest: true, chase: false });
  } finally { await pg.close(); }
});

test('notification choices require the owner session and boolean values', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handler = createOwnerPreferencesHandler({ getDb: () => db, requireOwner: createOwnerAuth() });
    assert.equal((await handler(request('GET', null, false))).status, 401);
    assert.equal((await handler(request('POST', { digest: 'off' }))).status, 400);
    assert.equal((await handler(request('POST', {}))).status, 400);
    assert.equal((await handler(request('PUT', { digest: true }))).status, 405);
    assert.equal((await handler(request('POST', { digest: true, extra: false }))).status, 400, 'unknown keys fail closed instead of being ignored');
  } finally { await pg.close(); }
});

test('the one-page workspace works on a database where the screens saved a menu', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handler = createOwnerPreferencesHandler({ getDb: () => db, requireOwner: createOwnerAuth() });
    await handler(request());
    await pg.query("INSERT INTO legacy_owner_settings(name, value) VALUES ('workspace_menu', '{\"order\":[\"invoices\"],\"bar\":[\"today\"],\"hidden\":[\"research\"]}')");
    assert.deepEqual((await (await handler(request())).json()).choices, { digest: true, chase: true });
    assert.deepEqual((await (await handler(request('POST', { chase: false }))).json()).choices, { digest: true, chase: false });
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_owner_settings WHERE name = 'workspace_menu'")).rows[0].n, 1);
  } finally { await pg.close(); }
});
