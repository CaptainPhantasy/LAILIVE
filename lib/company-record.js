import { sql } from 'drizzle-orm';
import { ownerEmail } from './concierge/config.js';
import { OWNER_ADDRESSES, OWNER_NUMBER } from './frontdesk.js';

// The current instance reads its company facts from the platform record when one
// exists. The built-in Legacy AI facts remain the fallback so an unprovisioned
// deployment behaves exactly as before.
export const DEFAULT_COMPANY = {
  source: 'default',
  slug: 'legacy-ai',
  status: 'ready',
  company: { name: 'Legacy AI', domain: 'legacyai.space', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' },
  owner: { signInEmail: ownerEmail, notificationEmails: [...OWNER_ADDRESSES], mobile: OWNER_NUMBER },
  receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' },
};

export async function loadCompanyRecord({ getDb, env = process.env } = {}) {
  const slug = env.TENANT_SLUG || 'legacy-ai';
  try {
    const db = getDb();
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    const row = (await db.execute(sql`SELECT platform, status FROM legacy_tenants WHERE slug=${slug}`)).rows[0];
    if (row?.platform) return { ...row.platform, slug, status: row.status || row.platform.status || 'ready', source: 'record' };
  } catch { /* no provisioned record yet: use the built-in company facts */ }
  return { ...DEFAULT_COMPANY, slug };
}

export function companyBrand(record) {
  const company = record?.company || {};
  return {
    name: company.name || DEFAULT_COMPANY.company.name,
    domain: company.domain || DEFAULT_COMPANY.company.domain,
    color: company.brandColor || DEFAULT_COMPANY.company.brandColor,
  };
}

export function receptionistFacts(record) {
  const receptionist = record?.receptionist || {};
  const company = record?.company || {};
  // Empty strings mean "use the built-in Darla wording" so an unprovisioned
  // deployment keeps its exact greeting, name and hours.
  return {
    name: receptionist.name || DEFAULT_COMPANY.receptionist.name,
    greeting: receptionist.greeting || '',
    hours: receptionist.hours || '',
    company: company.name || DEFAULT_COMPANY.company.name,
  };
}

export function ownerFacts(record) {
  const owner = record?.owner || {};
  const provisioned = record?.source === 'record';
  const configured = Array.isArray(owner.notificationEmails) ? owner.notificationEmails.filter(Boolean) : [];
  // A provisioned company never borrows Legacy AI's recipients. An empty list
  // falls back only to that company's own sign-in email; without one it sends
  // to nobody and the operator must complete the record.
  const addresses = provisioned
    ? (configured.length ? configured : (owner.signInEmail ? [owner.signInEmail] : []))
    : [...OWNER_ADDRESSES];
  return {
    addresses,
    mobile: provisioned ? (owner.mobile || '') : OWNER_NUMBER,
    signInEmail: provisioned ? (owner.signInEmail || '') : ownerEmail,
  };
}

// Who a service emails: this deployment's own owner, from its company record.
// Legacy AI's deployment, with no provisioned record, keeps its built-in
// addresses. Read at most once a minute per handler.
export function ownerRecipients({ getDb, env = process.env, now = Date.now } = {}) {
  let cached, at = 0;
  return async () => {
    if (!cached || now() - at > 60000) { cached = ownerFacts(await loadCompanyRecord({ getDb, env })).addresses; at = now(); }
    return cached;
  };
}
