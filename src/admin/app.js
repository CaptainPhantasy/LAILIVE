// Easy Street platform console. The company list is home; each company opens into
// six sections, and each section is a stop on that company's route to going live:
// Company, Receptionist, Services and plan, FlipSpeak, Payments, Status. A stop's
// mark shows only what the console can check (see stopsFor). The console opens with
// the owner's own /owner sign-in; there is no admin password.
import { mountPaymentsPanel } from '../shared/payments-panel.js';
import { mountFlipspeakPanel } from '../shared/flipspeak-panel.js';
import { mountHealthPanel } from '../shared/health-panel.js';
import { askDialog } from '../shared/dialog.js';
import { icon, hydrateIcons } from '../shared/icons.js';
import { SECTIONS, SERVICES, TIMEZONES, defaultRecord, stopsFor, validateRecord, fieldForIssue, sectionOfField, normalizeMobile, formatMobile, parseMoney, slugify, money, planTotal, STATUS_LABEL } from './model.js';

const $ = id => document.getElementById(id);
const phone = matchMedia('(max-width: 599px)');
const desktop = matchMedia('(min-width: 1100px)');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(child => child != null && child !== false));
  return node;
};

async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw Object.assign(new Error('The server could not be reached. Check the connection and try again.'), { status: 0 });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'That did not go through. Try again.'), { status: response.status, issues: data.issues });
  return data;
}

const state = {
  tenants: [], current: 'legacy-ai', loaded: false,
  flipspeak: new Map(), payState: null, health: null,
  route: { view: 'list', slug: '', section: 'profile' },
  editing: null, // { slug: string|null (null while new), snapshot }
  slugTouched: false, savedSlug: '', ignoreHash: false,
};
let flipspeakPanel = null, healthPanel = null, paymentsMounted = false;

// ---------- Routing (hash), with a guard for unsaved edits ----------
const parse = hash => {
  const [, view = '', slug = '', section = ''] = hash.replace(/^#/, '').split('/');
  if (view === 'c' && slug) return { view: 'company', slug: decodeURIComponent(slug), section: SECTIONS.some(s => s.id === section) ? section : 'profile' };
  if (view === 'new') return { view: 'new', slug: '', section: SECTIONS.some(s => s.id === slug) ? slug : 'profile' };
  return { view: 'list', slug: '', section: 'profile' };
};
const hashOf = route => route.view === 'company' ? `#/c/${encodeURIComponent(route.slug)}/${route.section}` : route.view === 'new' ? `#/new/${route.section}` : '#/';
const isDirty = () => Boolean(state.editing) && JSON.stringify(read()) !== state.editing.snapshot;
const sameRecord = (a, b) => a.view === b.view && a.slug === b.slug;

async function guard(target) {
  if (!isDirty() || sameRecord(target, state.route)) return true;
  const name = $('company-name').value.trim() || 'this company';
  return askDialog({ title: 'Discard unsaved changes?', body: `Your changes to ${name} have not been saved.`, confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', tone: 'danger' });
}

async function go(hash, { replace = false } = {}) {
  const target = parse(hash);
  if (!(await guard(target))) return;
  if (location.hash !== hash) {
    state.ignoreHash = true;
    if (replace) history.replaceState(null, '', hash); else location.hash = hash;
    setTimeout(() => { state.ignoreHash = false; }, 0);
  }
  applyRoute(target);
}

addEventListener('hashchange', async () => {
  if (state.ignoreHash) return;
  const target = parse(location.hash);
  if (isDirty() && !sameRecord(target, state.route)) {
    // Browser back or forward while editing: return to the record, then ask.
    state.ignoreHash = true; history.replaceState(null, '', hashOf(state.route)); setTimeout(() => { state.ignoreHash = false; }, 0);
    if (!(await guard(target))) return;
    history.replaceState(null, '', hashOf(target));
  }
  applyRoute(target);
});
addEventListener('beforeunload', event => { if (isDirty()) { event.preventDefault(); event.returnValue = ''; } });

function applyRoute(route) {
  if (!state.loaded) { state.route = route; return; }
  const visible = state.tenants.filter(t => (t.platform?.status || t.status) !== 'archived');
  if (route.view === 'company' && !state.tenants.some(t => t.slug === route.slug)) route = { view: 'list', slug: '', section: 'profile' };
  // On tablet and desktop the detail pane is never empty: open the first company.
  if (route.view === 'list' && !phone.matches && visible.length) route = { view: 'company', slug: (state.tenants.find(t => t.slug === state.route.slug) || visible[0]).slug, section: state.route.section || 'profile' };
  if (route.view === 'list' && !phone.matches && !state.tenants.length) route = { view: 'new', slug: '', section: 'profile' };
  const changedRecord = !sameRecord(route, state.route) || !state.editing;
  const changedSection = route.section !== state.route.section;
  state.route = route;
  if (location.hash !== hashOf(route) && !(route.view === 'list' && !location.hash)) { state.ignoreHash = true; history.replaceState(null, '', hashOf(route)); setTimeout(() => { state.ignoreHash = false; }, 0); }
  if (route.view === 'list') { state.editing = null; setView('list'); renderList(); return; }
  if (changedRecord) openRecord(route);
  showSection(route.section, { animate: changedSection && !changedRecord });
  setView('detail');
  renderList();
}

function setView(view) {
  const box = $('console');
  if (box.dataset.view !== view && phone.matches && !reduced.matches) { box.classList.remove('pushing', 'popping'); void box.offsetWidth; box.classList.add(view === 'detail' ? 'pushing' : 'popping'); }
  box.dataset.view = view;
  $('back').hidden = !(phone.matches && view === 'detail');
  if (phone.matches) scrollTo({ top: 0 });
}
phone.addEventListener('change', () => applyRoute({ ...state.route }));

// ---------- Opening a record ----------
const rowOf = slug => state.tenants.find(t => t.slug === slug);
const recordOf = row => ({ ...defaultRecord(), ...(row?.platform || {}), slug: row?.slug || '', status: row?.platform?.status || row?.status || 'provisioning' });

function openRecord(route) {
  const row = route.view === 'company' ? rowOf(route.slug) : null;
  const record = row ? recordOf(row) : defaultRecord();
  state.editing = { slug: row ? row.slug : null, snapshot: '' };
  state.slugTouched = Boolean(row);
  clearErrors();
  fill(record);
  state.editing.snapshot = JSON.stringify(read());
  const isCurrent = row?.slug === state.current;
  const archived = record.status === 'archived';
  $('form-title').textContent = row ? record.company.name || row.slug : 'New company';
  $('detail-meta').replaceChildren(...(row ? [
    el('span', { class: `status-pill status-${record.status}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), STATUS_LABEL[record.status] || record.status),
    el('span', { class: 'mono', text: row.slug }),
    isCurrent ? el('span', { class: 'this-deployment', text: 'This deployment' }) : null,
    row.builtIn ? el('span', { text: 'Running on its built-in details. Save to keep them as its record; FlipSpeak opens once it is saved.' }) : null,
  ].filter(Boolean) : [el('span', { text: 'Fill in the company and owner, then add it. FlipSpeak and Payments open once it is saved.' })]));
  // Short name: free while new; fixed afterwards, changed only by Rename.
  $('slug').readOnly = Boolean(row); $('slug').classList.toggle('is-fixed', Boolean(row));
  $('rename').hidden = !row || isCurrent;
  $('slug-hint').textContent = !row ? 'Used in links and FlipSpeak. Set once; Rename moves the company and its code together later.' : isCurrent ? 'Fixed: this deployment runs as this company, so its receptionist and documents look it up by this name.' : 'Fixed after saving. Rename moves the company and its FlipSpeak code together.';
  // Status and archive
  for (const input of document.querySelectorAll('input[name="status"]')) input.disabled = archived;
  $('archived-note').hidden = !archived;
  if (archived) $('archived-note').textContent = `Archived. ${record.company.name || row.slug} is out of service and FlipSpeak is off. Restore returns it as ${STATUS_LABEL[record.archivedFrom || 'provisioning']}.`;
  $('archive-zone').hidden = !row || isCurrent;
  $('archive').hidden = archived; $('restore').hidden = !archived;
  $('archive-title').textContent = archived ? 'Restore this company' : 'Archive this company';
  $('archive-text').textContent = archived ? 'Puts it back on the list with its record and FlipSpeak code as they were.' : 'Takes it out of service and off the list. Its record and FlipSpeak code are kept, and Restore brings it back as it was.';
  $('setup-notes').hidden = isCurrent;
  $('report-zone').hidden = !row;
  $('report-actions').hidden = !isCurrent;
  $('report-status').textContent = '';
  $('report-text').textContent = isCurrent
    ? 'Goes to the owner on the 1st at 9:05 AM, in the company\'s own name and colours. Preview it, or send a test copy to yourself.'
    : `${record.company.name || row?.slug}'s report is sent from its own deployment on the 1st, in its own name and colours.`;
  renderLiveChecks();
  // FlipSpeak and Payments belong to a saved company.
  if (row && !row.builtIn) {
    flipspeakPanel = mountFlipspeakPanel($('flipspeak'), { slug: row.slug, onSignedOut: () => showDoor('signed-out'), onChange: list => { for (const t of list) state.flipspeak.set(t.slug, t); renderMarks(); } });
  } else {
    $('flipspeak').replaceChildren(el('p', { class: 'callout' }, icon('translate'), el('span', { text: row ? 'Save this company\'s record first. Its crew code is issued here once it is saved.' : 'Add the company first. Its crew code is issued here once it is saved.' })));
  }
  $('payments').hidden = !isCurrent;
  $('payments-elsewhere').hidden = isCurrent;
  $('payments-elsewhere-text').textContent = row
    ? `Card payments for ${record.company.name || row.slug} are switched on in its own deployment, which keeps its own Stripe account. This console manages card payments for ${currentName()} only.`
    : 'Card payments are switched on in each company\'s own deployment, which keeps its own Stripe account.';
  if (isCurrent && !paymentsMounted) { paymentsMounted = true; mountPaymentsPanel($('payments'), { endpoint: '/api/admin/payments', who: currentName() }); }
  renderNav();
  syncSaveBar();
  if (state.savedSlug !== row?.slug) state.savedSlug = '';
}

const currentName = () => rowOf(state.current)?.platform?.company?.name || 'this deployment';

// ---------- Form <-> record ----------
function fill(record) {
  const c = record.company || {}, o = record.owner || {}, r = record.receptionist || {}, s = record.services?.enabled || [], p = record.plan || {}, rd = record.readiness || {};
  $('company-name').value = c.name || ''; $('slug').value = record.slug || ''; $('domain').value = c.domain || ''; $('logo').value = c.logoUrl || '';
  setColour(c.brandColor || '#244337');
  const zone = c.timezone || 'America/Indianapolis';
  const select = $('timezone');
  select.replaceChildren(...TIMEZONES.map(([value, label]) => el('option', { value, text: label })));
  if (!TIMEZONES.some(([value]) => value === zone)) select.append(el('option', { value: zone, text: zone }));
  select.value = zone;
  $('owner-email').value = o.signInEmail || ''; $('notifications').value = (o.notificationEmails || []).join(', '); $('owner-mobile').value = formatMobile(o.mobile || '');
  $('receptionist-name').value = r.name || 'Darla'; $('receptionist-enabled').checked = r.enabled !== false;
  $('receptionist-greeting').value = r.greeting || ''; $('receptionist-hours').value = r.hours || '';
  for (const [id, key] of SERVICES) $(id).checked = s.includes(key);
  $(p.mode === 'bundle_six' ? 'plan-bundle' : 'plan-per-service').checked = true;
  $('per-service').value = ((p.perServiceCents ?? 10000) / 100).toFixed(2); $('bundle').value = ((p.bundleCents ?? 49999) / 100).toFixed(2);
  const status = ['provisioning', 'ready', 'suspended'].includes(record.status) ? record.status : record.archivedFrom || 'provisioning';
  $(`status-${status}`).checked = true;
  for (const key of ['record', 'database', 'deployment', 'domain', 'phone', 'calendar']) $(`ready-${key}`).checked = Boolean(rd[key]);
  $('ready-notes').value = rd.notes || '';
  syncPlan();
}

function read() {
  const emails = $('notifications').value.split(/[,\n;]/).map(value => value.trim()).filter(Boolean);
  const row = state.editing?.slug ? rowOf(state.editing.slug) : null;
  const archived = (row?.platform?.status || row?.status) === 'archived';
  return {
    slug: $('slug').value.trim().toLowerCase(),
    status: archived ? 'archived' : document.querySelector('input[name="status"]:checked')?.value || 'provisioning',
    ...(archived && row.platform?.archivedFrom ? { archivedFrom: row.platform.archivedFrom } : {}),
    company: { name: $('company-name').value.trim(), domain: $('domain').value.trim(), logoUrl: $('logo').value.trim(), brandColor: $('brand-color').value.trim(), timezone: $('timezone').value },
    owner: { signInEmail: $('owner-email').value.trim(), notificationEmails: emails, mobile: normalizeMobile($('owner-mobile').value) ?? $('owner-mobile').value.trim() },
    receptionist: { name: $('receptionist-name').value.trim(), enabled: $('receptionist-enabled').checked, greeting: $('receptionist-greeting').value.trim(), hours: $('receptionist-hours').value.trim() },
    services: { enabled: SERVICES.filter(([id]) => $(id).checked).map(([, key]) => key) },
    plan: { mode: $('plan-bundle').checked ? 'bundle_six' : 'per_service', perServiceCents: parseMoney($('per-service').value), bundleCents: parseMoney($('bundle').value) },
    readiness: { record: $('ready-record').checked, database: $('ready-database').checked, deployment: $('ready-deployment').checked, domain: $('ready-domain').checked, phone: $('ready-phone').checked, calendar: $('ready-calendar').checked, notes: $('ready-notes').value.trim() },
  };
}

function setColour(value) {
  $('brand-color').value = value;
  if (/^#[0-9a-fA-F]{6}$/.test(value)) $('brand-swatch').value = value.toLowerCase();
}
$('brand-swatch').addEventListener('input', () => { $('brand-color').value = $('brand-swatch').value; onEdit(); });
$('brand-color').addEventListener('input', () => { const v = $('brand-color').value.trim(); if (/^#[0-9a-fA-F]{6}$/.test(v)) $('brand-swatch').value = v.toLowerCase(); });
$('company-name').addEventListener('input', () => { if (!state.editing?.slug && !state.slugTouched) $('slug').value = slugify($('company-name').value); });
$('slug').addEventListener('input', () => { state.slugTouched = true; });
$('owner-mobile').addEventListener('blur', () => { const n = normalizeMobile($('owner-mobile').value); if (n) $('owner-mobile').value = formatMobile(n); });

function syncPlan() {
  const count = SERVICES.filter(([id]) => $(id).checked).length;
  $('service-count').textContent = `${count} of ${SERVICES.length} on`;
  const record = { services: { enabled: SERVICES.filter(([id]) => $(id).checked).map(([, key]) => key) }, plan: { mode: $('plan-bundle').checked ? 'bundle_six' : 'per_service', perServiceCents: parseMoney($('per-service').value), bundleCents: parseMoney($('bundle').value) } };
  $('plan-total').textContent = planTotal(record);
  $('per-service').closest('.field').classList.toggle('is-quiet', record.plan.mode === 'bundle_six');
  $('bundle').closest('.field').classList.toggle('is-quiet', record.plan.mode !== 'bundle_six');
}

function onEdit() { syncPlan(); syncSaveBar(); renderMarks(); }
$('tenant-form').addEventListener('input', event => { if (fromPayments(event)) return; if (event.target.id !== 'brand-swatch') onEdit(); const id = event.target.id || event.target.name; if (id && $(`${id}-error`)?.textContent) setFieldError(id, ''); });
$('tenant-form').addEventListener('change', onEdit);

function syncSaveBar() {
  const isNew = !state.editing?.slug;
  // This deployment's own company, still on its built-in details, can be saved as it stands.
  const builtIn = Boolean(rowOf(state.editing?.slug)?.builtIn);
  const dirty = isDirty();
  const button = $('save-tenant');
  button.disabled = !isNew && !dirty && !builtIn;
  button.classList.toggle('is-saved', !isNew && !dirty && !builtIn && state.savedSlug === state.editing?.slug);
  $('save-label').textContent = isNew ? 'Add company' : dirty ? 'Save changes' : builtIn ? 'Save as its record' : state.savedSlug === state.editing?.slug ? 'Saved' : 'No changes';
  $('detail').classList.toggle('is-dirty', dirty);
  $('detail').classList.toggle('is-idle', !isNew && !dirty && state.savedSlug !== state.editing?.slug && !$('form-status').textContent);
  if (dirty && $('form-status').dataset.kind !== 'error') setStatus('Unsaved changes');
  else if (!dirty && $('form-status').textContent === 'Unsaved changes') setStatus('');
}
function setStatus(text, kind = '') { const node = $('form-status'); node.textContent = text; node.dataset.kind = kind; if (text) $('detail').classList.remove('is-idle'); }

// ---------- Validation: inline, in plain words, with a summary ----------
function setFieldError(id, message) {
  const input = id === 'status' ? $('status-provisioning') : $(id);
  const node = $(`${id}-error`);
  if (node) node.textContent = message;
  if (input) { if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
  input?.closest('.field')?.classList.toggle('has-error', Boolean(message));
}
function clearErrors() {
  for (const node of document.querySelectorAll('.field-error')) node.textContent = '';
  for (const input of document.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
  for (const field of document.querySelectorAll('.field.has-error')) field.classList.remove('has-error');
  $('form-summary').hidden = true; setStatus('');
}
function showErrors(errors) {
  clearErrors();
  const entries = Object.entries(errors);
  for (const [id, message] of entries) setFieldError(id, message);
  const summary = $('form-summary');
  summary.replaceChildren(
    el('p', {}, icon('alert'), el('b', { text: entries.length === 1 ? 'One field needs attention before saving.' : `${entries.length} fields need attention before saving.` })),
    el('ul', {}, ...entries.map(([id]) => el('li', {}, el('button', { type: 'button', class: 'link', text: labelOf(id), onclick: () => focusField(id) })))));
  summary.hidden = false;
  focusField(entries[0][0], { fromSummary: false });
  setStatus('Not saved yet', 'error');
}
const labelOf = id => (document.querySelector(`label[for="${id === 'status' ? 'status-provisioning' : id}"]`)?.firstChild?.textContent || id).trim();
function focusField(id, { fromSummary = true } = {}) {
  const section = sectionOfField(id);
  if (section !== state.route.section) { state.route = { ...state.route, section }; history.replaceState(null, '', hashOf(state.route)); showSection(section); }
  const input = id === 'status' ? $('status-provisioning') : $(id);
  if (fromSummary || !$('form-summary').hidden) input?.focus({ preventScroll: true });
  input?.scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' });
}

// ---------- Saving ----------
// The payments panel mounts its own form inside this one; its submit and typing are its own.
const fromPayments = event => Boolean(event.target.closest?.('#payments'));
let focusBeforeLock = null;
const lockSections = locked => {
  if (locked) focusBeforeLock = document.activeElement;
  for (const section of document.querySelectorAll('#tenant-form .sect')) section.inert = locked;
  // Enter in a field submits; give that field its focus back once the save settles.
  if (!locked && focusBeforeLock?.isConnected && focusBeforeLock.closest('.sect:not([hidden])') && document.activeElement === document.body) focusBeforeLock.focus({ preventScroll: true });
  if (!locked) focusBeforeLock = null;
};
$('tenant-form').addEventListener('submit', async event => {
  if (event.target !== event.currentTarget) return;
  event.preventDefault();
  const record = read();
  const submitted = JSON.stringify(record);
  const taken = !state.editing.slug && state.tenants.some(t => t.slug === record.slug);
  const errors = validateRecord(record, { mobileRaw: $('owner-mobile').value, perServiceRaw: $('per-service').value, bundleRaw: $('bundle').value, taken });
  if (Object.keys(errors).length) { showErrors(errors); return; }
  const button = $('save-tenant'); button.disabled = true; button.classList.add('is-busy'); $('save-label').textContent = 'Saving…'; setStatus('');
  // Fields hold still while the save is in flight, so what is marked Saved is what was sent.
  lockSections(true);
  try {
    const isNew = !state.editing.slug;
    const wasBuiltIn = Boolean(rowOf(state.editing.slug)?.builtIn);
    await api('/api/admin/tenants', { method: 'POST', body: JSON.stringify(isNew ? { action: 'create', record } : { action: 'update', slug: state.editing.slug, record }) });
    await loadTenants();
    lockSections(false);
    state.savedSlug = record.slug;
    clearErrors();
    if (isNew) { state.editing = null; await go(`#/c/${encodeURIComponent(record.slug)}/flipspeak`, { replace: true }); setStatus(`${record.company.name} added. Issue its FlipSpeak crew code here.`, 'good'); }
    else if (wasBuiltIn) { openRecord(state.route); setStatus('Saved as its record. FlipSpeak is open for it now.', 'good'); }
    else { state.editing.snapshot = submitted; setStatus('Saved', 'good'); $('form-title').textContent = record.company.name; openRecordMeta(); }
  } catch (error) {
    lockSections(false);
    if (error.status === 401 || error.status === 403) { showDoor(error.status === 403 ? 'not-owner' : 'signed-out'); return; }
    const errors = {};
    for (const issue of error.issues || []) { const id = fieldForIssue(issue.path); if (id && !errors[id]) errors[id] = issue.message; }
    if (Object.keys(errors).length) showErrors(errors); else setStatus(error.message, 'error');
  } finally { lockSections(false); button.classList.remove('is-busy'); syncSaveBar(); renderList(); }
});

function openRecordMeta() {
  const row = rowOf(state.editing?.slug);
  if (!row) return;
  const record = recordOf(row);
  const pill = $('detail-meta').querySelector('.status-pill');
  if (pill) { pill.className = `status-pill status-${record.status}`; pill.lastChild.textContent = STATUS_LABEL[record.status]; }
}

// ---------- Rename, archive, restore ----------
$('rename').addEventListener('click', async () => {
  const from = state.editing?.slug; if (!from) return;
  const to = await askDialog({
    title: 'Rename the short name', body: 'The company, its trade settings and its FlipSpeak code move to the new name together. FlipSpeak crews keep using the same code.',
    confirmLabel: 'Rename', input: { label: 'New short name', value: from, hint: '2 to 40 lowercase letters, numbers or hyphens.', validate: value => !/^[a-z0-9-]{2,40}$/.test(value) ? 'Use 2 to 40 lowercase letters, numbers or hyphens.' : value !== from && state.tenants.some(t => t.slug === value) ? 'Another company already uses this short name.' : '' },
  });
  if (!to || to === from) return;
  try {
    const result = await api('/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'rename', from, to }) });
    await loadTenants();
    // Unsaved edits stay in the form; only the short name and the saved copy move.
    const pending = isDirty();
    const edits = read();
    state.editing.slug = to; $('slug').value = to;
    const saved = recordOf(rowOf(to));
    if (pending) { fill(saved); state.editing.snapshot = JSON.stringify(read()); fill({ ...edits, slug: to }); } else state.editing.snapshot = JSON.stringify(read());
    state.route = { ...state.route, slug: to };
    history.replaceState(null, '', hashOf(state.route));
    setStatus(result.movedCode ? `Renamed to ${to}. Its FlipSpeak code moved with it.` : `Renamed to ${to}.`, 'good');
    openRecordShell();
  } catch (error) { setStatus(error.message, 'error'); }
});
function openRecordShell() { const keep = state.editing && isDirty() ? read() : null; openRecord(state.route); if (keep) { fill(keep); syncSaveBar(); } renderList(); }

$('archive').addEventListener('click', async () => {
  const slug = state.editing?.slug; if (!slug) return;
  const name = rowOf(slug)?.platform?.company?.name || slug;
  if (!(await askDialog({ title: `Archive ${name}?`, body: 'It goes out of service and its FlipSpeak crew is signed out. The record and code are kept; Restore brings it back as it was.', confirmLabel: 'Archive', tone: 'danger' }))) return;
  try { await api('/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'archive', slug }) }); await loadTenants(); setStatus(`${name} archived.`, 'good'); openRecordShell(); } catch (error) { setStatus(error.message, 'error'); }
});
$('restore').addEventListener('click', async () => {
  const slug = state.editing?.slug; if (!slug) return;
  const name = rowOf(slug)?.platform?.company?.name || slug;
  try { const result = await api('/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'restore', slug }) }); await loadTenants(); setStatus(`${name} restored as ${STATUS_LABEL[result.status]}.`, 'good'); openRecordShell(); } catch (error) { setStatus(error.message, 'error'); }
});

// ---------- Monthly report: preview and test copy (this deployment's company) ----------
$('report-preview').addEventListener('click', async () => {
  const button = $('report-preview'); button.disabled = true; $('report-status').textContent = 'Building the preview…'; $('report-status').dataset.kind = '';
  try {
    const report = await api('/api/admin/value-report');
    $('report-status').textContent = '';
    const frame = el('iframe', { class: 'report-frame', title: `Preview of ${report.subject}`, sandbox: '', srcdoc: report.html });
    const close = el('button', { type: 'button', class: 'btn btn-primary', text: 'Close' });
    const dialog = el('dialog', { class: 'dialog dialog-wide', 'aria-labelledby': 'report-title' },
      el('div', { class: 'dialog-panel' },
        el('div', { class: 'dialog-head' }, el('h2', { id: 'report-title', text: report.subject }), el('button', { type: 'button', class: 'icon-btn dialog-close', 'aria-label': 'Close', onclick: () => dialog.close() }, icon('close'))),
        el('p', { class: 'dialog-body', text: `From ${report.from} · replies go to ${report.replyTo} · ${report.recipients} owner address${report.recipients === 1 ? '' : 'es'} on the 1st. Counts are last month's, read just now.` }),
        frame, el('div', { class: 'dialog-actions' }, close)));
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { dialog.remove(); button.focus(); });
    document.body.append(dialog); dialog.showModal(); close.focus();
  } catch (error) { $('report-status').textContent = error.message; $('report-status').dataset.kind = 'error'; }
  finally { button.disabled = false; }
});
$('report-test').addEventListener('click', async () => {
  if (!(await askDialog({ title: 'Send a test copy to you?', body: 'The test goes to your own platform owner address only, marked Test. The company owner gets nothing.', confirmLabel: 'Send test' }))) return;
  const button = $('report-test'); button.disabled = true; $('report-status').textContent = 'Sending the test…'; $('report-status').dataset.kind = '';
  try { await api('/api/admin/value-report', { method: 'POST', body: JSON.stringify({ action: 'test' }) }); $('report-status').textContent = 'Test sent to your owner address.'; $('report-status').dataset.kind = 'good'; }
  catch (error) { $('report-status').textContent = error.message; $('report-status').dataset.kind = 'error'; }
  finally { button.disabled = false; }
});

// ---------- Sections (the route stops) ----------
function renderNav() {
  const nav = $('section-nav');
  if (!nav.childElementCount) {
    nav.replaceChildren(...SECTIONS.map(section => el('li', { class: 'stop' },
      el('button', { type: 'button', role: 'tab', id: `tab-${section.id}`, 'aria-controls': `sect-${section.id}`, 'data-section': section.id, onclick: () => selectSection(section.id), onkeydown: tabKeys },
        el('span', { class: 'mark', 'aria-hidden': 'true' }), el('span', { class: 'stop-name', text: section.label }), el('span', { class: 'stop-note' }), el('span', { class: 'visually-hidden stop-state' })))));
  }
  renderMarks();
}
function tabKeys(event) {
  const order = SECTIONS.map(s => s.id); const at = order.indexOf(event.currentTarget.dataset.section);
  const next = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: order.length - 1 }[event.key];
  if (next == null) return;
  event.preventDefault();
  const id = order[(next + order.length) % order.length];
  selectSection(id); $(`tab-${id}`).focus();
}
function selectSection(id) {
  if (state.route.section === id) return;
  state.route = { ...state.route, section: id };
  history.replaceState(null, '', hashOf(state.route));
  showSection(id, { animate: true });
}
function showSection(id, { animate = false } = {}) {
  for (const section of document.querySelectorAll('.sect')) {
    const on = section.dataset.section === id;
    section.hidden = !on;
    if (on && animate && !reduced.matches) { section.classList.remove('entering'); void section.offsetWidth; section.classList.add('entering'); }
  }
  for (const tab of document.querySelectorAll('#section-nav [role="tab"]')) {
    const on = tab.dataset.section === id;
    tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
    if (on && !desktop.matches) tab.scrollIntoView({ inline: 'center', block: 'nearest', behavior: reduced.matches ? 'auto' : 'smooth' });
  }
  if (id === 'flipspeak' && flipspeakPanel && state.editing?.slug) flipspeakPanel.refresh(false);
}
$('section-nav').setAttribute('aria-orientation', desktop.matches ? 'vertical' : 'horizontal');
desktop.addEventListener('change', () => $('section-nav').setAttribute('aria-orientation', desktop.matches ? 'vertical' : 'horizontal'));

const STATE_TEXT = { done: 'done', part: 'under way', none: 'not yet', off: 'off', far: 'not visible from this console', alert: 'needs attention' };
function renderMarks() {
  if (!state.editing) return;
  const row = state.editing.slug ? rowOf(state.editing.slug) : null;
  const stops = stopsFor(row ? { ...row, platform: { ...recordOf(row), ...read() } } : null, context());
  for (const section of SECTIONS) {
    const tab = $(`tab-${section.id}`); if (!tab) continue;
    const stop = stops[section.id];
    const mark = tab.querySelector('.mark');
    if (!mark.classList.contains(`mark-${stop.state}`)) { mark.className = `mark mark-${stop.state}`; if (stop.state === 'done' && !reduced.matches) mark.classList.add('just-done'); }
    tab.querySelector('.stop-note').textContent = stop.note || '';
    tab.querySelector('.stop-state').textContent = `: ${STATE_TEXT[stop.state]}${stop.note ? `, ${stop.note}` : ''}`;
  }
}
const context = () => ({ current: state.current, flipspeak: state.flipspeak, payState: state.payState, health: state.health });

// ---------- Company list ----------
function renderList() {
  const live = [], archived = [];
  for (const row of state.tenants) ((row.platform?.status || row.status) === 'archived' ? archived : live).push(row);
  $('tenant-list').replaceChildren(...live.map(listRow));
  $('archived-list').replaceChildren(...archived.map(listRow));
  $('archived-group').hidden = !archived.length;
  $('archived-count').textContent = `(${archived.length})`;
  if (archived.some(row => row.slug === state.route.slug)) $('archived-group').open = true;
  const listState = $('list-state');
  if (state.loaded && !state.tenants.length) {
    listState.hidden = false;
    listState.replaceChildren(el('div', { class: 'empty' }, icon('company', { size: 28 }), el('p', { class: 'empty-title', text: 'No companies yet' }), el('p', { text: 'Add the first company to set up its receptionist, services, FlipSpeak code and plan.' })));
  } else if (state.loaded) listState.hidden = true;
}
function listRow(row) {
  const record = recordOf(row);
  const stops = stopsFor(row, context());
  const selected = state.route.view === 'company' && state.route.slug === row.slug;
  return el('li', {}, el('a', {
    class: `row${selected ? ' is-selected' : ''}${state.savedSlug === row.slug ? ' is-saved' : ''}`, href: hashOf({ view: 'company', slug: row.slug, section: selected ? state.route.section : 'profile' }), 'aria-current': selected ? 'page' : null,
    onclick: event => { event.preventDefault(); go(hashOf({ view: 'company', slug: row.slug, section: 'profile' })); },
  },
  el('span', { class: 'row-top' }, el('span', { class: 'row-name', text: record.company.name || row.slug }), el('span', { class: 'row-go', 'aria-hidden': 'true' }, icon('next', { size: 18 }))),
  el('span', { class: 'row-meta' }, el('span', { class: `status-pill status-${record.status}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), STATUS_LABEL[record.status] || record.status), el('span', { class: 'mono', text: row.slug }), row.slug === state.current ? el('span', { class: 'this-deployment', text: 'This deployment' }) : null),
  el('span', { class: 'route route-mini', role: 'img', 'aria-label': `Route to live: ${SECTIONS.map(s => `${s.label} ${STATE_TEXT[stops[s.id].state]}`).join(', ')}` },
    ...SECTIONS.map(s => el('span', { class: 'stop', title: `${s.label}: ${STATE_TEXT[stops[s.id].state]}${stops[s.id].note ? ` (${stops[s.id].note})` : ''}` }, el('span', { class: `mark mark-${stops[s.id].state}` }), el('span', { class: 'stop-label', text: s.short }))))));
}

// ---------- Loading, the door, and errors ----------
async function loadTenants() {
  const data = await api('/api/admin/tenants');
  state.tenants = data.tenants || []; state.current = data.current || 'legacy-ai'; state.loaded = true;
  healthPanel?.setCompany(currentName());
}
async function loadExtras() {
  // Marks for FlipSpeak and Payments; each failure only leaves its marks as "not yet".
  const [flip, pay] = await Promise.allSettled([api('/api/admin/flipspeak'), api('/api/admin/payments')]);
  if (flip.status === 'fulfilled') for (const t of flip.value.tenants || []) state.flipspeak.set(t.slug, t);
  if (pay.status === 'fulfilled') state.payState = pay.value.state || 'none';
  renderList(); renderMarks();
}

function showDoor(kind) {
  $('boot').hidden = true; $('console').hidden = true; $('sign-out').hidden = true; $('back').hidden = true; $('door').hidden = false;
  const copy = {
    'signed-out': ['Sign in to open the console', 'The console opens with your owner sign-in. There is no separate password. You come straight back here afterwards.'],
    'not-owner': ['This sign-in can’t open the console', 'The console is only for the platform owner. Sign out here, then sign in with the owner account.'],
    offline: ['The console could not reach the server', 'Nothing was changed. Check the connection, then try again.'],
  }[kind];
  $('door-title').textContent = copy[0]; $('door-note').textContent = copy[1];
  $('door-link').hidden = kind !== 'signed-out'; $('door-retry').hidden = kind !== 'offline'; $('door-sign-out').hidden = kind !== 'not-owner';
  $('door').querySelector('.btn:not([hidden])')?.focus();
}

function showListError(error) {
  const box = $('list-state');
  box.hidden = false;
  box.replaceChildren(el('div', { class: 'empty is-error', role: 'alert' }, icon('alert', { size: 28 }), el('p', { class: 'empty-title', text: 'The company list did not load' }), el('p', { text: error.message }),
    el('button', { type: 'button', class: 'btn btn-primary', onclick: () => start() }, icon('refresh'), el('span', { text: 'Try again' }))));
}

async function openConsole() {
  $('boot').hidden = true; $('door').hidden = true; $('console').hidden = false; $('sign-out').hidden = false;
  if (!healthPanel) healthPanel = mountHealthPanel($('health'), { onSignedOut: status => showDoor(status === 403 ? 'not-owner' : 'signed-out'), wide: () => desktop.matches, onData: data => { state.health = data; renderList(); renderMarks(); renderLiveChecks(); } });
  try {
    await loadTenants();
  } catch (error) {
    if (error.status === 401 || error.status === 403) { showDoor(error.status === 403 ? 'not-owner' : 'signed-out'); return; }
    state.loaded = false; showListError(error); $('detail').hidden = true; return;
  }
  $('detail').hidden = false;
  healthPanel.setCompany(currentName());
  applyRoute(parse(location.hash));
  loadExtras();
}

function renderLiveChecks() {
  const box = $('live-checks');
  const isCurrent = state.editing?.slug && state.editing.slug === state.current;
  box.hidden = !isCurrent;
  if (!isCurrent) return;
  const h = state.health;
  const text = !h ? 'Live checks for this deployment are loading.' : !h.checks.length ? 'No scheduled checks have run in the last three days.' : h.failing ? `${h.failing} of ${h.checks.length} live checks are failing.` : `All ${h.checks.length} live checks are passing.`;
  box.replaceChildren(icon(h && (h.failing || h.incidents?.length) ? 'alert' : 'pulse'), el('p', {}, el('b', { text: 'Checked live, not by hand. ' }), text, ' ', el('button', { type: 'button', class: 'link', text: 'See every check', onclick: showHealth })));
}
async function showHealth() {
  if (phone.matches) await go('#/');
  const details = $('health').querySelector('details'); if (details) details.open = true;
  $('health-pane').scrollIntoView({ behavior: reduced.matches ? 'auto' : 'smooth', block: 'start' });
  $('health').querySelector('h2')?.setAttribute('tabindex', '-1'); $('health').querySelector('h2')?.focus({ preventScroll: true });
}

async function start() {
  $('door').hidden = true; $('boot').hidden = false;
  let status;
  try {
    const response = await fetch('/api/admin/login', { credentials: 'same-origin', cache: 'no-store' });
    status = await response.json();
  } catch { showDoor('offline'); return; }
  if (status.admin) await openConsole(); else showDoor(status.signedIn ? 'not-owner' : 'signed-out');
}

$('new-tenant').addEventListener('click', () => go('#/new/profile'));
$('back').addEventListener('click', () => go('#/'));
$('door-retry').addEventListener('click', start);
const signOut = async () => { if (isDirty() && !(await guard({ view: 'list', slug: '' }))) return; state.editing = null; try { await fetch('/api/owner/login', { method: 'DELETE', credentials: 'same-origin' }); } catch { /* the door still shows */ } location.replace('/admin/'); };
// Signing out here signs out of the owner workspace too, because it is the same sign-in.
$('sign-out').addEventListener('click', signOut);
$('door-sign-out').addEventListener('click', signOut);
hydrateIcons();
start();
