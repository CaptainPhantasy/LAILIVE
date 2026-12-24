import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { companyName, email, issuesOf, mobile, slugField } from '../../lib/company-schema.js';
import { answer, fail, json, readChange } from './http.js';
import { ensureStore, logEvent } from './store.js';

// The client list. What each client's receptionist, documents and notices run on is not
// here: that lives in the client's own install, on its Company details page. This list holds
// what the administrator needs to look after the client: who they are, where their install
// is, what they pay for and how far their setup has got.
export const STATUSES = ['waiting', 'provisioning', 'ready', 'suspended', 'archived'];
export const SERVICE_KEYS = ['receptionist', 'personal_assistant', 'calendar_booking', 'invoicing_assistant', 'media_content'];
export const DEFAULT_PLAN = { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 };
export const SETUP_STEPS = ['record', 'database', 'deployment', 'domain', 'phone', 'calendar'];

// An install's address: a plain https site name and nothing else. Names that only mean
// something inside a network, and bare numbers, are refused, because the console's server
// calls this address itself.
export function cleanAddress(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)) return null;
  if (/\.(local|localhost|internal|lan|home|test|invalid|example|onion|arpa|ts\.net)$/.test(host)) return null;
  return `https://${host}`;
}

const price = z.number().int().min(0, 'Enter a price of $0 or more.').max(1000000, 'Enter a price under $10,000.');
export const clientSchema = z.object({
  slug: slugField,
  status: z.enum(STATUSES).default('waiting'),
  archivedFrom: z.enum(STATUSES.slice(0, 4)).optional(),
  company: z.object({ name: companyName }).strict(),
  address: z.string().max(260).default('').transform((value, context) => {
    const address = cleanAddress(value);
    if (address === null) { context.addIssue({ code: 'custom', message: 'Enter the web address of their install, like https://example.com, with nothing after it.' }); return z.NEVER; }
    return address;
  }),
  contact: z.object({ name: z.string().trim().max(120, 'Keep the name under 120 characters.').default(''), email: z.union([z.literal(''), email]).default(''), mobile }).strict(),
  services: z.object({ enabled: z.array(z.enum(SERVICE_KEYS)).max(10).default([]) }).strict(),
  plan: z.object({ mode: z.enum(['per_service', 'bundle_six']).default(DEFAULT_PLAN.mode), perServiceCents: price.default(DEFAULT_PLAN.perServiceCents), bundleCents: price.default(DEFAULT_PLAN.bundleCents) }).strict(),
  readiness: z.object({ ...Object.fromEntries(SETUP_STEPS.map(step => [step, z.boolean().default(false)])), notes: z.string().trim().max(2000, 'Keep the notes under 2,000 characters.').default('') }).strict(),
}).strict().superRefine((record, context) => {
  if (['ready', 'suspended'].includes(record.status) && !record.address) context.addIssue({ code: 'custom', path: ['address'], message: 'A client that is live or paused needs the address of its install.' });
});

const parse = input => {
  const parsed = clientSchema.safeParse(input);
  if (!parsed.success) throw fail(400, 'Some fields need attention.', { issues: issuesOf(parsed.error) });
  return parsed.data;
};
const taken = (path, message) => fail(409, message, { issues: [{ path, message }] });
const gone = () => fail(404, 'That client is no longer in the list. Reload the console.');

export async function clientBySlug(db, slug) {
  const row = (await db.execute(sql`SELECT slug, platform, updated_at FROM legacy_tenants WHERE slug=${String(slug || '')}`)).rows[0];
  return row?.platform ? { ...row.platform, slug: row.slug, version: new Date(row.updated_at).toISOString() } : null;
}

export function createClientsHandler({ getDb, requireAdministrator, confirm, env = process.env } = {}) {
  const db = () => getDb();
  const changed = () => fail(409, 'This client was changed in another window while you were editing. Reload to see it, then make your change again.');
  // The version he was looking at is part of the write itself, so of two saves at the same
  // moment one is kept and the other is told, and a save never undoes an archive.
  const same = version => sql`date_trunc('milliseconds', updated_at)=${version}::timestamptz`;
  const write = async (record, version) => {
    if (!(await db().execute(sql`UPDATE legacy_tenants SET platform=${JSON.stringify(record)}::jsonb, status=${record.status}, updated_at=greatest(now(), updated_at + interval '1 millisecond') WHERE slug=${record.slug} AND ${same(version)} RETURNING slug`)).rows[0]) throw changed();
  };
  const freeAddress = async record => {
    if (!record.address) return;
    const other = (await db().execute(sql`SELECT slug, platform->'company'->>'name' AS name FROM legacy_tenants WHERE platform->>'address'=${record.address} AND slug<>${record.slug}`)).rows[0];
    if (other) throw taken('address', `${other.name || other.slug} already uses that address. Each client has its own install.`);
  };
  const stripped = ({ version, ...record }) => record;

  const actions = {
    async create(body) {
      const record = parse(body.record);
      if (record.status === 'archived') throw fail(400, 'A new client cannot start archived.');
      delete record.archivedFrom;
      await freeAddress(record);
      const saved = (await db().execute(sql`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES (${record.slug},'{}'::jsonb,${record.status},${JSON.stringify(record)}::jsonb) ON CONFLICT (slug) DO NOTHING RETURNING slug`)).rows[0];
      if (!saved) throw taken('slug', 'Another client already uses this short name. Choose a different one.');
      await logEvent(db(), 'client_added', record.company.name);
      return { slug: record.slug };
    },
    async update(body, current) {
      const before = await clientBySlug(db(), body.slug);
      if (!before) throw gone();
      const record = parse(body.record);
      if (record.slug !== before.slug) throw taken('slug', 'Use Rename to change the short name.');
      if (String(body.version || '') !== before.version) throw changed();
      // Archiving has its own button, so an ordinary save never does or undoes it.
      if (before.status === 'archived') { record.status = 'archived'; if (before.archivedFrom) record.archivedFrom = before.archivedFrom; }
      else { if (record.status === 'archived') throw fail(400, 'Use Archive to archive a client.'); delete record.archivedFrom; }
      await freeAddress(record);
      // Open sends him to this address, so moving it takes the passkey, not just a signed-in browser.
      if (record.address !== before.address && record.address) await confirm(body, `address:${before.slug}`, current);
      await write(record, before.version);
      return { slug: record.slug };
    },
    async rename(body) {
      const before = await clientBySlug(db(), body.from);
      if (!before) throw gone();
      const to = String(body.to || '').trim();
      if (!slugField.safeParse(to).success) throw taken('slug', 'Use 2 to 40 lowercase letters, numbers or hyphens.');
      if (to === before.slug) return { slug: to };
      if (before.address) throw fail(409, 'Their install already runs under this short name, so changing it here would lock you out of it. It is fixed once the address is set.');
      if (await clientBySlug(db(), to)) throw taken('slug', 'Another client already uses this short name.');
      // The client and its FlipSpeak code move together or not at all.
      const moved = (await db().execute(sql`WITH moved AS (UPDATE legacy_tenants SET slug=${to}, platform=jsonb_set(platform,'{slug}',to_jsonb(${to}::text)), updated_at=now() WHERE slug=${before.slug} AND ${same(before.version)} RETURNING slug), code AS (UPDATE flipspeak_access SET slug=${to}, updated_at=now() WHERE slug=${before.slug} AND EXISTS (SELECT 1 FROM moved)) SELECT slug FROM moved`)).rows[0];
      if (!moved) throw changed();
      return { slug: to };
    },
    async archive(body) {
      const before = await clientBySlug(db(), body.slug);
      if (!before) throw gone();
      if (before.status !== 'archived') { await write({ ...stripped(before), status: 'archived', archivedFrom: before.status }, before.version); await logEvent(db(), 'client_archived', before.company.name); }
      return { slug: before.slug };
    },
    async restore(body) {
      const before = await clientBySlug(db(), body.slug);
      if (!before) throw gone();
      if (before.status === 'archived') { const { archivedFrom, ...record } = stripped(before); await write({ ...record, status: archivedFrom || 'waiting' }, before.version); await logEvent(db(), 'client_restored', before.company.name); }
      return { slug: before.slug };
    },
  };

  return answer('The client list', async request => {
    const current = await requireAdministrator(request);
    await ensureStore(db());
    if (request.method === 'GET') {
      const rows = (await db().execute(sql`SELECT slug, platform, updated_at FROM legacy_tenants WHERE platform IS NOT NULL ORDER BY lower(platform->'company'->>'name')`)).rows;
      return json({ clients: rows.map(row => ({ ...row.platform, slug: row.slug, version: new Date(row.updated_at).toISOString() })) });
    }
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, POST' });
    const body = await readChange(request, env);
    const run = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
    if (!run) throw fail(400, 'Reload the console: this page is out of date.');
    return json({ ok: true, ...(await run(body, current)) });
  });
}
