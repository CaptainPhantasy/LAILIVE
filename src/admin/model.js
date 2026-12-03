// Pure helpers for the platform console: sections, the route stops, validation in
// plain words, and value formatting. No DOM here, so the tests can run them in Node.

export const SECTIONS = [
  { id: 'profile', label: 'Company', short: 'Company' },
  { id: 'receptionist', label: 'Receptionist', short: 'Reception' },
  { id: 'plan', label: 'Services and plan', short: 'Services' },
  { id: 'flipspeak', label: 'FlipSpeak', short: 'FlipSpeak' },
  { id: 'payments', label: 'Payments', short: 'Payments' },
  { id: 'live', label: 'Status', short: 'Status' },
];

export const SERVICES = [['service-receptionist', 'receptionist'], ['service-personal-assistant', 'personal_assistant'], ['service-calendar-booking', 'calendar_booking'], ['service-invoicing-assistant', 'invoicing_assistant'], ['service-media-content', 'media_content']];
export const STATUS_LABEL = { provisioning: 'Setting up', ready: 'Live', suspended: 'Paused', archived: 'Archived' };

// US zones a small trade business is likely to be in. America/Indianapolis stays the
// stored value for Indiana so existing records keep matching.
export const TIMEZONES = [
  ['America/Indianapolis', 'Indiana (Eastern)'], ['America/New_York', 'Eastern'], ['America/Chicago', 'Central'],
  ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'Pacific'],
  ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii'],
];

// Pricing on record: $100 a month per service; any six services for $499.99.
export const defaultRecord = () => ({
  slug: '', status: 'provisioning',
  company: { name: '', domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' },
  owner: { signInEmail: '', notificationEmails: [], mobile: '' },
  receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' },
  services: { enabled: SERVICES.map(([, key]) => key) },
  plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 },
  readiness: { record: false, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' },
});

export const slugify = name => String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

// Accepts (812) 555-0100, 812.555.0100, +1 812 555 0100. Returns +1XXXXXXXXXX, '' for
// empty, or null when it cannot be read as a US number.
export function normalizeMobile(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}
export const formatMobile = value => /^\+1\d{10}$/.test(value || '') ? `(${value.slice(2, 5)}) ${value.slice(5, 8)}-${value.slice(8)}` : value || '';

export function parseMoney(value) {
  const cleaned = String(value ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return NaN;
  return Math.round(Number(cleaned) * 100);
}
export const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function planTotal(record) {
  const count = record.services?.enabled?.length || 0;
  const p = record.plan || {};
  if (p.mode === 'bundle_six') return Number.isFinite(p.bundleCents) ? `${money(p.bundleCents)} a month for up to six services (${count} switched on here).` : '';
  if (!Number.isFinite(p.perServiceCents)) return '';
  return count ? `${money(p.perServiceCents * count)} a month for ${count} service${count === 1 ? '' : 's'} at ${money(p.perServiceCents)} each.` : 'No services switched on, so nothing is billed.';
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Field id -> plain-words message. Mirrors lib/platform-admin.js, which checks again. */
export function validateRecord(record, { mobileRaw = '', perServiceRaw = '', bundleRaw = '', taken = false } = {}) {
  const errors = {};
  const c = record.company, o = record.owner;
  if (c.name.length < 2) errors['company-name'] = 'Enter the company name (at least 2 characters).';
  if (!/^[a-z0-9-]{2,40}$/.test(record.slug)) errors.slug = 'Use 2 to 40 lowercase letters, numbers or hyphens.';
  else if (taken) errors.slug = 'Another company already uses this short name. Choose a different one.';
  if (c.domain && (/\s|:\/\//.test(c.domain) || !c.domain.includes('.'))) errors.domain = 'Enter just the domain, like example.com.';
  if (c.logoUrl && !c.logoUrl.startsWith('https://')) errors.logo = 'Use a link that starts with https://.';
  if (!/^#[0-9a-fA-F]{6}$/.test(c.brandColor)) errors['brand-color'] = 'Use a colour like #244337, or pick one from the swatch.';
  if (!EMAIL.test(o.signInEmail)) errors['owner-email'] = 'Enter an email address like name@example.com.';
  if (normalizeMobile(mobileRaw) === null) errors['owner-mobile'] = 'Enter a US mobile number with its area code, like (812) 555-0100.';
  const bad = o.notificationEmails.filter(address => !EMAIL.test(address));
  if (bad.length) errors.notifications = `${bad[0]} is not an email address.`;
  else if (o.notificationEmails.length > 5) errors.notifications = 'Use up to five notification addresses.';
  if (!record.receptionist.name) errors['receptionist-name'] = 'Give the receptionist a name.';
  if (Number.isNaN(parseMoney(perServiceRaw)) || parseMoney(perServiceRaw) > 1000000) errors['per-service'] = 'Enter a price like 100.00.';
  if (Number.isNaN(parseMoney(bundleRaw)) || parseMoney(bundleRaw) > 1000000) errors.bundle = 'Enter a price like 499.99.';
  if (record.readiness.notes.length > 2000) errors['ready-notes'] = 'Keep the notes under 2,000 characters.';
  return errors;
}

const ISSUE_FIELDS = { slug: 'slug', status: 'status', 'company.name': 'company-name', 'company.domain': 'domain', 'company.logoUrl': 'logo', 'company.brandColor': 'brand-color', 'company.timezone': 'timezone', 'owner.signInEmail': 'owner-email', 'owner.mobile': 'owner-mobile', 'owner.notificationEmails': 'notifications', 'receptionist.name': 'receptionist-name', 'receptionist.greeting': 'receptionist-greeting', 'receptionist.hours': 'receptionist-hours', 'plan.perServiceCents': 'per-service', 'plan.bundleCents': 'bundle', 'readiness.notes': 'ready-notes' };
export const fieldForIssue = path => ISSUE_FIELDS[path] || ISSUE_FIELDS[String(path).replace(/\.\d+$/, '')] || null;

const FIELD_SECTIONS = { 'receptionist-name': 'receptionist', 'receptionist-greeting': 'receptionist', 'receptionist-hours': 'receptionist', 'per-service': 'plan', bundle: 'plan', status: 'live', 'ready-notes': 'live' };
export const sectionOfField = id => FIELD_SECTIONS[id] || 'profile';

/**
 * The six stops on a company's route to live. Each mark claims only what the console
 * can check: 'done', 'part' (under way), 'none' (not yet), 'off', 'far' (kept in the
 * company's own deployment, so not visible here) or 'alert' (needs attention).
 */
export function stopsFor(row, { current = 'legacy-ai', flipspeak = new Map(), payState = null, health = null } = {}) {
  const none = { state: 'none', note: '' };
  if (!row) return Object.fromEntries(SECTIONS.map(s => [s.id, { ...none }]));
  const p = row.platform || {};
  const c = p.company || {}, o = p.owner || {}, r = p.receptionist || {};
  const status = p.status || row.status || 'provisioning';
  const isCurrent = row.slug === current;
  const stops = {};
  const missing = [!c.domain && 'domain', !(o.mobile || o.notificationEmails?.length) && 'owner contact'].filter(Boolean);
  stops.profile = !c.name || !o.signInEmail ? { state: 'none', note: 'Details missing' } : missing.length ? { state: 'part', note: `No ${missing.join(' or ')}` } : { state: 'done', note: '' };
  stops.receptionist = r.enabled === false ? { state: 'off', note: 'Switched off' } : { state: 'done', note: r.name || 'Darla' };
  const count = p.services?.enabled?.length || 0;
  stops.plan = count ? { state: 'done', note: `${count} on` } : { state: 'none', note: 'None on' };
  const fs = flipspeak.get(row.slug);
  stops.flipspeak = !fs || !fs.hasCode ? { state: 'none', note: 'No code' } : fs.live ? { state: 'done', note: 'Code on' } : fs.enabled ? { state: 'off', note: 'Company not live' } : { state: 'off', note: 'Code off' };
  if (!isCurrent) stops.payments = { state: 'far', note: 'Own deployment' };
  else stops.payments = ({ on: { state: 'done', note: 'On' }, environment: { state: 'done', note: 'On (set in hosting)' }, saved: { state: 'part', note: 'Key saved, not tested' }, tested: { state: 'part', note: 'Tested, not on' }, paused: { state: 'off', note: 'Paused' }, failed: { state: 'alert', note: 'Test failed' }, reenter: { state: 'alert', note: 'Re-enter the key' }, none: { state: 'none', note: 'No key' } })[payState] || { state: 'none', note: '' };
  if (status === 'archived') stops.live = { state: 'off', note: 'Archived' };
  else if (status === 'suspended') stops.live = { state: 'off', note: 'Paused' };
  else if (status === 'provisioning') stops.live = { state: 'none', note: 'Setting up' };
  else if (!isCurrent) stops.live = { state: 'done', note: 'Live' };
  else if (!health) stops.live = { state: 'part', note: 'Live; checks loading' };
  else if (!health.checks?.length) stops.live = { state: 'alert', note: 'Monitoring stopped' };
  else if (health.failing || health.incidents?.length) stops.live = { state: 'alert', note: `${health.failing || health.incidents.length} failing` };
  else stops.live = { state: 'done', note: 'Live, checks passing' };
  return stops;
}
