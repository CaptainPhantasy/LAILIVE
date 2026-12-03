import { createHash, randomInt } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// FlipSpeak access, managed per company from the platform console.
// The console issues each company one crew code for FlipSpeak (the translation app
// included with LAILIVE), switches it on or off, and shows when it was last used.
// Only a SHA-256 of the code is stored; the code itself is shown once, when issued.
// The FlipSpeak app asks this deployment whether a code or a company is allowed,
// proving who it is with its own Vercel OIDC token, so no shared secret exists.

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

export const FLIPSPEAK_AUDIENCE = 'lailive-flipspeak';
const LIVE_STATUSES = ['provisioning', 'ready'];
// No look-alike characters (0/O, 1/I/L), so a code reads cleanly over the phone.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const normalizeCode = code => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Same hash FlipSpeak uses for its built-in codes.
export const hashCode = code => createHash('sha256').update(normalizeCode(code)).digest('hex');
export function newCode() {
  const raw = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

// A company's lifecycle status is the console record's (platform.status). The status
// column is also reset to 'ready' by trade intake saves, so it is only a fallback.
function ensureSchema(getDb) {
  let ready;
  return () => ready ||= (async () => {
    const db = getDb();
    // Same definition the company-record handler uses, so either can create it first.
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now())`));
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ENABLE ROW LEVEL SECURITY'));
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS flipspeak_access (slug text PRIMARY KEY, code_hash text, enabled boolean NOT NULL DEFAULT false, issued_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz)`));
    await db.execute(sql.raw('CREATE UNIQUE INDEX IF NOT EXISTS flipspeak_access_code_hash ON flipspeak_access (code_hash) WHERE code_hash IS NOT NULL'));
    await db.execute(sql.raw('ALTER TABLE flipspeak_access ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
}

const iso = value => value ? new Date(value).toISOString() : null;
const view = row => ({
  slug: row.slug,
  name: row.name || row.slug,
  status: row.status,
  enabled: Boolean(row.enabled),
  hasCode: Boolean(row.has_code),
  issuedAt: iso(row.issued_at),
  lastUsedAt: iso(row.last_used_at),
  live: Boolean(row.enabled && row.has_code && LIVE_STATUSES.includes(row.status)),
});

async function listAccess(db) {
  const rows = (await db.execute(sql`SELECT t.slug, coalesce(t.platform->>'status', t.status) AS status, t.platform->'company'->>'name' AS name, a.enabled, a.issued_at, a.last_used_at, (a.code_hash IS NOT NULL) AS has_code FROM legacy_tenants t LEFT JOIN flipspeak_access a ON a.slug = t.slug ORDER BY lower(coalesce(t.platform->'company'->>'name', t.slug))`)).rows;
  return rows.map(view);
}

async function readBody(request, limit = 2000) {
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) { const error = new Error('Send JSON.'); error.status = 415; throw error; }
  const raw = await request.text();
  if (Buffer.byteLength(raw) > limit) { const error = new Error('Too large.'); error.status = 413; throw error; }
  try { return JSON.parse(raw || '{}'); } catch { const error = new Error('Bad request.'); error.status = 400; throw error; }
}

/** Console API: GET lists every company's FlipSpeak state; POST {slug, action: 'issue'|'on'|'off'} changes one. */
export function createAdminFlipspeakHandler({ getDb, requireAdmin }) {
  const ensure = ensureSchema(getDb);
  return async request => {
    try {
      await requireAdmin(request);
      await ensure();
      const db = getDb();
      if (request.method === 'GET') return json({ tenants: await listAccess(db) });
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const body = await readBody(request);
      const slug = typeof body.slug === 'string' ? body.slug : '';
      const tenant = (await db.execute(sql`SELECT slug FROM legacy_tenants WHERE slug = ${slug}`)).rows[0];
      if (!tenant) return json({ error: 'Save the company record first.' }, 404);
      let code = null;
      if (body.action === 'issue') {
        code = newCode();
        // A new code replaces the old one, which stops working at once.
        await db.execute(sql`INSERT INTO flipspeak_access (slug, code_hash, enabled, issued_at, updated_at) VALUES (${slug}, ${hashCode(code)}, true, now(), now()) ON CONFLICT (slug) DO UPDATE SET code_hash = EXCLUDED.code_hash, enabled = true, issued_at = now(), updated_at = now()`);
      } else if (body.action === 'on' || body.action === 'off') {
        const current = (await db.execute(sql`SELECT code_hash FROM flipspeak_access WHERE slug = ${slug}`)).rows[0];
        if (body.action === 'on' && !current?.code_hash) return json({ error: 'Issue a code first.' }, 409);
        await db.execute(sql`UPDATE flipspeak_access SET enabled = ${body.action === 'on'}, updated_at = now() WHERE slug = ${slug}`);
      } else {
        return json({ error: 'Unknown action.' }, 400);
      }
      const tenants = await listAccess(db);
      return json({ tenant: tenants.find(t => t.slug === slug), ...(code ? { code } : {}) });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 500 ? 'FlipSpeak access could not be changed.' : error.message }, status);
    }
  };
}

/**
 * Checks that a request comes from the FlipSpeak app's own Vercel deployment: a Vercel OIDC
 * token for FlipSpeak's project, asked for with this audience. Defaults name the FlipSpeak
 * project on the Legacy AI Vercel team; env vars can override them.
 */
export function createVercelOidcVerifier({ env = process.env, jwks } = {}) {
  const issuer = env.FLIPSPEAK_OIDC_ISSUER || 'https://oidc.vercel.com/legacy-floydslabs';
  const projectId = env.FLIPSPEAK_PROJECT_ID || 'prj_0b9Peg1VAgdlzSAdJbGxCIW4jQfe';
  const environments = (env.FLIPSPEAK_ENVIRONMENTS || 'production,preview').split(',').map(value => value.trim()).filter(Boolean);
  const keys = jwks || createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`));
  return async request => {
    const match = /^Bearer (.+)$/.exec(request.headers.get('authorization') || '');
    const deny = () => { const error = new Error('Not allowed.'); error.status = 401; return error; };
    if (!match) throw deny();
    let payload;
    try {
      ({ payload } = await jwtVerify(match[1], keys, { issuer, audience: FLIPSPEAK_AUDIENCE, algorithms: ['RS256'] }));
    } catch { throw deny(); }
    if (payload.project_id !== projectId || !environments.includes(payload.environment)) throw deny();
    return payload;
  };
}

/**
 * FlipSpeak's questions: POST {code} returns the company that code signs in, if it may;
 * POST {slug} says whether that company still has access (checked on each session).
 */
export function createFlipspeakAccessHandler({ getDb, verifyCaller }) {
  const ensure = ensureSchema(getDb);
  return async request => {
    try {
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      await verifyCaller(request);
      await ensure();
      const db = getDb();
      const body = await readBody(request);
      if (typeof body.code === 'string') {
        if (normalizeCode(body.code).length < 6) return json({ error: 'Not recognized.' }, 404);
        const row = (await db.execute(sql`SELECT a.slug, t.platform->'company'->>'name' AS name FROM flipspeak_access a JOIN legacy_tenants t ON t.slug = a.slug WHERE a.code_hash = ${hashCode(body.code)} AND a.enabled AND coalesce(t.platform->>'status', t.status) IN ('provisioning', 'ready')`)).rows[0];
        if (!row) return json({ error: 'Not recognized.' }, 404);
        await db.execute(sql`UPDATE flipspeak_access SET last_used_at = now() WHERE slug = ${row.slug}`);
        return json({ account: { slug: row.slug, name: row.name || row.slug } });
      }
      if (typeof body.slug === 'string') {
        const row = (await db.execute(sql`SELECT a.enabled, (a.code_hash IS NOT NULL) AS has_code, coalesce(t.platform->>'status', t.status) AS status, t.platform->'company'->>'name' AS name FROM flipspeak_access a JOIN legacy_tenants t ON t.slug = a.slug WHERE a.slug = ${body.slug}`)).rows[0];
        const active = Boolean(row?.enabled && row.has_code && LIVE_STATUSES.includes(row.status));
        return json({ active, name: active ? row.name || body.slug : null });
      }
      return json({ error: 'Bad request.' }, 400);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      if (status === 500) console.error(JSON.stringify({ event: 'flipspeak_access_failed', error: String(error).slice(0, 200) }));
      return json({ error: status === 500 ? 'Unavailable.' : error.message }, status);
    }
  };
}
