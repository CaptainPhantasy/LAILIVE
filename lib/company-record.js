import { sql } from 'drizzle-orm';
import { ownerEmail } from './concierge/config.js';
import { OWNER_ADDRESSES, OWNER_NUMBER } from './owner-defaults.js';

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
//                 could not be read. Nothing may be sent on the strength of this result;
//   'missing'     another company's deployment with no record on this database yet:
//                 it has nobody to notify until one is provisioned.
// Another company's deployment whose lookup failed. The failure is kept (not
// enumerable, so it never travels with the record) for a caller that reports
// why the read failed.
// What stands in for a client's facts while they are missing or unreadable: blanks, never
// Legacy AI's name, website, inboxes or phone.
const noFacts = (slug, source) => ({
  source, slug, status: 'provisioning',
  company: { name: '', domain: '', logoUrl: '', brandColor: DEFAULT_COMPANY.company.brandColor, timezone: DEFAULT_COMPANY.company.timezone },
  owner: { signInEmail: '', notificationEmails: [], mobile: '' },
  receptionist: { ...DEFAULT_COMPANY.receptionist },
});
const unverified = (slug, error) => Object.defineProperty(noFacts(slug, 'unverified'), 'error', { value: error, enumerable: false });

export async function loadCompanyRecord({ getDb, env = process.env } = {}) {
  const slug = activeSlug(env);
  // Legacy AI's own deployment keeps its built-in contact points where it has
  // no record. A client's deployment never borrows them.
  const own = slug === 'legacy-ai';
  let db;
  try { db = getDb(); } catch (error) { return own ? { ...DEFAULT_COMPANY, slug } : unverified(slug, error); }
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
    if (!notProvisioned(error) && !own) return unverified(slug, error);
  }
  // No tenants table at all means nothing was provisioned yet: Legacy AI's own
  // deployment then uses its built-in facts; a client's deployment has no record yet.
  return own ? { ...DEFAULT_COMPANY, slug } : noFacts(slug, 'missing');
}

// Legacy AI's name and website stand in only where its own facts do: no record given at all,
// or its own deployment's built-in one. A client's blanks stay blank.
const borrowsDefaults = record => !record || !record.source || record.source === 'default' || (record.source === 'record' && record.slug === 'legacy-ai');
export function companyBrand(record) {
  const company = record?.company || {}, owner = record?.owner || {};
  const stand = borrowsDefaults(record) ? DEFAULT_COMPANY.company : { name: '', domain: '' };
  const signer = owner.name ? { name: owner.name, role: owner.role || '' } : undefined;
  return {
    name: company.name || stand.name,
    domain: company.domain || stand.domain,
    color: company.brandColor || DEFAULT_COMPANY.company.brandColor,
    // Only what the company has filled in; a record from before these fields has none of them.
    ...Object.fromEntries(['secondaryColor', 'tertiaryColor', 'phone', 'email', 'address'].filter(key => company[key]).map(key => [key, company[key]])),
    ...(signer ? { signer } : {}),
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
    company: company.name || (borrowsDefaults(record) ? DEFAULT_COMPANY.company.name : ''),
  };
}

export function ownerFacts(record) {
  const owner = record?.owner || {};
  const provisioned = record?.source === 'record';
  // The built-in contact points stand in only where it is known that no record
  // exists. A company whose record could not be read gets nobody: its notices
  // are held, never sent to Legacy AI.
  const builtIn = !provisioned && record?.source !== 'unverified' && record?.source !== 'missing';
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
  // A client deployment with no record yet has no owner to act for: the work
  // waits for its record instead of closing his email as from a stranger.
  if (record?.source === 'missing') throw Object.assign(new Error(`The company record for "${record.slug}" is not set up yet, so nothing was sent. Try again once it is.`), { status: 503, retryable: true });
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
      if (record.source === 'unverified') throw new OwnerRecordUnreadable('The company record could not be read.');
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
