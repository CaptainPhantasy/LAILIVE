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

test('the owner\'s own menu is kept, tidied, and separate from the email choices', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handler = createOwnerPreferencesHandler({ getDb: () => db, requireOwner: createOwnerAuth() });
    assert.equal((await (await handler(request())).json()).menu, null, 'nothing is stored until the owner changes it');
    const saved = await (await handler(request('POST', { menu: { order: ['invoices', 'not-a-screen', 'jobs'], bar: ['today', 'invoices'], hidden: ['research'] } }))).json();
    assert.deepEqual(saved.menu.order.slice(0, 2), ['invoices', 'jobs']);
    assert.equal(saved.menu.order.includes('not-a-screen'), false);
    assert.deepEqual(saved.choices, { digest: true, chase: true });
    const reloaded = await (await handler(request())).json();
    assert.deepEqual(reloaded.menu, saved.menu);
    for (const menu of [null, 'jobs first', [], { order: ['jobs'] }]) assert.equal((await handler(request('POST', { menu }))).status, 400);
    assert.deepEqual((await (await handler(request())).json()).menu, saved.menu, 'a refused menu changes nothing');
  } finally { await pg.close(); }
});
