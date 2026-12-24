// Pure helpers for the console page: sections, field checks in plain words, and what each
// client's marks may claim. No page here, so the tests can run them in Node.
export const SECTIONS = [
  { id: 'client', label: 'Client' },
  { id: 'plan', label: 'Services and plan' },
  { id: 'flipspeak', label: 'FlipSpeak' },
  { id: 'setup', label: 'Setup' },
];
export const SERVICES = [['service-receptionist', 'receptionist'], ['service-personal-assistant', 'personal_assistant'], ['service-calendar-booking', 'calendar_booking'], ['service-invoicing-assistant', 'invoicing_assistant'], ['service-media-content', 'media_content']];
export const STEPS = ['record', 'database', 'deployment', 'domain', 'phone', 'calendar'];
export const STATUS_LABEL = { waiting: 'Waiting list', provisioning: 'Setting up', ready: 'Live', suspended: 'Paused', archived: 'Archived' };
// The list is read top to bottom as "who is live, who is next".
export const GROUPS = [['ready', 'Live'], ['suspended', 'Paused'], ['provisioning', 'Setting up'], ['waiting', 'Waiting list']];

export const defaultClient = () => ({
  slug: '', status: 'waiting', company: { name: '' }, address: '', contact: { name: '', email: '', mobile: '' },
  services: { enabled: [] }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 },
  readiness: { ...Object.fromEntries(STEPS.map(step => [step, false])), notes: '' },
});

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** What the address field may hold, before the server checks it again. */
export function tidyAddress(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.port && url.hostname.includes('.') ? url.origin : null;
  } catch { return null; }
}

/** Field id to plain-words message. The server checks everything again. */
export function checkClient(record, { mobileOk = true, taken = false } = {}) {
  const errors = {};
  if (record.company.name.length < 2) errors['company-name'] = 'Enter the company name (at least 2 characters).';
  if (!/^[a-z0-9-]{2,40}$/.test(record.slug)) errors.slug = 'Use 2 to 40 lowercase letters, numbers or hyphens.';
  else if (taken) errors.slug = 'Another client already uses this short name. Choose a different one.';
  if (tidyAddress(record.address) === null) errors.address = 'Enter the web address of their install, like https://example.com, with nothing after it.';
  else if (!record.address && ['ready', 'suspended'].includes(record.status)) errors.address = 'A client that is live or paused needs the address of its install.';
  if (record.contact.email && !EMAIL.test(record.contact.email)) errors['contact-email'] = 'Enter an email address like name@example.com.';
  if (!mobileOk) errors['contact-mobile'] = 'Enter a US mobile number with its area code, like (812) 555-0100.';
  for (const [key, id] of [['perServiceCents', 'per-service'], ['bundleCents', 'bundle']]) if (!Number.isFinite(record.plan[key]) || record.plan[key] > 1000000) errors[id] = 'Enter a price like 100.00.';
  if (record.readiness.notes.length > 2000) errors['setup-notes'] = 'Keep the notes under 2,000 characters.';
  return errors;
}
const ISSUES = { slug: 'slug', address: 'address', 'company.name': 'company-name', 'contact.name': 'contact-name', 'contact.email': 'contact-email', 'contact.mobile': 'contact-mobile', 'plan.perServiceCents': 'per-service', 'plan.bundleCents': 'bundle', 'readiness.notes': 'setup-notes' };
export const fieldForIssue = path => ISSUES[path] || null;
const FIELD_SECTION = { 'per-service': 'plan', bundle: 'plan', 'setup-notes': 'setup' };
export const sectionOfField = id => FIELD_SECTION[id] || 'client';

/** A mark claims only what the console can see: done, part, none or off. */
export function marksFor(client, codes = new Map()) {
  const steps = STEPS.filter(step => client.readiness?.[step]).length;
  const code = codes.get(client.slug);
  const enabled = client.services?.enabled?.length || 0;
  const reachable = client.contact?.email || client.contact?.mobile;
  return {
    client: client.address && reachable ? { state: 'done', note: '' } : { state: 'part', note: client.address ? 'No contact' : 'No address yet' },
    plan: enabled ? { state: 'done', note: `${enabled} on` } : { state: 'none', note: 'None on' },
    flipspeak: !code?.hasCode ? { state: 'none', note: 'No code' } : code.live ? { state: 'done', note: 'Code on' } : { state: 'off', note: code.enabled ? 'Client not in service' : 'Code off' },
    setup: steps === STEPS.length ? { state: 'done', note: 'All steps marked' } : steps ? { state: 'part', note: `${steps} of ${STEPS.length} marked` } : { state: 'none', note: 'Not started' },
  };
}

const EVENT_WORDS = { signed_in: 'Signed in', recovery_code_used: 'A recovery code was used', passkey_added: 'Passkey added', passkey_removed: 'Passkey removed', recovery_codes_replaced: 'New recovery codes made', other_sessions_ended: 'Other sign-ins ended', client_opened: 'Opened', client_added: 'Client added', client_archived: 'Client archived', client_restored: 'Client restored' };
export const eventWords = event => `${EVENT_WORDS[event.kind] || event.kind}${event.detail ? `: ${event.detail}` : ''}`;
