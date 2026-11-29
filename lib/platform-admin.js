import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { signOwnerToken, readOwnerToken } from './owner-documents-core.js';
import { ownerSession } from './owner-login.js';

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export const ADMIN_COOKIE = 'platform_admin_session';
const SESSION_MS = 12 * 3600000;
const SERVICE_KEYS = ['receptionist', 'personal_assistant', 'calendar_booking', 'invoicing_assistant', 'media_content'];

const readCookie = (request, name) => {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const at = part.indexOf('=');
    if (at !== -1 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim());
  }
  return '';
};
const cookieHeader = (value, maxAgeSeconds) => `${ADMIN_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;

export function hashAdminPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(String(password), salt, 32).toString('hex')}`;
}
const matches = (password, encoded) => {
  if (typeof encoded !== 'string' || !encoded.includes(':')) return false;
  const [salt, hex] = encoded.split(':');
  let actual;
  try { actual = scryptSync(String(password), salt, 32); } catch { return false; }
  const expected = Buffer.from(hex, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

export function adminSession(request, secret, now = Date.now()) {
  const session = readOwnerToken(readCookie(request, ADMIN_COOKIE), secret, now);
  return session?.scope === 'platform-admin' ? session : null;
}
export function createAdminAuth({ env = process.env, now = Date.now } = {}) {
  return async request => {
    const session = adminSession(request, env.RECEPTIONIST_SESSION_SECRET, now());
    if (!session) { const error = new Error('Sign in to the platform console.'); error.status = 401; throw error; }
    return session;
  };
}

async function ensureAdminSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS platform_admin_login_attempts (id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw('ALTER TABLE platform_admin_login_attempts ENABLE ROW LEVEL SECURITY'));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS platform_admin_login (id text PRIMARY KEY, password_hash text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw('ALTER TABLE platform_admin_login ENABLE ROW LEVEL SECURITY'));
}
async function adminHashFromDb(db) {
  await ensureAdminSchema(db);
  return (await db.execute(sql`SELECT password_hash FROM platform_admin_login WHERE id='admin'`)).rows[0]?.password_hash || '';
}

export function createAdminSetupHandler({ getDb, env = process.env, now = Date.now } = {}) {
  return async request => {
    try {
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      if (!env.RECEPTIONIST_SESSION_SECRET) return json({ error: 'Platform admin sign-in is not configured.' }, 503);
      if (env.PLATFORM_ADMIN_PASSWORD_HASH || await adminHashFromDb(getDb())) return json({ error: 'The admin password is already set.' }, 409);
      if (!ownerSession(request, env.RECEPTIONIST_SESSION_SECRET, now())) return json({ error: 'Sign in to the owner workspace first.' }, 401);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 4000) return json({ error: 'Too large.' }, 413);
      const body = JSON.parse(raw || '{}');
      const password = typeof body.password === 'string' ? body.password : '';
      if (password.length < 10 || password.length > 200) return json({ error: 'Choose a password between 10 and 200 characters.' }, 400);
      if (body.confirm !== password) return json({ error: 'The two passwords did not match.' }, 400);
      await getDb().execute(sql`INSERT INTO platform_admin_login(id,password_hash) VALUES ('admin',${hashAdminPassword(password)}) ON CONFLICT (id) DO NOTHING`);
      const saved = await adminHashFromDb(getDb());
      if (!saved || !matches(password, saved)) return json({ error: 'The admin password was already set by another attempt.' }, 409);
      const session = signOwnerToken({ subject: 'platform-admin', scope: 'platform-admin', exp: now() + SESSION_MS }, env.RECEPTIONIST_SESSION_SECRET);
      return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader(session, Math.floor(SESSION_MS / 1000)) });
    } catch { return json({ error: 'The admin password could not be set.' }, 500); }
  };
}

export function createAdminLoginHandler({ getDb, env = process.env, now = Date.now } = {}) {
  let ready;
  const ensure = () => ready ||= ensureAdminSchema(getDb()).catch(error => { ready = null; throw error; });
  // Reserve before checking the hash, under an advisory lock, so parallel guesses
  // cannot all read the same count and slip past the cap. A success releases its slot.
  const reserveAttempt = async () => {
    await ensure();
    return getDb().transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(867530902)`);
      const result = await tx.execute(sql`INSERT INTO platform_admin_login_attempts(created_at) SELECT now() WHERE (SELECT count(*) FROM platform_admin_login_attempts WHERE created_at > now() - interval '1 hour') < 10 RETURNING id`);
      return result.rows[0]?.id ?? null;
    });
  };
  return async request => {
    try {
      if (request.method === 'DELETE') return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader('', 0) });
      if (request.method === 'GET') {
        let stored = '';
        try { stored = await adminHashFromDb(getDb()); } catch { /* the env hash still answers */ }
        return json({ configured: Boolean(env.PLATFORM_ADMIN_PASSWORD_HASH || stored), ownerSignedIn: Boolean(ownerSession(request, env.RECEPTIONIST_SESSION_SECRET, now())) });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      if (!env.RECEPTIONIST_SESSION_SECRET) return json({ error: 'Platform admin sign-in is not configured.' }, 503);
      let stored = '';
      try { stored = await adminHashFromDb(getDb()); } catch { /* treated as not configured */ }
      const effective = env.PLATFORM_ADMIN_PASSWORD_HASH || stored;
      if (!effective) return json({ error: 'The platform admin password is not set. Open /admin while signed into the owner workspace to set it.' }, 503);
      const reservation = await reserveAttempt();
      if (!reservation) return json({ error: 'Too many attempts. Wait an hour.' }, 429);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 4000) return json({ error: 'Too large.' }, 413);
      const body = JSON.parse(raw || '{}');
      if (!matches(typeof body.password === 'string' ? body.password : '', effective)) return json({ error: 'That password did not match.' }, 403);
      await getDb().execute(sql`DELETE FROM platform_admin_login_attempts WHERE id=${reservation}`).catch(() => {});
      const session = signOwnerToken({ subject: 'platform-admin', scope: 'platform-admin', exp: now() + SESSION_MS }, env.RECEPTIONIST_SESSION_SECRET);
      return json({ ok: true }, 200, { 'Set-Cookie': cookieHeader(session, Math.floor(SESSION_MS / 1000)) });
    } catch { return json({ error: 'Platform admin sign-in failed.' }, 500); }
  };
}

const email = z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Use a valid email address.');
const httpsUrl = z.string().trim().max(500).refine(value => !value || value.startsWith('https://'), 'Use an https URL.').default('');
export const tenantRecordSchema = z.object({
  slug: z.string().trim().regex(/^[a-z0-9-]{2,40}$/, 'Use lowercase letters, numbers, or hyphens (2-40 characters).'),
  status: z.enum(['provisioning', 'ready', 'suspended', 'archived']).default('provisioning'),
  company: z.object({
    name: z.string().trim().min(2).max(120),
    domain: z.string().trim().max(200).default(''),
    logoUrl: httpsUrl,
    brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a #rrggbb color.').default('#244337'),
    timezone: z.string().trim().min(3).max(60).default('America/Indianapolis'),
  }).strict(),
  owner: z.object({
    signInEmail: email,
    notificationEmails: z.array(email).max(5).default([]),
    mobile: z.string().trim().regex(/^$|^\+1\d{10}$/, 'Use +1 and 10 digits.').default(''),
  }).strict(),
  receptionist: z.object({
    name: z.string().trim().min(1).max(60).default('Darla'),
    enabled: z.boolean().default(true),
    greeting: z.string().trim().max(300).default(''),
    hours: z.string().trim().max(200).default(''),
  }).strict(),
  services: z.object({ enabled: z.array(z.enum(SERVICE_KEYS)).max(10).default([]) }).strict(),
  plan: z.object({ mode: z.enum(['per_service', 'bundle_six']).default('per_service'), perServiceCents: z.number().int().min(0).max(1000000).default(9900), bundleCents: z.number().int().min(0).max(1000000).default(49999) }).strict(),
  readiness: z.object({ record: z.boolean().default(false), database: z.boolean().default(false), deployment: z.boolean().default(false), domain: z.boolean().default(false), phone: z.boolean().default(false), calendar: z.boolean().default(false), notes: z.string().trim().max(2000).default('') }).strict(),
}).strict();

export function createAdminTenantsHandler({ getDb, requireAdmin, env = process.env } = {}) {
  let ready;
  const ensure = () => ready ||= (async () => {
    await getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now())`));
    // The console keeps its company record in its own column so saving it never
    // overwrites the trade intake configuration stored in config.
    await getDb().execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    await getDb().execute(sql.raw('ALTER TABLE legacy_tenants ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  return async request => {
    try {
      await requireAdmin(request);
      await ensure();
      if (request.method === 'GET') {
        const rows = (await getDb().execute(sql`SELECT slug, platform, status, updated_at FROM legacy_tenants ORDER BY updated_at DESC`)).rows;
        return json({ tenants: rows });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 40000) return json({ error: 'Too large.' }, 413);
      const parsed = tenantRecordSchema.safeParse(JSON.parse(raw || '{}'));
      if (!parsed.success) return json({ error: 'The company record is incomplete.', issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) }, 400);
      const record = parsed.data;
      await getDb().execute(sql`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES (${record.slug},'{}'::jsonb,${record.status},${JSON.stringify(record)}::jsonb) ON CONFLICT (slug) DO UPDATE SET platform=${JSON.stringify(record)}::jsonb,status=${record.status},updated_at=now()`);
      return json({ ok: true, slug: record.slug, status: record.status });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The company record could not be saved.' }, status);
    }
  };
}
