import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { hashAdminPassword, createAdminLoginHandler, createAdminSetupHandler, createAdminAuth, createAdminTenantsHandler, tenantRecordSchema, adminSession, ADMIN_COOKIE } from '../lib/platform-admin.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_COOKIE } from '../lib/owner-login.js';

const env = { PLATFORM_ADMIN_PASSWORD_HASH: hashAdminPassword('correct-horse'), RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters' }; // steward:allow
const now = () => Date.parse('2026-11-28T17:00:00Z');
const record = {
  slug: 'legacy-ai', status: 'ready',
  company: { name: 'Legacy AI', domain: 'legacyai.space', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' },
  owner: { signInEmail: 'owner@example.test', notificationEmails: ['owner@example.test'], mobile: '+18123405761' },
  receptionist: { name: 'Darla', enabled: true, greeting: 'Thank you for calling Legacy AI.', hours: 'Monday–Friday, 8am–5pm Indiana time' },
  services: { enabled: ['receptionist', 'invoicing_assistant'] },
  plan: { mode: 'bundle_six', perServiceCents: 9900, bundleCents: 49999 },
  readiness: { record: true, database: true, deployment: true, domain: false, phone: false, calendar: false, notes: 'Needs a domain.' },
};
const loginRequest = body => new Request('https://legacyai.space/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('the platform console has a separate admin door and session', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const login = createAdminLoginHandler({ getDb: () => db, env, now });
    assert.equal((await (await login(new Request('https://legacyai.space/api/admin/login'))).json()).configured, true);
    assert.equal((await login(loginRequest({ password: 'wrong' }))).status, 403);
    const ok = await login(loginRequest({ password: 'correct-horse' }));
    assert.equal(ok.status, 200);
    const cookie = (ok.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, new RegExp(`^${ADMIN_COOKIE}=`));
    const request = new Request('https://legacyai.space/api/admin/tenants', { headers: { cookie } });
    assert.equal(adminSession(request, env.RECEPTIONIST_SESSION_SECRET, now())?.scope, 'platform-admin');
    const auth = createAdminAuth({ env, now });
    assert.equal((await auth(request)).scope, 'platform-admin');
    await assert.rejects(auth(new Request('https://legacyai.space/api/admin/tenants')), error => error.status === 401);
    const unconfigured = createAdminLoginHandler({ getDb: () => db, env: { RECEPTIONIST_SESSION_SECRET: env.RECEPTIONIST_SESSION_SECRET }, now });
    assert.equal((await unconfigured(loginRequest({ password: 'x' }))).status, 503);
  } finally { await pg.close(); }
});

test('the admin password is set once from the signed-in owner session', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const setupEnv = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters' }; // steward:allow
  const cookie = `${OWNER_COOKIE}=${encodeURIComponent(signOwnerToken({ subject: 'owner', scope: 'owner-workspace', exp: now() + 86400000 }, setupEnv.RECEPTIONIST_SESSION_SECRET))}`;
  const setupRequest = (body, withCookie = true) => new Request('https://legacyai.space/api/admin/setup', { method: 'POST', headers: { 'content-type': 'application/json', ...(withCookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  try {
    const setup = createAdminSetupHandler({ getDb: () => db, env: setupEnv, now });
    assert.equal((await setup(setupRequest({ password: 'correct-horse', confirm: 'correct-horse' }, false))).status, 401);
    assert.equal((await setup(setupRequest({ password: 'short', confirm: 'short' }))).status, 400);
    assert.equal((await setup(setupRequest({ password: 'correct-horse', confirm: 'correct-horse' }))).status, 200);
    assert.equal((await setup(setupRequest({ password: 'correct-horse', confirm: 'correct-horse' }))).status, 409);
    const login = createAdminLoginHandler({ getDb: () => db, env: setupEnv, now });
    const info = await (await login(new Request('https://legacyai.space/api/admin/login', { headers: { cookie } }))).json();
    assert.equal(info.configured, true);
    assert.equal(info.ownerSignedIn, true);
    assert.equal((await login(loginRequest({ password: 'correct-horse' }))).status, 200);
  } finally { await pg.close(); }
});

test('the admin door caps repeated guesses before checking the hash', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const login = createAdminLoginHandler({ getDb: () => db, env, now });
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await login(loginRequest({ password: `wrong-${attempt}` }))).status, 403);
    assert.equal((await login(loginRequest({ password: 'correct-horse' }))).status, 429);
  } finally { await pg.close(); }
});

test('the console validates and saves company records', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({ subject: 'platform-admin' }) });
  try {
    const empty = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.deepEqual(empty.tenants, []);
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status) VALUES ('legacy-ai','{"business":{"legal_name":"Legacy AI","trade":"Home services"}}'::jsonb,'ready')`);
    const bad = await handler(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify({ ...record, owner: { ...record.owner, signInEmail: 'not-an-email' } }) }));
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).issues[0].path, 'owner.signInEmail');
    const saved = await handler(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify(record) }));
    assert.equal(saved.status, 200);
    const list = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.equal(list.tenants.length, 1);
    assert.equal(list.tenants[0].slug, 'legacy-ai');
    assert.equal(list.tenants[0].status, 'ready');
    assert.equal(list.tenants[0].platform.company.name, 'Legacy AI');
    const stored = (await pg.query('SELECT config, platform FROM legacy_tenants WHERE slug=$1', ['legacy-ai'])).rows[0];
    assert.equal(stored.config.business.legal_name, 'Legacy AI');
    assert.equal(stored.platform.company.name, 'Legacy AI');
    assert.equal(stored.platform.receptionist.greeting, 'Thank you for calling Legacy AI.');
    assert.equal(stored.platform.receptionist.hours, 'Monday–Friday, 8am–5pm Indiana time');
    const denied = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => { const error = new Error('Sign in to the platform console.'); error.status = 401; throw error; } });
    assert.equal((await denied(new Request('https://legacyai.space/api/admin/tenants'))).status, 401);
  } finally { await pg.close(); }
});

test('the record schema fails closed on missing company and owner facts', () => {
  assert.equal(tenantRecordSchema.safeParse({ ...record, slug: 'Bad Slug' }).success, false);
  assert.equal(tenantRecordSchema.safeParse({ ...record, owner: { ...record.owner, signInEmail: '' } }).success, false);
  assert.equal(tenantRecordSchema.safeParse({ ...record, services: { enabled: ['unknown_service'] } }).success, false);
  assert.equal(tenantRecordSchema.safeParse(record).success, true);
  assert.equal(tenantRecordSchema.safeParse({ ...record, receptionist: { ...record.receptionist, greeting: 'x'.repeat(301) } }).success, false);
  const defaults = tenantRecordSchema.parse({ ...record, receptionist: { name: 'Darla', enabled: true } });
  assert.equal(defaults.receptionist.greeting, '');
  assert.equal(defaults.receptionist.hours, '');
});

test('the console page is wired to the admin endpoints and the working title', () => {
  const html = readFileSync(new URL('../dist/admin/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/admin/app.js', import.meta.url), 'utf8');
  assert.match(html, /Easy Street/);
  assert.match(html, /id="tenant-form"/);
  assert.match(html, /id="setup-form"/);
  assert.match(html, /id="access-note"/);
  assert.match(html, /id="receptionist-greeting"/);
  assert.match(html, /id="receptionist-hours"/);
  assert.match(js, /access-note/);
  assert.match(js, /receptionist-greeting/);
  assert.match(js, /receptionist-hours/);
  assert.match(js, /\/api\/admin\/login/);
  assert.match(js, /\/api\/admin\/setup/);
  assert.match(js, /\/api\/admin\/tenants/);
});
