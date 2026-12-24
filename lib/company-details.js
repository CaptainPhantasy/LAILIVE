import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { activeSlug, loadCompanyRecord } from './company-record.js';
import { companySchema, ownerSchema, receptionistSchema, issuesOf } from './company-schema.js';
import { readBounded } from './owner-login.js';

// This install's own company details: the name, contacts and receptionist wording that its
// receptionist, documents and notices run on (lib/company-record.js reads them). The owner
// edits them here, on their own install. Plan, services and setup notes belong to the
// platform console and are left exactly as they are.
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

export const detailsSchema = z.object({ company: companySchema, owner: ownerSchema, receptionist: receptionistSchema }).strict();
const LABELS = {
  'company.name': 'company name', 'company.domain': 'website', 'company.logoUrl': 'logo link', 'company.brandColor': 'brand colour', 'company.timezone': 'time zone',
  'owner.signInEmail': 'owner email', 'owner.notificationEmails': 'notification emails', 'owner.mobile': 'owner mobile',
  'receptionist.name': 'receptionist name', 'receptionist.enabled': 'receptionist on or off', 'receptionist.greeting': 'greeting', 'receptionist.hours': 'working hours',
};
const pick = record => ({
  company: { name: record?.company?.name || '', domain: record?.company?.domain || '', logoUrl: record?.company?.logoUrl || '', brandColor: record?.company?.brandColor || '#244337', timezone: record?.company?.timezone || 'America/Indianapolis' },
  owner: { signInEmail: record?.owner?.signInEmail || '', notificationEmails: (record?.owner?.notificationEmails || []).slice(0, 5), mobile: record?.owner?.mobile || '' },
  receptionist: { name: record?.receptionist?.name || 'Darla', enabled: record?.receptionist?.enabled !== false, greeting: record?.receptionist?.greeting || '', hours: record?.receptionist?.hours || '' },
});
export const changedFields = (before, after) => Object.keys(LABELS).filter(path => {
  const [group, key] = path.split('.');
  return JSON.stringify(before?.[group]?.[key] ?? null) !== JSON.stringify(after?.[group]?.[key] ?? null);
}).map(path => LABELS[path]);

export function createCompanyDetailsHandler({ getDb, requireOwner, env = process.env } = {}) {
  let ready;
  const ensure = () => ready ||= (async () => {
    const db = getDb();
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now())`));
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ENABLE ROW LEVEL SECURITY'));
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_company_changes (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, fields jsonb NOT NULL)`));
    await db.execute(sql.raw('ALTER TABLE legacy_company_changes ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });

  async function view(who) {
    const record = await loadCompanyRecord({ getDb, env });
    if (record.source === 'unverified') throw fail(503, 'The company details could not be read just now. Try again in a minute.');
    const row = (await getDb().execute(sql`SELECT updated_at FROM legacy_tenants WHERE slug=${activeSlug(env)} AND platform IS NOT NULL`)).rows[0];
    const changes = (await getDb().execute(sql`SELECT at, actor, fields FROM legacy_company_changes ORDER BY id DESC LIMIT 10`)).rows;
    return {
      // A company with nothing saved yet starts from an empty form, never from someone else's facts.
      details: pick(record.source === 'missing' ? null : record),
      saved: record.source === 'record',
      // Sent back with a save, so an edit made elsewhere in the meantime is not written over.
      version: row ? new Date(row.updated_at).toISOString() : '',
      viewer: who.subject === 'administrator' ? 'administrator' : 'owner',
      changes: changes.map(change => ({ at: new Date(change.at).toISOString(), by: change.actor, fields: change.fields })),
    };
  }

  return async request => {
    try {
      const who = await requireOwner(request);
      await ensure();
      if (request.method === 'GET') return json(await view(who));
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      if (!String(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'JSON required.' }, 415);
      const raw = await readBounded(request, 20000);
      if (raw === null) return json({ error: 'Too large.' }, 413);
      let body; try { body = JSON.parse(raw || '{}'); } catch { return json({ error: 'Bad request.' }, 400); }
      const parsed = detailsSchema.safeParse(body?.details);
      if (!parsed.success) throw fail(400, 'Some fields need attention.', { issues: issuesOf(parsed.error) });
      const before = await view(who);
      if (String(body.version || '') !== before.version) throw fail(409, 'These details were changed somewhere else while you were editing. Reload to see them, then make your change again.');
      const slug = activeSlug(env), next = parsed.data, actor = before.viewer;
      const fields = changedFields(before.saved ? before.details : null, next);
      if (!fields.length) return json({ ...before, ok: true });
      // The merge replaces these three parts and leaves every other part of the record alone.
      // The version is checked again inside the statement, so two saves cannot cross.
      const saved = before.version
        ? (await getDb().execute(sql`UPDATE legacy_tenants SET platform = platform || ${JSON.stringify(next)}::jsonb, updated_at = now() WHERE slug=${slug} AND date_trunc('milliseconds', updated_at) = ${before.version}::timestamptz RETURNING slug`)).rows[0]
        : (await getDb().execute(sql`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES (${slug},'{}'::jsonb,'ready',${JSON.stringify({ slug, status: 'ready', ...next })}::jsonb) ON CONFLICT (slug) DO UPDATE SET platform = excluded.platform, updated_at = now() WHERE legacy_tenants.platform IS NULL RETURNING slug`)).rows[0];
      if (!saved) throw fail(409, 'These details were changed somewhere else while you were editing. Reload to see them, then make your change again.');
      await getDb().execute(sql`INSERT INTO legacy_company_changes(actor,fields) VALUES (${actor},${JSON.stringify(fields)}::jsonb)`);
      return json({ ...(await view(who)), ok: true });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 500 ? 'The company details could not be saved. Nothing was changed. Try again in a minute.' : error.message, ...(error?.extra || {}) }, status);
    }
  };
}
