import { mountPaymentsPanel } from '../shared/payments-panel.js';
import { mountFlipspeakPanel } from './flipspeak-panel.js';
const $ = id => document.getElementById(id);
const status = (id, text, error = false) => { const el = $(id); el.textContent = text; el.classList.toggle('error', error); };
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) {
    let data; try { data = await response.json(); } catch { /* no body */ }
    const error = Error(data?.error || 'The request could not be completed.'); error.issues = data?.issues; throw error;
  }
  return response;
}
const SERVICES = [['service-receptionist', 'receptionist'], ['service-personal-assistant', 'personal_assistant'], ['service-calendar-booking', 'calendar_booking'], ['service-invoicing-assistant', 'invoicing_assistant'], ['service-media-content', 'media_content']];
const defaultRecord = () => ({ slug: '', status: 'provisioning', company: { name: '', domain: '', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: '', notificationEmails: [], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, services: { enabled: SERVICES.map(([, key]) => key) }, plan: { mode: 'per_service', perServiceCents: 9900, bundleCents: 49999 }, readiness: { record: false, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' } });
let tenants = [], currentSlug = '', flipspeak = null;

function showLogin() { $('console').hidden = true; $('login').hidden = false; $('setup').hidden = true; $('sign-out').hidden = true; $('access-note').hidden = true; }
function showConsole() { $('login').hidden = true; $('setup').hidden = true; $('console').hidden = false; $('sign-out').hidden = false; $('access-note').hidden = true; if (!$('payments').dataset.mounted) { $('payments').dataset.mounted = '1'; mountPaymentsPanel($('payments'), { endpoint: '/api/admin/payments', who: 'the company' }); } if (!flipspeak) flipspeak = mountFlipspeakPanel($('flipspeak'), { onSignedOut: showLogin }); else flipspeak.refresh(false); }

function fill(record) {
  const c = record.company || {}, o = record.owner || {}, r = record.receptionist || {}, s = record.services?.enabled || [], p = record.plan || {}, rd = record.readiness || {};
  $('company-name').value = c.name || ''; $('slug').value = record.slug || ''; $('domain').value = c.domain || ''; $('logo').value = c.logoUrl || ''; $('brand-color').value = c.brandColor || '#244337'; $('timezone').value = c.timezone || 'America/Indianapolis';
  $('owner-email').value = o.signInEmail || ''; $('notifications').value = (o.notificationEmails || []).join(', '); $('owner-mobile').value = o.mobile || '';
  $('receptionist-name').value = r.name || 'Darla'; $('receptionist-enabled').checked = r.enabled !== false;
  $('receptionist-greeting').value = r.greeting || ''; $('receptionist-hours').value = r.hours || '';
  SERVICES.forEach(([id, key]) => { $(id).checked = s.includes(key); });
  $('plan-mode').value = p.mode || 'per_service'; $('per-service').value = ((p.perServiceCents ?? 9900) / 100).toFixed(2); $('bundle').value = ((p.bundleCents ?? 49999) / 100).toFixed(2);
  $('status').value = record.status || 'provisioning';
  $('ready-record').checked = Boolean(rd.record); $('ready-database').checked = Boolean(rd.database); $('ready-deployment').checked = Boolean(rd.deployment); $('ready-domain').checked = Boolean(rd.domain); $('ready-phone').checked = Boolean(rd.phone); $('ready-calendar').checked = Boolean(rd.calendar); $('ready-notes').value = rd.notes || '';
}

function read() {
  const emails = $('notifications').value.split(/[,\n]/).map(value => value.trim()).filter(Boolean);
  return {
    slug: $('slug').value.trim(), status: $('status').value,
    company: { name: $('company-name').value.trim(), domain: $('domain').value.trim(), logoUrl: $('logo').value.trim(), brandColor: $('brand-color').value.trim(), timezone: $('timezone').value.trim() },
    owner: { signInEmail: $('owner-email').value.trim(), notificationEmails: emails, mobile: $('owner-mobile').value.trim() },
    receptionist: { name: $('receptionist-name').value.trim(), enabled: $('receptionist-enabled').checked, greeting: $('receptionist-greeting').value.trim(), hours: $('receptionist-hours').value.trim() },
    services: { enabled: SERVICES.filter(([id]) => $(id).checked).map(([, key]) => key) },
    plan: { mode: $('plan-mode').value, perServiceCents: Math.round(Number($('per-service').value || 0) * 100), bundleCents: Math.round(Number($('bundle').value || 0) * 100) },
    readiness: { record: $('ready-record').checked, database: $('ready-database').checked, deployment: $('ready-deployment').checked, domain: $('ready-domain').checked, phone: $('ready-phone').checked, calendar: $('ready-calendar').checked, notes: $('ready-notes').value.trim() },
  };
}

function renderList() {
  $('tenant-list').replaceChildren();
  tenants.forEach(tenant => {
    const button = document.createElement('button'); button.type = 'button'; button.className = tenant.slug === currentSlug ? 'active' : '';
    button.textContent = tenant.platform?.company?.name || tenant.slug;
    const small = document.createElement('small'); small.textContent = `${tenant.slug} · ${tenant.status}`; button.append(small);
    button.onclick = () => { currentSlug = tenant.slug; fill(tenant.platform || defaultRecord()); $('form-title').textContent = tenant.platform?.company?.name || tenant.slug; renderList(); };
    $('tenant-list').append(button);
  });
}

async function load() {
  try {
    const { tenants: list } = await api('/api/admin/tenants').then(response => response.json());
    tenants = list;
    if (tenants.length) { currentSlug = tenants[0].slug; fill(tenants[0].platform || defaultRecord()); $('form-title').textContent = tenants[0].platform?.company?.name || tenants[0].slug; }
    else newTenant();
    renderList(); showConsole();
  } catch (error) {
    if (String(error.message).includes('Sign in')) showLogin();
    else status('list-status', error.message, true);
  }
}

function newTenant() { currentSlug = ''; fill(defaultRecord()); $('form-title').textContent = 'New company'; renderList(); }

$('login-form').onsubmit = async event => {
  event.preventDefault(); $('sign-in').disabled = true; status('login-status', 'Checking…');
  try {
    const response = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('admin-password').value }), credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || 'That password did not match.');
    $('admin-password').value = ''; status('login-status', ''); await load();
  } catch (error) { status('login-status', error.message, true); }
  finally { $('sign-in').disabled = false; }
};

$('tenant-form').onsubmit = async event => {
  event.preventDefault(); $('save-tenant').disabled = true; status('form-status', 'Saving…');
  try {
    const record = read();
    await api('/api/admin/tenants', { method: 'POST', body: JSON.stringify(record) });
    status('form-status', 'Saved.'); await load();
  } catch (error) {
    const issues = error.issues?.map(issue => `${issue.path}: ${issue.message}`).join('; ');
    status('form-status', issues ? `${error.message} ${issues}` : error.message, true);
  } finally { $('save-tenant').disabled = false; }
};

$('new-tenant').onclick = () => { newTenant(); status('form-status', ''); };
$('setup-form').onsubmit = async event => {
  event.preventDefault(); $('setup-save').disabled = true; status('setup-status', 'Saving…');
  try {
    const response = await fetch('/api/admin/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('setup-password').value, confirm: $('setup-confirm').value }), credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(data.error || 'The admin password could not be set.');
    $('setup-password').value = ''; $('setup-confirm').value = ''; status('setup-status', ''); await load();
  } catch (error) { status('setup-status', error.message, true); }
  finally { $('setup-save').disabled = false; }
};

$('sign-out').onclick = async () => { try { await fetch('/api/admin/login', { method: 'DELETE', credentials: 'same-origin' }); } catch { /* still show the door */ } location.reload(); };

(async () => {
  try {
    const { configured, ownerSignedIn } = await fetch('/api/admin/login', { credentials: 'same-origin', cache: 'no-store' }).then(response => response.json());
    $('sign-in').disabled = false;
    if (configured) { $('setup').hidden = true; $('access-note').hidden = true; await load(); }
    else if (ownerSignedIn) { $('access-note').hidden = true; $('login').hidden = true; $('console').hidden = true; $('sign-out').hidden = true; $('setup').hidden = false; }
    else { $('login').hidden = true; $('setup').hidden = true; $('console').hidden = true; $('sign-out').hidden = true; $('access-note').hidden = false; $('access-note').textContent = 'No admin password is set. Open /owner and sign in, then return to /admin to set it.'; }
  } catch { showLogin(); }
})();
