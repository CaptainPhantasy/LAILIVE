import { sql } from 'drizzle-orm';
import { ownerEmail } from './concierge/config.js';
import { OWNER_ADDRESSES, OWNER_NUMBER } from './frontdesk.js';

// The current instance reads its company facts from the platform record when one
// exists. The built-in Legacy AI facts are the fallback for Legacy AI's own
// deployment only. A client deployment with no record, or whose record cannot
// be read, is marked so: it never borrows Legacy AI's inboxes or phone.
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
  const own = slug === 'legacy-ai';
  try {
    const db = getDb();
    await db.execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb'));
    const row = (await db.execute(sql`SELECT platform, status FROM legacy_tenants WHERE slug=${slug}`)).rows[0];
    if (row?.platform) return { ...row.platform, slug, status: row.status || row.platform.status || 'ready', source: 'record' };
  } catch (error) {
    // Legacy AI's deployment keeps its built-in facts; a client's unreadable
    // record is reported, never replaced with Legacy AI's. No tenants table
    // at all means nothing was provisioned yet.
    const code = error?.code || error?.cause?.code;
    if (!own && code !== '42P01') return { ...DEFAULT_COMPANY, slug, source: 'unreadable' };
  }
  return own ? { ...DEFAULT_COMPANY, slug } : { ...DEFAULT_COMPANY, slug, source: 'missing' };
}

export function companyBrand(record) {
  const company = record?.company || {};
  return {
    name: company.name || DEFAULT_COMPANY.company.name,
    domain: company.domain || DEFAULT_COMPANY.company.domain,
    color: company.brandColor || DEFAULT_COMPANY.company.brandColor,
  };
}

// The company name a customer-facing message may be signed with: the
// provisioned record's own name, Legacy AI's on its own deployment, and none
// when a client's record is missing or unreadable.
export function trustedCompanyName(record) {
  if (record?.source === 'record') return String(record.company?.name || '').trim();
  if (!record || record.source === 'default') return DEFAULT_COMPANY.company.name;
  return '';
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
  // Legacy AI's own built-in facts (or no record asked for at all).
  const builtIn = !record || record.source === 'default';
  const configured = Array.isArray(owner.notificationEmails) ? owner.notificationEmails.filter(Boolean) : [];
  // A provisioned company never borrows Legacy AI's recipients. An empty list
  // falls back only to that company's own sign-in email; without one it sends
  // to nobody and the operator must complete the record. A client deployment
  // whose record is missing or unreadable has no recipients at all.
  const addresses = provisioned
    ? (configured.length ? configured : (owner.signInEmail ? [owner.signInEmail] : []))
    : builtIn ? [...OWNER_ADDRESSES] : [];
  return {
    addresses,
    mobile: provisioned ? (owner.mobile || '') : builtIn ? OWNER_NUMBER : '',
    signInEmail: provisioned ? (owner.signInEmail || '') : builtIn ? ownerEmail : '',
  };
}

// Who a service emails: this deployment's own owner, from its company record.
// Legacy AI's deployment, with no provisioned record, keeps its built-in
// addresses. A client record that cannot be read throws (try again later); a
// client with no record or no owner address gets an empty list, which callers
// report as missing setup. Read at most once a minute per handler.
export class OwnerRecordUnreadable extends Error {}
export function ownerRecipients({ getDb, env = process.env, now = Date.now } = {}) {
  let cached, at = 0;
  return async () => {
    if (!cached || now() - at > 60000) {
      const record = await loadCompanyRecord({ getDb, env });
      if (record.source === 'unreadable') throw new OwnerRecordUnreadable('The company record could not be read.');
      cached = ownerFacts(record).addresses; at = now();
    }
    return cached;
  };
}
// Emails the owner(s). True only when at least one address took it, so a
// handler can say plainly that its link did not reach him.
export async function mailOwners(owners, mail, message) {
  try {
    const results = await Promise.allSettled((await owners()).map(to => mail({ to, ...message })));
    return results.some(result => result.status === 'fulfilled' && result.value !== false);
  } catch { return false; }
}
export const NO_OWNER_ADDRESS = 'No owner email address is set up for this company yet, so there is nowhere to send it';
