import { sql } from 'drizzle-orm';
import { ownerEmail } from './concierge/config.js';
import { OWNER_ADDRESSES, OWNER_NUMBER } from './owner-defaults.js';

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

// The company this deployment runs as: TENANT_SLUG, trimmed and lower-cased, or
// legacy-ai when it is missing or not a short name. The platform console and the
// record lookup both read it here, so they can never name different companies.
export const SLUG_PATTERN = /^[a-z0-9-]{2,40}$/;
export const activeSlug = (env = process.env) => {
  const raw = String(env?.TENANT_SLUG || 'legacy-ai').trim().toLowerCase();
  return SLUG_PATTERN.test(raw) ? raw : 'legacy-ai';
};

// Postgres says the table or the column is not there: nothing has been
// provisioned on this database yet. Any other failure says nothing about
// whether a record exists.
const notProvisioned = error => {
  const code = error?.code || error?.cause?.code;
  return code === '42P01' || code === '42703' || /relation "[^"]+" does not exist|column "?platform"? does not exist/i.test(`${error?.message || ''} ${error?.cause?.message || ''}`);
};

// source says how much is known:
//   'record'      the company's own record was read;
//   'default'     there is no record (or no database), so the built-in facts stand in;
//   'unverified'  another company's deployment whose lookup failed: its record
//                 could not be read. Nothing may be sent on the strength of this result.
export async function loadCompanyRecord({ getDb, env = process.env } = {}) {
  const slug = activeSlug(env);
  let db;
  try { db = getDb(); } catch { return { ...DEFAULT_COMPANY, slug }; }
  // Adding the column needs more rights than reading the row; a role that may
  // only read still gets its record.
  try { await db.execute(sql.raw('ALTER TABLE legacy_tenants ADD COLUMN IF NOT EXISTS platform jsonb')); } catch { /* read below decides */ }
  try {
    const row = (await db.execute(sql`SELECT platform, status FROM legacy_tenants WHERE slug=${slug}`)).rows[0];
    if (row?.platform) return { ...row.platform, slug, status: row.status || row.platform.status || 'ready', source: 'record' };
  } catch (error) {
    // Legacy AI's own deployment keeps its built-in contact points through a
    // database failure (a call summary must still reach its owner, and those
    // are its own addresses). For any other company the built-in facts would
    // be someone else's, so the result is marked unverified.
    // The failure is kept (not enumerable, so it never travels with the record) for a
    // caller that reports why the read failed. (stack-all resolution, PR 69 + 75)
    if (!notProvisioned(error) && slug !== 'legacy-ai') return Object.defineProperty({ ...DEFAULT_COMPANY, slug, source: 'unverified' }, 'error', { value: error, enumerable: false });
  }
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
  // The built-in contact points stand in only where it is known that no record
  // exists. A company whose record could not be read gets nobody: its notices
  // are held, never sent to Legacy AI.
  const builtIn = !provisioned && record?.source !== 'unverified';
  const configured = Array.isArray(owner.notificationEmails) ? owner.notificationEmails.map(value => String(value || '').trim()).filter(Boolean) : [];
  // A provisioned company never borrows Legacy AI's recipients. An empty list
  // falls back only to that company's own sign-in email; without one it sends
  // to nobody and the operator must complete the record.
  // An address saved twice (in any letter case) is one recipient.
  const seen = new Set();
  const once = list => list.filter(address => { const key = address.toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; });
  const addresses = provisioned
    ? once(configured.length ? configured : (owner.signInEmail ? [owner.signInEmail] : []))
    : builtIn ? [...OWNER_ADDRESSES] : [];
  return {
    addresses,
    mobile: provisioned ? (owner.mobile || '') : builtIn ? OWNER_NUMBER : '',
    signInEmail: provisioned ? (owner.signInEmail || '') : builtIn ? ownerEmail : '',
    verified: record?.source !== 'unverified',
  };
}

// The owner's facts for work that must not go ahead on a guess: when the
// record could not be read this throws, so the request fails and is retried
// instead of acting for, or mailing, the wrong company.
export function verifiedOwnerFacts(record) {
  if (record?.source === 'unverified') throw Object.assign(new Error('The company record could not be read, so nothing was sent. Try again.'), { status: 503, retryable: true });
  return ownerFacts(record);
}

// Where an owner notice goes: the notification addresses on this deployment's
// company record, or Legacy AI's own when no record exists yet. Every module that
// tells the owner something asks here, so one company's notices never reach
// another company's owner. A provisioned company with no address gets none.
export async function ownerNoticeAddresses({ getDb, env = process.env } = {}) {
  if (typeof getDb !== 'function') return [...OWNER_ADDRESSES];
  // A failed lookup throws: the notice is held and the caller's own retry
  // sends it once the record can be read, rather than mailing a default.
  return verifiedOwnerFacts(await loadCompanyRecord({ getDb, env })).addresses;
}
