import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createAdminAuth, createAdminStatusHandler, createAdminTenantsHandler, tenantRecordSchema, adminAccess } from '../lib/platform-admin.js';
import { createAdminFlipspeakHandler } from '../lib/flipspeak-access.js';
import { createPaymentSettingsHandler } from '../lib/payment-settings.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_COOKIE } from '../lib/owner-login.js';

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters' }; // steward:allow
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
const cookieFor = payload => `${OWNER_COOKIE}=${encodeURIComponent(signOwnerToken({ exp: now() + 86400000, ...payload }, env.RECEPTIONIST_SESSION_SECRET))}`;
const OWNER = cookieFor({ subject: 'owner', scope: 'owner-workspace' });
const OTHER_OWNER = cookieFor({ subject: 'tenant:simple-man', scope: 'owner-workspace' });
const OTHER_SCOPE = cookieFor({ subject: 'owner', scope: 'platform-admin' });
const LINK_TOKEN = cookieFor({ scope: 'revenue' });
const at = (path, cookie, init = {}) => new Request(`https://legacyai.space${path}`, { ...init, headers: { ...(init.headers || {}), ...(cookie ? { cookie } : {}) } });

test('the console opens with the owner sign-in alone: no admin password, nothing to claim', async () => {
  const auth = createAdminAuth({ env, now });
  assert.equal((await auth(at('/api/admin/tenants', OWNER))).subject, 'owner');
  await assert.rejects(auth(at('/api/admin/tenants')), error => error.status === 401);
  for (const cookie of [OTHER_OWNER, OTHER_SCOPE.replace('legacy_owner_session', 'platform_admin_session'), LINK_TOKEN]) {
    const status = adminAccess(at('/api/admin/tenants', cookie), env, now()).status;
    assert.ok(status === 401 || status === 403, `refused: ${status}`);
  }
  await assert.rejects(auth(at('/api/admin/tenants', OTHER_OWNER)), error => error.status === 403);
  await assert.rejects(auth(at('/api/admin/tenants', OTHER_SCOPE)), error => error.status === 401, 'an old platform-admin token is not an owner sign-in');
  const status = createAdminStatusHandler({ env, now });
  assert.deepEqual(await (await status(at('/api/admin/login', OWNER))).json(), { admin: true, signedIn: true });
  assert.deepEqual(await (await status(at('/api/admin/login', OTHER_OWNER))).json(), { admin: false, signedIn: true });
  assert.deepEqual(await (await status(at('/api/admin/login'))).json(), { admin: false, signedIn: false });
  assert.equal((await status(at('/api/admin/login', OWNER, { method: 'POST', body: '{"password":"x"}' }))).status, 405, 'no password door exists');
});

test('the allowlist decides who is the platform admin; empty means nobody', () => {
  assert.equal(adminAccess(at('/api/admin/tenants', OTHER_OWNER), { ...env, PLATFORM_ADMIN_SUBJECTS: 'owner, tenant:simple-man' }, now()).status, 200);
  assert.equal(adminAccess(at('/api/admin/tenants', OWNER), { ...env, PLATFORM_ADMIN_SUBJECTS: '' }, now()).status, 403);
  assert.equal(adminAccess(at('/api/admin/tenants', OWNER), {}, now()).status, 503);
});

test('every admin API refuses anyone but the platform owner', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const requireAdmin = createAdminAuth({ env, now });
  const handlers = {
    '/api/admin/tenants': createAdminTenantsHandler({ getDb: () => db, requireAdmin }),
    '/api/admin/flipspeak': createAdminFlipspeakHandler({ getDb: () => db, requireAdmin }),
    '/api/admin/payments': createPaymentSettingsHandler({ getDb: () => db, requireAuth: requireAdmin, actor: 'admin', env }),
  };
  try {
    for (const [path, handler] of Object.entries(handlers)) {
      for (const method of ['GET', 'POST']) {
        const init = method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'simple-man', action: 'issue' }) } : {};
        assert.equal((await handler(at(path, OTHER_OWNER, init))).status, 403, `${method} ${path} with another owner`);
        assert.equal((await handler(at(path, undefined, init))).status, 401, `${method} ${path} signed out`);
        assert.equal((await handler(at(path, LINK_TOKEN, init))).status, 401, `${method} ${path} with a link token`);
      }
      assert.equal((await handler(at(path, OWNER))).status, 200, `GET ${path} as the owner`);
    }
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
  assert.doesNotMatch(html, /id="setup-form"|id="login-form"|type="password"/);
  assert.match(html, /id="door"/);
  assert.match(html, /href="\/owner\/"/);
  assert.match(html, /id="receptionist-greeting"/);
  assert.match(html, /id="receptionist-hours"/);
  assert.match(js, /receptionist-greeting/);
  assert.match(js, /receptionist-hours/);
  assert.match(js, /\/api\/admin\/login/);
  assert.doesNotMatch(js, /\/api\/admin\/setup/);
  assert.match(js, /\/api\/owner\/login/);
  assert.match(js, /\/api\/admin\/tenants/);
});
