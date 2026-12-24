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
    assert.deepEqual(empty.tenants.map(row => [row.slug, row.builtIn]), [['legacy-ai', true]], 'Legacy AI\'s own deployment is listed on its built-in details before any record exists');
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status) VALUES ('legacy-ai','{"business":{"legal_name":"Legacy AI","trade":"Home services"}}'::jsonb,'ready')`);
    const bad = await handler(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'update', slug: 'legacy-ai', record: { ...record, owner: { ...record.owner, signInEmail: 'not-an-email' } } }) }));
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.issues[0].path, 'owner.signInEmail');
    assert.equal(badBody.issues[0].message, 'Enter an email address like name@example.com.', 'errors are plain words');
    const saved = await handler(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'update', slug: 'legacy-ai', record }) }));
    assert.equal(saved.status, 200);
    const list = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.equal(list.current, 'legacy-ai', 'the list names the company this deployment runs as');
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

test('the console page is wired to the admin endpoints, with no developer copy', () => {
  const html = readFileSync(new URL('../dist/admin/index.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/admin/app.js', import.meta.url), 'utf8');
  assert.match(html, /Easy Street/);
  assert.match(html, /id="tenant-form"/);
  assert.doesNotMatch(html, /id="setup-form"|id="login-form"|type="password"/);
  assert.match(html, /id="door"/);
  assert.match(html, /href="\/owner\/\?next=\/admin\/"/, 'the door sends him back here after signing in');
  assert.match(html, /id="receptionist-greeting"/);
  assert.match(html, /id="receptionist-hours"/);
  assert.doesNotMatch(html, /working title|Record slug|Credentials stay in|Six-service bundle/i, 'developer and stale copy is gone');
  assert.doesNotMatch(html, /style="/, 'no inline styles');
  assert.match(js, /receptionist-greeting/);
  assert.match(js, /receptionist-hours/);
  assert.match(js, /\/api\/admin\/login/);
  assert.doesNotMatch(js, /\/api\/admin\/setup/);
  assert.match(js, /\/api\/owner\/login/);
  assert.match(js, /\/api\/admin\/tenants/);
  assert.doesNotMatch(js + readFileSync(new URL('../src/shared/flipspeak-panel.js', import.meta.url), 'utf8'), /\bconfirm\(/, 'no native confirm boxes');
});

const post = (handler, body) => handler(new Request('https://legacyai.space/api/admin/tenants', { method: 'POST', body: JSON.stringify(body) }));

test('editing a short name never creates a second company; rename moves the record and its FlipSpeak code', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({ subject: 'owner' }), env: {} });
  try {
    const simple = { ...record, slug: 'simple-man', status: 'provisioning', company: { ...record.company, name: 'Simple Man Plumbing' } };
    assert.equal((await post(handler, { action: 'create', record: simple })).status, 200);
    const again = await post(handler, { action: 'create', record: { ...simple, company: { ...simple.company, name: 'Someone else' } } });
    assert.equal(again.status, 409, 'create refuses a short name already in use');
    assert.equal((await again.json()).issues[0].path, 'slug');
    const sneaky = await post(handler, { action: 'update', slug: 'simple-man', record: { ...simple, slug: 'simple-man-2' } });
    assert.equal(sneaky.status, 400, 'an ordinary save cannot change the short name');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_tenants')).rows[0].n, 1, 'still one company');
    await pg.query(`INSERT INTO flipspeak_access(slug, code_hash, enabled, issued_at) VALUES ('simple-man', 'abc123', true, now())`);
    await pg.query(`UPDATE legacy_tenants SET config='{"slug":"simple-man","business":{"legal_name":"Simple Man"}}'::jsonb WHERE slug='simple-man'`);
    const renamed = await post(handler, { action: 'rename', from: 'simple-man', to: 'simpleman-plumbing' });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).movedCode, true);
    const rows = (await pg.query('SELECT slug, platform, config FROM legacy_tenants')).rows;
    assert.deepEqual(rows.map(row => row.slug), ['simpleman-plumbing'], 'the record moved; no copy was left behind');
    assert.equal(rows[0].platform.slug, 'simpleman-plumbing');
    assert.equal(rows[0].config.business.legal_name, 'Simple Man', 'trade intake settings moved with it');
    assert.equal(rows[0].config.slug, 'simpleman-plumbing', 'the trade settings name the new short name, so saving them back updates this company');
    assert.deepEqual((await pg.query('SELECT slug, code_hash FROM flipspeak_access')).rows, [{ slug: 'simpleman-plumbing', code_hash: 'abc123' }], 'the FlipSpeak code moved with it');
    await post(handler, { action: 'create', record: { ...simple, slug: 'taken' } });
    assert.equal((await post(handler, { action: 'rename', from: 'simpleman-plumbing', to: 'taken' })).status, 409, 'rename refuses a short name in use');
    await post(handler, { action: 'create', record: { ...record } });
    const current = await post(handler, { action: 'rename', from: 'legacy-ai', to: 'legacy' });
    assert.equal(current.status, 409, 'the company this deployment runs as keeps its short name');
    assert.match((await current.json()).error, /this deployment runs as/);
    assert.equal((await post(handler, { record: simple })).status, 400, 'a request without an action does nothing');
  } finally { await pg.close(); }
});

test('archive and restore keep the record and return it to where it was', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({ subject: 'owner' }), env: { TENANT_SLUG: 'legacy-ai' } });
  try {
    await post(handler, { action: 'create', record: { ...record, slug: 'psi', status: 'ready' } });
    assert.equal((await post(handler, { action: 'archive', slug: 'psi' })).status, 200);
    let row = (await pg.query(`SELECT status, platform FROM legacy_tenants WHERE slug='psi'`)).rows[0];
    assert.equal(row.status, 'archived'); assert.equal(row.platform.archivedFrom, 'ready');
    const edit = await post(handler, { action: 'update', slug: 'psi', record: { ...record, slug: 'psi', status: 'ready', company: { ...record.company, name: 'PSI' } } });
    assert.equal(edit.status, 200);
    row = (await pg.query(`SELECT status, platform FROM legacy_tenants WHERE slug='psi'`)).rows[0];
    assert.equal(row.status, 'archived', 'an ordinary save does not un-archive');
    assert.equal(row.platform.company.name, 'PSI');
    assert.equal((await (await post(handler, { action: 'restore', slug: 'psi' })).json()).status, 'ready');
    row = (await pg.query(`SELECT status, platform FROM legacy_tenants WHERE slug='psi'`)).rows[0];
    assert.equal(row.status, 'ready'); assert.equal(row.platform.archivedFrom, undefined);
    await post(handler, { action: 'create', record });
    assert.equal((await post(handler, { action: 'archive', slug: 'legacy-ai' })).status, 409, 'the live deployment company is not archived from here');
  } finally { await pg.close(); }
});

test('the owner sign-in returns only to the platform console', async () => {
  const { nextPath } = await import('../src/owner/next.js');
  assert.equal(nextPath('?next=/admin/'), '/admin/');
  assert.equal(nextPath('?next=/admin'), '/admin/');
  for (const bad of ['?next=https://evil.example/', '?next=//evil.example/admin/', '?next=/owner/', '', '?next=']) assert.equal(nextPath(bad), '', bad);
  const html = readFileSync(new URL('../dist/owner/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="console-link" href="\/admin\/" hidden/, 'the workspace links back to the console, shown only to the platform owner');
});

test('the payments form inside a company is its own: its submit and typing never save or dirty the company', async () => {
  const source = await (await import('node:fs/promises')).readFile(new URL('../src/admin/app.js', import.meta.url), 'utf8');
  assert.match(source, /addEventListener\('submit', async event => \{\n  if \(event\.target !== event\.currentTarget\) return;/, 'the company form ignores submits that bubble from the payments form');
  assert.match(source, /addEventListener\('input', event => \{ if \(fromPayments\(event\)\) return;/, 'typing a payment key does not mark the company as changed');
  assert.match(source, /state\.editing\.snapshot = submitted;/, 'what is marked Saved is what was sent, not edits made while saving');
});

test('Legacy AI\'s own company is listed before it has a record, and its first save creates the record', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({ subject: 'owner' }), env: { TENANT_SLUG: 'legacy-ai' } });
  try {
    await post(handler, { action: 'create', record: { ...record, slug: 'precision-sewer', status: 'ready', company: { ...record.company, name: 'Precision Sewer Inspections' } } });
    await post(handler, { action: 'create', record: { ...record, slug: 'live-test-plumbing', status: 'ready', company: { ...record.company, name: 'live-test-plumbing' } } });
    const list = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.equal(list.current, 'legacy-ai');
    assert.deepEqual(list.tenants.map(row => row.slug), ['legacy-ai', 'live-test-plumbing', 'precision-sewer'], 'listed in name order with the others');
    const own = list.tenants.find(row => row.slug === 'legacy-ai');
    assert.equal(own.builtIn, true);
    assert.equal(own.platform.company.name, 'Legacy AI');
    assert.equal(own.platform.company.domain, 'legacyai.space');
    assert.ok(tenantRecordSchema.safeParse(own.platform).success, 'the built-in entry is a valid record, so it can be saved as it stands');
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_tenants WHERE slug='legacy-ai'")).rows[0].n, 0, 'listing it writes nothing');

    const saved = await post(handler, { action: 'update', slug: 'legacy-ai', record: own.platform });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).created, true);
    const row = (await pg.query("SELECT config, platform, status FROM legacy_tenants WHERE slug='legacy-ai'")).rows[0];
    assert.deepEqual(row.config, {}, 'no trade settings are invented');
    assert.equal(row.platform.company.name, 'Legacy AI');
    const after = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.equal(after.tenants.filter(t => t.slug === 'legacy-ai').length, 1, 'one entry, now its record');
    assert.equal(after.tenants.find(t => t.slug === 'legacy-ai').builtIn, undefined);

    const missing = await post(handler, { action: 'update', slug: 'nobody', record: { ...record, slug: 'nobody' } });
    assert.equal(missing.status, 404, 'only this deployment\'s own company may be saved without a row');
  } finally { await pg.close(); }
});

test('a client\'s deployment with no record never lists Legacy AI\'s built-in details', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handler = createAdminTenantsHandler({ getDb: () => db, requireAdmin: async () => ({ subject: 'owner' }), env: { TENANT_SLUG: 'simple-man' } });
  try {
    const list = await (await handler(new Request('https://legacyai.space/api/admin/tenants'))).json();
    assert.equal(list.current, 'simple-man');
    assert.deepEqual(list.tenants, []);
  } finally { await pg.close(); }
});
