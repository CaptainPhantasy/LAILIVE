// Small formatters and checks shared by the console and a company's own details page.
export const slugify = name => String(name || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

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

// US zones a small trade business is likely to be in. America/Indianapolis stays the
// stored value for Indiana so existing records keep matching.
export const TIMEZONES = [
  ['America/Indianapolis', 'Indiana (Eastern)'], ['America/New_York', 'Eastern'], ['America/Chicago', 'Central'],
  ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'Pacific'],
  ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii'],
];

export const when = value => value ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Never';

export const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(child => child != null && child !== false));
  return node;
};
