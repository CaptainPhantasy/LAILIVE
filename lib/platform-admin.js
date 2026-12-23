import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ownerSession } from './owner-login.js';
import { SLUG_PATTERN, activeSlug, DEFAULT_COMPANY } from './company-record.js';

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

// Plain-words messages: the console shows each one next to its field.
const email = z.string().trim().regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter an email address like name@example.com.');
const httpsUrl = z.string().trim().max(500, 'Keep the link under 500 characters.').refine(value => !value || value.startsWith('https://'), 'Use a link that starts with https://.').default('');
export { SLUG_PATTERN };
const slugField = z.string().trim().regex(SLUG_PATTERN, 'Use 2 to 40 lowercase letters, numbers or hyphens.');
// Pricing on record (Douglas): $100 a month per service; any six services for $499.99 a month.
export const DEFAULT_PLAN = { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 };
export const STATUSES = ['provisioning', 'ready', 'suspended', 'archived'];
export const tenantRecordSchema = z.object({
  slug: slugField,
  status: z.enum(STATUSES).default('provisioning'),
  archivedFrom: z.enum(['provisioning', 'ready', 'suspended']).optional(),
  company: z.object({
    name: z.string().trim().min(2, 'Enter the company name (at least 2 characters).').max(120, 'Keep the name under 120 characters.'),
    domain: z.string().trim().max(200, 'Keep the domain under 200 characters.').default(''),
    logoUrl: httpsUrl,
    brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour like #244337.').default('#244337'),
    timezone: z.string().trim().min(3, 'Choose a time zone.').max(60).default('America/Indianapolis'),
  }).strict(),
  owner: z.object({
    signInEmail: email,
    notificationEmails: z.array(email).max(5, 'Use up to five notification addresses.').default([]),
    mobile: z.string().trim().regex(/^$|^\+1\d{10}$/, 'Enter a US mobile number as +1 and 10 digits.').default(''),
  }).strict(),
  receptionist: z.object({
    name: z.string().trim().min(1, 'Give the receptionist a name.').max(60, 'Keep the name under 60 characters.').default('Darla'),
    enabled: z.boolean().default(true),
    greeting: z.string().trim().max(300, 'Keep the greeting under 300 characters.').default(''),
    hours: z.string().trim().max(200, 'Keep the hours under 200 characters.').default(''),
  }).strict(),
  services: z.object({ enabled: z.array(z.enum(SERVICE_KEYS)).max(10).default([]) }).strict(),
  plan: z.object({ mode: z.enum(['per_service', 'bundle_six']).default(DEFAULT_PLAN.mode), perServiceCents: z.number().int().min(0, 'Enter a price of $0 or more.').max(1000000, 'Enter a price under $10,000.').default(DEFAULT_PLAN.perServiceCents), bundleCents: z.number().int().min(0, 'Enter a price of $0 or more.').max(1000000, 'Enter a price under $10,000.').default(DEFAULT_PLAN.bundleCents) }).strict(),
  readiness: z.object({ record: z.boolean().default(false), database: z.boolean().default(false), deployment: z.boolean().default(false), domain: z.boolean().default(false), phone: z.boolean().default(false), calendar: z.boolean().default(false), notes: z.string().trim().max(2000, 'Keep the notes under 2,000 characters.').default('') }).strict(),
}).strict();

// Legacy AI's own deployment runs on built-in facts until a record is saved for it
// (lib/company-record.js). The console still lists it, so its owner can find it, open its
// Payments and save its record. The entry is built from those same built-in facts and is
// marked builtIn; nothing is written until the owner saves it.
export function builtInRecord(slug) {
  const base = DEFAULT_COMPANY;
  const candidate = {
    slug, status: 'ready',
    company: { ...base.company },
    owner: { signInEmail: base.owner.signInEmail || '', notificationEmails: (base.owner.notificationEmails || []).slice(0, 5), mobile: base.owner.mobile || '' },
    receptionist: { ...base.receptionist },
    services: { enabled: [] }, plan: {}, readiness: {},
  };
  const parsed = tenantRecordSchema.safeParse(candidate);
  return parsed.success ? parsed.data : candidate;
}
const nameOf = row => String(row.platform?.company?.name || row.slug).toLowerCase();

// The company this deployment runs as. Its record feeds the live receptionist and
// documents (lib/company-record.js reads it by this short name), so it is never renamed here.
export const currentSlug = env => activeSlug(env);

const fail = (status, error, extra = {}) => Object.assign(new Error(error), { status, extra });
const issuesOf = error => error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));

// Saving never changes which row a record lives in. "create" refuses a short name that
// is taken; "update" edits the row it names and refuses a different short name in the
// record; "rename" moves the row, its trade intake settings and its FlipSpeak code in one
// statement. Archive and restore keep the record and remember the status to return to.
export function createAdminTenantsHandler({ getDb, requireAdmin, env = process.env } = {}) {
  let ready;
  const ensure = () => ready ||= (async () => {
    await getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now())`));
    // The console keeps its company record in its own column so saving it never
    // overwrites the trade intake configuration stored in config.
    await getDb().execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    await getDb().execute(sql.raw('ALTER TABLE legacy_tenants ENABLE ROW LEVEL SECURITY'));
    // Same definition lib/flipspeak-access.js uses, so a rename can always move the code.
    await getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS flipspeak_access (slug text PRIMARY KEY, code_hash text, enabled boolean NOT NULL DEFAULT false, issued_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz)`));
    await getDb().execute(sql.raw('ALTER TABLE flipspeak_access ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });

  const parseRecord = input => {
    const parsed = tenantRecordSchema.safeParse(input);
    if (!parsed.success) throw fail(400, 'Some fields need attention.', { issues: issuesOf(parsed.error) });
    return parsed.data;
  };
  const rowOf = async slug => (await getDb().execute(sql`SELECT slug, platform, status FROM legacy_tenants WHERE slug=${slug}`)).rows[0];

  const actions = {
    async create(body) {
      const record = parseRecord(body.record);
      if (record.status === 'archived') throw fail(400, 'Some fields need attention.', { issues: [{ path: 'status', message: 'A new company cannot start archived.' }] });
      const saved = (await getDb().execute(sql`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES (${record.slug},'{}'::jsonb,${record.status},${JSON.stringify(record)}::jsonb) ON CONFLICT (slug) DO NOTHING RETURNING slug`)).rows[0];
      if (!saved) throw fail(409, 'Another company already uses that short name.', { issues: [{ path: 'slug', message: 'Another company already uses this short name. Choose a different one.' }] });
      return { ok: true, slug: record.slug, status: record.status };
    },
    async update(body) {
      const slug = String(body.slug || '');
      const record = parseRecord(body.record);
      if (record.slug !== slug) throw fail(400, 'A short name changes only through Rename, so its FlipSpeak code moves with it.', { issues: [{ path: 'slug', message: 'Use Rename to change the short name.' }] });
      const existing = await rowOf(slug);
      if (!existing) {
        if (slug !== currentSlug(env)) throw fail(404, 'That company is no longer in the list. Reload the console.');
        // The first save of this deployment's own company: its record starts here.
        if (record.status === 'archived') throw fail(400, 'Use Archive to archive a company.');
        delete record.archivedFrom;
        await getDb().execute(sql`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES (${slug},'{}'::jsonb,${record.status},${JSON.stringify(record)}::jsonb) ON CONFLICT (slug) DO UPDATE SET platform=excluded.platform, status=excluded.status, updated_at=now()`);
        return { ok: true, slug, status: record.status, created: true };
      }
      // Archive state is kept by its own actions, not by an ordinary save.
      const previous = existing.platform || {};
      if (previous.status === 'archived') { record.status = 'archived'; if (previous.archivedFrom) record.archivedFrom = previous.archivedFrom; }
      else if (record.status === 'archived') throw fail(400, 'Use Archive to archive a company.');
      else delete record.archivedFrom;
      await getDb().execute(sql`UPDATE legacy_tenants SET platform=${JSON.stringify(record)}::jsonb, status=${record.status}, updated_at=now() WHERE slug=${slug}`);
      return { ok: true, slug, status: record.status };
    },
    async rename(body) {
      const from = String(body.from || '');
      const to = String(body.to || '').trim();
      if (!SLUG_PATTERN.test(to)) throw fail(400, 'Some fields need attention.', { issues: [{ path: 'slug', message: 'Use 2 to 40 lowercase letters, numbers or hyphens.' }] });
      if (from === currentSlug(env)) throw fail(409, 'This is the company this deployment runs as. Its short name is fixed so the receptionist and documents keep finding it.');
      if (from === to) return { ok: true, slug: to };
      if (!(await rowOf(from))) throw fail(404, 'That company is no longer in the list. Reload the console.');
      if (await rowOf(to)) throw fail(409, 'Another company already uses that short name.', { issues: [{ path: 'slug', message: 'Another company already uses this short name.' }] });
      // One statement, so the record and its FlipSpeak code move together or not at all.
      const moved = (await getDb().execute(sql`WITH moved AS (UPDATE legacy_tenants SET slug=${to}, config=CASE WHEN jsonb_typeof(config)='object' AND config->>'slug' IS NOT NULL THEN jsonb_set(config, '{slug}', to_jsonb(${to}::text)) ELSE config END, platform=CASE WHEN platform IS NULL THEN NULL ELSE jsonb_set(platform, '{slug}', to_jsonb(${to}::text)) END, updated_at=now() WHERE slug=${from} RETURNING slug), code AS (UPDATE flipspeak_access SET slug=${to}, updated_at=now() WHERE slug=${from} AND EXISTS (SELECT 1 FROM moved) RETURNING slug) SELECT (SELECT count(*) FROM moved)::int AS records, (SELECT count(*) FROM code)::int AS codes`)).rows[0];
      if (!moved?.records) throw fail(409, 'The rename did not go through. Reload the console and try again.');
      return { ok: true, slug: to, movedCode: Boolean(moved.codes) };
    },
    async archive(body) {
      const slug = String(body.slug || '');
      if (slug === currentSlug(env)) throw fail(409, 'This is the company this deployment runs as, so it stays in service. Pause it instead.');
      const existing = await rowOf(slug);
      if (!existing?.platform) throw fail(404, 'That company is no longer in the list. Reload the console.');
      const previous = existing.platform;
      if (previous.status === 'archived') return { ok: true, slug, status: 'archived' };
      const record = { ...previous, status: 'archived', archivedFrom: STATUSES.slice(0, 3).includes(previous.status) ? previous.status : 'provisioning' };
      await getDb().execute(sql`UPDATE legacy_tenants SET platform=${JSON.stringify(record)}::jsonb, status='archived', updated_at=now() WHERE slug=${slug}`);
      return { ok: true, slug, status: 'archived' };
    },
    async restore(body) {
      const slug = String(body.slug || '');
      const existing = await rowOf(slug);
      if (!existing?.platform) throw fail(404, 'That company is no longer in the list. Reload the console.');
      const { archivedFrom, ...rest } = existing.platform;
      if (rest.status !== 'archived') return { ok: true, slug, status: rest.status };
      const record = { ...rest, status: archivedFrom || 'provisioning' };
      await getDb().execute(sql`UPDATE legacy_tenants SET platform=${JSON.stringify(record)}::jsonb, status=${record.status}, updated_at=now() WHERE slug=${slug}`);
      return { ok: true, slug, status: record.status };
    },
  };

  return async request => {
    try {
      await requireAdmin(request);
      await ensure();
      if (request.method === 'GET') {
        const rows = (await getDb().execute(sql`SELECT slug, platform, status, updated_at FROM legacy_tenants ORDER BY lower(coalesce(platform->'company'->>'name', slug))`)).rows;
        const current = currentSlug(env);
        // Only Legacy AI's own deployment has built-in facts; a client's deployment
        // with no record never borrows them.
        if (current === 'legacy-ai' && !rows.some(row => row.slug === current)) {
          rows.push({ slug: current, platform: builtInRecord(current), status: 'ready', updated_at: null, builtIn: true });
          rows.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
        }
        return json({ tenants: rows, current });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 40000) return json({ error: 'Too large.' }, 413);
      let body; try { body = JSON.parse(raw || '{}'); } catch { return json({ error: 'Bad request.' }, 400); }
      const run = actions[body?.action];
      if (!run) return json({ error: 'Reload the console: this page is out of date.' }, 400);
      return json(await run(body));
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      if (status === 500) return json({ error: 'The company record could not be saved.' }, 500);
      return json({ error: error.message, ...(error.extra || {}) }, status);
    }
  };
}
