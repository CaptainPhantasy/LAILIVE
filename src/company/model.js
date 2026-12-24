// Pure helpers for the Company details page, so the tests can run them in Node.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Field id to plain-words message. lib/company-details.js checks everything again. */
export function checkDetails({ company: c, owner: o, receptionist: r }, { mobileOk = true, phoneOk = true } = {}) {
  const errors = {};
  if (c.name.length < 2) errors['company-name'] = 'Enter the company name (at least 2 characters).';
  if (c.domain && (/\s|:\/\//.test(c.domain) || !c.domain.includes('.'))) errors.domain = 'Enter just the website name, like example.com.';
  if (!/^#[0-9a-f]{6}$/i.test(c.brandColor)) errors['brand-color'] = 'Pick a color, or type one like #244337.';
  for (const [key, id] of [['secondaryColor', 'second-color'], ['tertiaryColor', 'third-color']]) if (c[key] && !/^#[0-9a-f]{6}$/i.test(c[key])) errors[id] = 'Pick a color, or leave it empty.';
  if (!phoneOk) errors.phone = 'Enter a US phone number with its area code, like (812) 555-0100.';
  if (c.email && !EMAIL.test(c.email)) errors['public-email'] = 'Enter an email address like name@example.com.';
  if (!EMAIL.test(o.signInEmail)) errors['owner-email'] = 'Enter an email address like name@example.com.';
  if (!mobileOk) errors['owner-mobile'] = 'Enter a US mobile number with its area code, like (812) 555-0100.';
  const bad = o.notificationEmails.find(address => !EMAIL.test(address));
  if (bad) errors.notifications = `${bad} is not an email address.`;
  else if (o.notificationEmails.length > 5) errors.notifications = 'Use up to five addresses.';
  if (!r.name) errors['receptionist-name'] = 'Give the receptionist a name.';
  return errors;
}
const ISSUES = { 'company.name': 'company-name', 'company.domain': 'domain', 'company.brandColor': 'brand-color', 'company.secondaryColor': 'second-color', 'company.tertiaryColor': 'third-color', 'company.phone': 'phone', 'company.email': 'public-email', 'company.address': 'address', 'company.about': 'about', 'company.voice': 'voice', 'owner.name': 'signer', 'owner.role': 'signer-role', 'company.timezone': 'timezone', 'owner.signInEmail': 'owner-email', 'owner.mobile': 'owner-mobile', 'owner.notificationEmails': 'notifications', 'receptionist.name': 'receptionist-name', 'receptionist.greeting': 'receptionist-greeting', 'receptionist.hours': 'receptionist-hours' };
export const fieldForIssue = path => ISSUES[path] || ISSUES[String(path).replace(/\.\d+$/, '')] || null;
export const tabOfField = id => (String(id).startsWith('receptionist-') ? 'receptionist' : 'company');

/** What one visit's line says: when it was, how long, and how it ended. */
export function visitWords(visit, when) {
  if (visit.state === 'not used') return { when: when(visit.askedAt), length: 'Asked for, never opened', end: '' };
  const minutes = visit.endedAt ? Math.max(1, Math.round((new Date(visit.endedAt) - new Date(visit.enteredAt)) / 60000)) : 0;
  const end = { owner: 'Ended by the owner', administrator: 'The administrator left', time: 'Closed after its hour' }[visit.endedBy] || '';
  return { when: when(visit.enteredAt), length: visit.state === 'open' ? 'Open now' : `${minutes} minute${minutes === 1 ? '' : 's'}`, end: visit.state === 'open' ? 'Open now' : end };
}

/** What an import may write: only fields the owner has left empty. Returns the details to show, and what was filled or kept. */
export function mergeImport(details, found, { colorChosen = false } = {}) {
  const next = structuredClone(details), filled = [], kept = [];
  for (const [group, values] of Object.entries(found)) for (const [key, value] of Object.entries(values)) {
    const empty = !next[group][key] || (key === 'brandColor' && !colorChosen);
    if (empty) { next[group][key] = value; filled.push(`${group}.${key}`); } else if (next[group][key] !== value) kept.push(`${group}.${key}`);
  }
  // A role belongs to the name it came with.
  if (filled.includes('owner.role') && !filled.includes('owner.name') && details.owner.name !== found.owner?.name) { next.owner.role = details.owner.role; filled.splice(filled.indexOf('owner.role'), 1); }
  return { details: next, filled, kept };
}
const NAMES = { 'company.name': 'name', 'company.domain': 'website', 'company.phone': 'phone', 'company.email': 'email', 'company.address': 'address', 'company.brandColor': 'colors', 'company.secondaryColor': 'colors', 'company.tertiaryColor': 'colors', 'company.about': 'what you stand for', 'company.voice': 'how you talk', 'owner.name': 'who signs', 'owner.role': 'who signs', 'receptionist.hours': 'hours', logo: 'logo' };
export const importWords = paths => { const names = [...new Set(paths.map(path => NAMES[path] || path))]; return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`; };
