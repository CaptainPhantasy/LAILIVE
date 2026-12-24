import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';
import { createAdminFlipspeakHandler, createFlipspeakAccessHandler, createVercelOidcVerifier, hashCode, newCode, FLIPSPEAK_AUDIENCE } from '../lib/flipspeak-access.js';
import { createAdminTenantsHandler } from '../lib/platform-admin.js';

const admin = async () => ({ subject: 'platform-admin' });
const record = (slug, name, status = 'ready') => ({
  slug, status,
  company: { name, domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' },
  owner: { signInEmail: 'owner@example.test', notificationEmails: [], mobile: '' },
  receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' },
  services: { enabled: [] },
  plan: { mode: 'per_service', perServiceCents: 9900, bundleCents: 49999 },
  readiness: { record: false, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' },
});
const post = (url, body, headers = {}) => new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function setup() {
  const pg = new PGlite(); const db = drizzle(pg);
  const tenants = createAdminTenantsHandler({ getDb: () => db, requireAdmin: admin });
  for (const r of [record('rr-pros', 'Restore & Renew Pros'), record('simple-man', 'Simple Man Plumbing')]) {
    assert.equal((await tenants(post('https://legacyai.space/api/admin/tenants', { action: 'create', record: r }))).status, 200);
  }
  const console_ = createAdminFlipspeakHandler({ getDb: () => db, requireAdmin: admin });
  const access = createFlipspeakAccessHandler({ getDb: () => db, verifyCaller: async () => ({}) });
  return { pg, db, tenants, console_, access };
}

test('FlipSpeak can create the company table first, with row-level security on', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const access = createFlipspeakAccessHandler({ getDb: () => db, verifyCaller: async () => ({}) });
    assert.equal((await access(post('https://legacyai.space/api/flipspeak/access', { slug: 'none' }))).status, 200);
    const rows = (await pg.query(`SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('legacy_tenants', 'flipspeak_access') ORDER BY relname`)).rows;
    assert.deepEqual(rows, [{ relname: 'flipspeak_access', relrowsecurity: true }, { relname: 'legacy_tenants', relrowsecurity: true }]);
  } finally { await pg.close(); }
});

test('codes avoid look-alike characters and hash the same way FlipSpeak does', () => {
  const code = newCode();
  assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.equal(hashCode(code.toLowerCase().replace(/-/g, ' ')), hashCode(code));
  // FlipSpeak's built-in hash of ABCD-EFGH-JKLM: SHA-256 of "ABCDEFGHJKLM".
  assert.equal(hashCode('abcd-efgh-jklm'), '3f63d25fcb898ecfd6c2e2322bfdb11f44fe17dd0dc359e70b7246224bb223e9');
});

test('the console issues a company code once, stores only its hash, and FlipSpeak signs in with it', async () => {
  const { pg, db, console_, access } = await setup();
  try {
    const list = await (await console_(new Request('https://legacyai.space/api/admin/flipspeak'))).json();
    assert.deepEqual(list.tenants.map(t => [t.slug, t.name, t.enabled, t.hasCode, t.live]), [['rr-pros', 'Restore & Renew Pros', false, false, false], ['simple-man', 'Simple Man Plumbing', false, false, false]]);

    const issued = await (await console_(post('https://legacyai.space/api/admin/flipspeak', { slug: 'rr-pros', action: 'issue' }))).json();
    assert.match(issued.code, /^.{4}-.{4}-.{4}$/);
    assert.equal(issued.tenant.live, true);
    const stored = (await db.execute(sql`SELECT code_hash FROM flipspeak_access WHERE slug = 'rr-pros'`)).rows[0].code_hash;
    assert.equal(stored, hashCode(issued.code));
    assert.ok(!JSON.stringify((await (await console_(new Request('https://legacyai.space/api/admin/flipspeak'))).json())).includes(issued.code), 'the list never repeats the code');

    const signIn = await access(post('https://legacyai.space/api/flipspeak/access', { code: issued.code.toLowerCase() }));
    assert.equal(signIn.status, 200);
    assert.deepEqual((await signIn.json()).account, { slug: 'rr-pros', name: 'Restore & Renew Pros' });
    assert.equal((await (await access(post('https://legacyai.space/api/flipspeak/access', { slug: 'rr-pros' }))).json()).active, true);
    const used = await (await console_(new Request('https://legacyai.space/api/admin/flipspeak'))).json();
    assert.ok(used.tenants.find(t => t.slug === 'rr-pros').lastUsedAt);
    assert.equal((await access(post('https://legacyai.space/api/flipspeak/access', { code: 'WRONG-CODE-HERE' }))).status, 404);
  } finally { await pg.close(); }
});

test('switching off, suspending the company, or reissuing cuts the old code off', async () => {
  const { pg, tenants, console_, access } = await setup();
  const signIn = code => access(post('https://legacyai.space/api/flipspeak/access', { code }));
  const active = async slug => (await (await access(post('https://legacyai.space/api/flipspeak/access', { slug }))).json()).active;
  const act = (slug, action) => console_(post('https://legacyai.space/api/admin/flipspeak', { slug, action }));
  try {
    const first = (await (await act('simple-man', 'issue')).json()).code;
    assert.equal((await act('simple-man', 'off')).status, 200);
    assert.equal((await signIn(first)).status, 404);
    assert.equal(await active('simple-man'), false);
    assert.equal((await act('simple-man', 'on')).status, 200);
    assert.equal((await signIn(first)).status, 200);

    assert.equal((await tenants(post('https://legacyai.space/api/admin/tenants', { action: 'update', slug: 'simple-man', record: record('simple-man', 'Simple Man Plumbing', 'suspended') }))).status, 200);
    assert.equal((await signIn(first)).status, 404);
    assert.equal(await active('simple-man'), false);
    // A trade intake save resets the status column to 'ready'; the console's status still holds.
    await pg.exec(`UPDATE legacy_tenants SET status = 'ready' WHERE slug = 'simple-man'`);
    assert.equal((await signIn(first)).status, 404);
    assert.equal(await active('simple-man'), false);
    assert.equal((await tenants(post('https://legacyai.space/api/admin/tenants', { action: 'update', slug: 'simple-man', record: record('simple-man', 'Simple Man Plumbing', 'ready') }))).status, 200);

    const second = (await (await act('simple-man', 'issue')).json()).code;
    assert.notEqual(second, first);
    assert.equal((await signIn(first)).status, 404);
    assert.equal((await signIn(second)).status, 200);

    assert.equal((await act('rr-pros', 'on')).status, 409, 'no code issued yet');
    assert.equal((await act('nobody', 'issue')).status, 404, 'company must exist');
    assert.equal((await act('rr-pros', 'delete')).status, 400);
  } finally { await pg.close(); }
});

test('the console API refuses anyone but the platform admin, and only takes JSON', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const denied = createAdminFlipspeakHandler({ getDb: () => db, requireAdmin: async () => { const e = new Error('Sign in to the platform console.'); e.status = 401; throw e; } });
    assert.equal((await denied(new Request('https://legacyai.space/api/admin/flipspeak'))).status, 401);
    const handler = createAdminFlipspeakHandler({ getDb: () => db, requireAdmin: admin });
    const form = new Request('https://legacyai.space/api/admin/flipspeak', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'slug=x&action=issue' });
    assert.equal((await handler(form)).status, 415);
  } finally { await pg.close(); }
});

test('only FlipSpeak\'s own Vercel deployment may ask', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const issuer = 'https://oidc.vercel.com/legacy-floydslabs';
  const verify = createVercelOidcVerifier({ env: {}, jwks });
  const token = (claims, { aud = FLIPSPEAK_AUDIENCE, iss = issuer, key = privateKey } = {}) => new SignJWT({ project_id: 'prj_0b9Peg1VAgdlzSAdJbGxCIW4jQfe', environment: 'production', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(key);
  const req = t => new Request('https://legacyai.space/api/flipspeak/access', { method: 'POST', headers: { authorization: `Bearer ${t}` } });

  assert.equal((await verify(req(await token({})))).project_id, 'prj_0b9Peg1VAgdlzSAdJbGxCIW4jQfe');
  assert.ok(await verify(req(await token({ environment: 'preview' }))));
  for (const bad of [
    await token({ project_id: 'prj_someone_else' }),
    await token({ environment: 'development' }),
    await token({}, { aud: 'https://vercel.com/legacy-floydslabs' }),
    await token({}, { iss: 'https://oidc.vercel.com/other-team' }),
    await token({}, { key: (await generateKeyPair('RS256')).privateKey }),
  ]) await assert.rejects(verify(req(bad)), error => error.status === 401);
  await assert.rejects(verify(new Request('https://legacyai.space/api/flipspeak/access', { method: 'POST' })), error => error.status === 401);

  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const access = createFlipspeakAccessHandler({ getDb: () => db, verifyCaller: verify });
    const anon = await access(post('https://legacyai.space/api/flipspeak/access', { code: 'ABCD-EFGH-JKLM' }));
    assert.equal(anon.status, 401);
  } finally { await pg.close(); }
});

test('the console page has a FlipSpeak card wired to its API', () => {
  const html = readFileSync(new URL('../dist/admin/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="flipspeak"/);
  const app = readFileSync(new URL('../src/admin/app.js', import.meta.url), 'utf8');
  assert.match(app, /mountFlipspeakPanel/);
  const panel = readFileSync(new URL('../src/shared/flipspeak-panel.js', import.meta.url), 'utf8');
  assert.match(panel, /\/api\/admin\/flipspeak/);
});
