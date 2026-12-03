import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ownerSession } from './owner-login.js';

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const SERVICE_KEYS = ['receptionist', 'personal_assistant', 'calendar_booking', 'invoicing_assistant', 'media_content'];

// The platform console is Douglas's seat. It opens with his own /owner sign-in on this
// deployment (the password he set with his phone PIN): there is no second password, no
// one-time setup and nothing to claim first. Only owner sessions whose subject is on
// the allowlist pass; the default allowlist is this deployment's own owner. A session
// for anyone else (a future company owner, a link token of any other scope) is refused
// with 403 on the page and on every /api/admin/* call.
// PLATFORM_ADMIN_SUBJECTS (comma separated) can narrow or widen it; empty means nobody.
export const platformAdminSubjects = env => String(env.PLATFORM_ADMIN_SUBJECTS ?? 'owner').split(',').map(value => value.trim()).filter(Boolean);

export function adminAccess(request, env = process.env, now = Date.now()) {
  if (!env.RECEPTIONIST_SESSION_SECRET) return { status: 503, session: null };
  const session = ownerSession(request, env.RECEPTIONIST_SESSION_SECRET, now);
  if (!session) return { status: 401, session: null };
  if (!platformAdminSubjects(env).includes(String(session.subject || ''))) return { status: 403, session: null };
  return { status: 200, session };
}

export function createAdminAuth({ env = process.env, now = Date.now } = {}) {
  return async request => {
    const { status, session } = adminAccess(request, env, now());
    if (session) return session;
    const message = status === 403 ? 'This sign-in cannot open the platform console.' : status === 503 ? 'Sign-in is not configured.' : 'Sign in at /owner to open the platform console.';
    const error = new Error(message); error.status = status; throw error;
  };
}

// GET /api/admin/login: tells the console page whether this browser may open it.
export function createAdminStatusHandler({ env = process.env, now = Date.now } = {}) {
  return async request => {
    if (request.method !== 'GET') return json({ error: 'Method not allowed. Sign in at /owner.' }, 405, { Allow: 'GET' });
    const { status } = adminAccess(request, env, now());
    return json({ admin: status === 200, signedIn: status === 200 || status === 403 });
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
