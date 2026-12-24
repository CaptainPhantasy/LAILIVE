// Easy Street console: every client in one list, each client's own install one press away.
// The console holds no customer of any client. It keeps who each client is and how far
// their setup has got; how their install is doing is asked for when the page is opened.
import { askDialog } from '../../src/shared/dialog.js';
import { mountFlipspeakPanel } from '../../src/shared/flipspeak-panel.js';
import { el, formatMobile, normalizeMobile, parseMoney, planTotal, slugify, when } from '../../src/shared/format.js';
import { healthRows, plainCheck, toneOf } from '../../src/shared/health-model.js';
import { hydrateIcons, icon } from '../../src/shared/icons.js';
import { createDoor } from './door.js';
import { GROUPS, SECTIONS, SERVICES, STATUS_LABEL, STEPS, checkClient, defaultClient, fieldForIssue, marksFor, sectionOfField, tidyAddress } from './model.js';

const $ = id => document.getElementById(id);
const phone = matchMedia('(max-width: 599px)');
const desktop = matchMedia('(min-width: 1100px)');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

async function api(path, options = {}) {
  let response;
  try { response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, credentials: 'same-origin', cache: 'no-store' }); }
  catch { throw Object.assign(new Error('The console could not be reached. Check the connection and try again.'), { status: 0 }); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'That did not go through. Try again.'), { status: response.status, issues: data.issues });
  return data;
}

const state = { clients: [], codes: new Map(), loaded: false, route: { view: 'list', slug: '', section: 'client' }, editing: null, slugTouched: false, savedSlug: '', quiet: false, healthFor: '' };
const VIEWS = ['boot', 'door', 'codes', 'security', 'console'];
function show(view) {
  for (const id of VIEWS) $(id).hidden = id !== view;
  const inside = view === 'console' || view === 'security';
  $('sign-out').hidden = !inside; $('security-link').hidden = !inside;
  if (view !== 'console') $('back').hidden = view !== 'security';
}
const door = createDoor({ api, show, onSignedIn: enter });
const signedOut = error => { if (error?.status !== 401) return false; state.loaded = false; state.editing = null; door.start('Your sign-in ended. Sign in again.').catch(fatal); return true; };

function fatal(error) {
  show('door');
  $('door-title').textContent = 'The console did not open'; $('door-note').textContent = error.message;
  const retry = el('button', { type: 'button', class: 'btn btn-primary' }, icon('refresh'), el('span', { text: 'Try again' }));
  retry.addEventListener('click', () => location.reload());
  $('door-body').replaceChildren(el('div', { class: 'door-actions' }, retry));
}

// ---------- Where we are, kept in the address so Back and reload work ----------
const known = section => SECTIONS.some(item => item.id === section);
const parse = hash => {
  const [, view = '', a = '', b = ''] = hash.replace(/^#/, '').split('/');
  if (view === 'c' && a) { let slug = ''; try { slug = decodeURIComponent(a); } catch { /* not one of ours */ } return { view: 'client', slug, section: known(b) ? b : 'client' }; }
  if (view === 'new') return { view: 'new', slug: '', section: known(a) ? a : 'client' };
  if (view === 'sign-in') return { view: 'security', slug: '', section: 'client' };
  return { view: 'list', slug: '', section: 'client' };
};
const hashOf = route => route.view === 'client' ? `#/c/${encodeURIComponent(route.slug)}/${route.section}` : route.view === 'new' ? `#/new/${route.section}` : route.view === 'security' ? '#/sign-in' : '#/';
const sameRecord = (a, b) => a.view === b.view && a.slug === b.slug;
const isDirty = () => Boolean(state.editing) && JSON.stringify(read()) !== state.editing.snapshot;
function setHash(hash, replace) {
  if (location.hash === hash) return;
  state.quiet = true;
  if (replace) history.replaceState(null, '', hash); else location.hash = hash;
  setTimeout(() => { state.quiet = false; }, 0);
}
// While a save is on its way its answer belongs to the client on the page, so the page stays there.
const mayLeave = target => {
  if (sameRecord(target, state.route)) return true;
  if (state.saving) { setStatus('Still saving. Try again in a moment.'); return false; }
  return !isDirty() || askDialog({ title: 'Discard unsaved changes?', body: `Your changes to ${$('company-name').value.trim() || 'this client'} have not been saved.`, confirmLabel: 'Discard changes', cancelLabel: 'Keep editing', tone: 'danger' });
};
async function go(hash, { replace = false } = {}) {
  const target = parse(hash);
  if (!(await mayLeave(target))) return;
  setHash(hash, replace);
  applyRoute(target);
}
addEventListener('hashchange', async () => {
  if (state.quiet || !state.loaded) return;
  const target = parse(location.hash);
  if ((state.saving || isDirty()) && !sameRecord(target, state.route)) { setHash(hashOf(state.route), true); if (!(await mayLeave(target))) return; setHash(hashOf(target), true); }
  applyRoute(target);
});
addEventListener('beforeunload', event => { if (isDirty()) { event.preventDefault(); event.returnValue = ''; } });
document.querySelector('.mark-word').addEventListener('click', event => { event.preventDefault(); if (state.loaded) go('#/'); });
$('security-link').addEventListener('click', event => { event.preventDefault(); go('#/sign-in'); });
$('back').addEventListener('click', () => go('#/'));
$('new-client').addEventListener('click', () => go('#/new/client'));

function applyRoute(route) {
  if (route.view === 'security') { state.editing = null; state.route = route; door.security().catch(error => { if (!signedOut(error)) fatal(error); }); return; }
  show('console');
  const active = state.clients.filter(client => client.status !== 'archived');
  if (route.view === 'client' && !clientOf(route.slug)) route = { view: 'list', slug: '', section: 'client' };
  // On a tablet or computer the middle of the page is never empty.
  if (route.view === 'list' && !phone.matches) route = active.length ? { view: 'client', slug: inOrder(active)[0].slug, section: 'client' } : { view: 'new', slug: '', section: 'client' };
  const newRecord = !sameRecord(route, state.route) || !state.editing;
  const newSection = route.section !== state.route.section;
  state.route = route;
  setHash(hashOf(route), true);
  if (route.view === 'list') { state.editing = null; setView('list'); renderList(); return; }
  if (newRecord) openRecord(route);
  showSection(route.section, newSection && !newRecord);
  setView('detail');
  renderList();
}
function setView(view) {
  const box = $('console');
  if (box.dataset.view !== view && phone.matches && !reduced.matches) { box.classList.remove('pushing', 'popping'); void box.offsetWidth; box.classList.add(view === 'detail' ? 'pushing' : 'popping'); }
  if (box.dataset.view !== view && phone.matches) scrollTo({ top: 0 });
  box.dataset.view = view;
  $('back').hidden = !(phone.matches && view === 'detail');
}
phone.addEventListener('change', () => { if (state.loaded) applyRoute({ ...state.route }); });
desktop.addEventListener('change', () => { $('health-details').open = desktop.matches; });

// ---------- The list ----------
const clientOf = slug => state.clients.find(client => client.slug === slug);
const inOrder = list => GROUPS.flatMap(([status]) => list.filter(client => client.status === status));
function row(client) {
  const selected = state.route.view === 'client' && state.route.slug === client.slug;
  const steps = STEPS.filter(step => client.readiness?.[step]).length;
  const meta = client.status === 'provisioning' ? `${steps} of ${STEPS.length} setup steps marked` : client.address ? client.address.replace('https://', '') : client.contact?.name || 'No address yet';
  const link = el('a', { class: `row${selected ? ' is-selected' : ''}${state.savedSlug === client.slug ? ' is-saved' : ''}`, href: `#/c/${encodeURIComponent(client.slug)}/client`, 'aria-current': selected ? 'true' : null },
    el('span', { class: 'row-top' }, el('span', { class: 'row-name', text: client.company.name }), el('span', { class: 'row-go' }, icon('next', { size: 18 }))), el('span', { class: 'row-meta', text: meta }));
  link.addEventListener('click', event => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); go(`#/c/${encodeURIComponent(client.slug)}/${state.route.view === 'client' && !phone.matches ? state.route.section : 'client'}`); });
  return el('li', {}, link);
}
function renderList() {
  const groups = GROUPS.map(([status, label]) => [label, state.clients.filter(client => client.status === status)]).filter(([, list]) => list.length);
  $('client-groups').replaceChildren(...groups.map(([label, list]) => el('section', { class: 'client-group' }, el('h2', { class: 'group-title' }, el('span', { text: label }), el('span', { class: 'count', text: String(list.length) })), el('ul', { class: 'tenant-list' }, ...list.map(row)))));
  const archived = state.clients.filter(client => client.status === 'archived');
  $('archived-group').hidden = !archived.length; $('archived-count').textContent = `(${archived.length})`;
  $('archived-list').replaceChildren(...archived.map(row));
  $('list-state').hidden = Boolean(groups.length);
  if (!groups.length) $('list-state').replaceChildren(el('div', { class: 'empty' }, icon('company', { size: 28 }), el('p', { class: 'empty-title', text: 'No clients yet' }), el('p', { text: 'Add the first one with Add client.' })));
}

// ---------- One client ----------
function openRecord(route) {
  const client = route.view === 'client' ? clientOf(route.slug) : null;
  state.editing = { slug: client?.slug || null, version: client?.version || '', snapshot: '' };
  state.slugTouched = Boolean(client);
  if (state.savedSlug !== client?.slug) state.savedSlug = '';
  clearErrors();
  fill(client || defaultClient());
  state.editing.snapshot = JSON.stringify(read());
  $('open-status').textContent = '';
  dress(client);
  if (client) mountFlipspeakPanel($('flipspeak'), { slug: client.slug, endpoint: '/api/codes', onSignedOut: () => signedOut({ status: 401 }), onChange: list => { for (const item of list) state.codes.set(item.slug, item); renderMarks(); } });
  else $('flipspeak').replaceChildren(el('p', { class: 'callout' }, icon('translate'), el('span', { text: 'Add the client first. Its crew code is made here once it is saved.' })));
  renderNav(); syncSaveBar(); loadHealth(client);
}
/** Everything about the open client that is not a field he edits. */
function dress(client) {
  const archived = client?.status === 'archived';
  $('form-title').textContent = client ? client.company.name : 'New client';
  $('detail-meta').replaceChildren(...(client ? [el('span', { class: `status-pill status-${client.status}` }, el('span', { class: 'dot', 'aria-hidden': 'true' }), STATUS_LABEL[client.status]), el('span', { class: 'mono', text: client.address ? client.address.replace('https://', '') : client.slug })] : [el('span', { text: 'A name is enough to put them on the waiting list. The rest can wait.' })]));
  $('open-client').hidden = !client?.address || archived;
  $('open-client').setAttribute('aria-label', client ? `Open ${client.company.name} as administrator` : 'Open');
  const fixed = Boolean(client);
  $('slug').readOnly = fixed; $('slug').classList.toggle('is-fixed', fixed);
  $('rename').hidden = !client || Boolean(client.address);
  $('slug-hint').textContent = !client ? 'Made from the name. Their install runs under it, so settle it before the install is built.' : client.address ? 'Fixed: their install runs under this name.' : 'Change it with Rename, up to the day their install is built.';
  for (const input of document.querySelectorAll('input[name="status"]')) input.disabled = archived;
  $('archived-note').hidden = !archived;
  if (archived) $('archived-note').textContent = `Archived. FlipSpeak is off for them. Restore brings them back as "${STATUS_LABEL[client.archivedFrom || 'waiting']}".`;
  $('archive-zone').hidden = !client;
  $('archive').hidden = archived; $('restore').hidden = !archived;
  $('archive-title').textContent = archived ? 'Restore this client' : 'Archive this client';
  $('archive-text').textContent = archived ? 'Puts them back on the list as they were.' : 'Takes them off the list and switches FlipSpeak off. Everything here is kept, and Restore brings it back. Their install is not touched.';
}

function fill(client) {
  const c = { ...defaultClient(), ...client };
  $('company-name').value = c.company.name; $('slug').value = c.slug; $('address').value = c.address || '';
  $('contact-name').value = c.contact?.name || ''; $('contact-email').value = c.contact?.email || ''; $('contact-mobile').value = formatMobile(c.contact?.mobile || '');
  $(`status-${c.status === 'archived' ? c.archivedFrom || 'waiting' : c.status}`).checked = true;
  for (const [id, key] of SERVICES) $(id).checked = Boolean(c.services?.enabled?.includes(key));
  $(c.plan?.mode === 'bundle_six' ? 'plan-bundle' : 'plan-per-service').checked = true;
  $('per-service').value = ((c.plan?.perServiceCents ?? 10000) / 100).toFixed(2); $('bundle').value = ((c.plan?.bundleCents ?? 49999) / 100).toFixed(2);
  for (const step of STEPS) $(`step-${step}`).checked = Boolean(c.readiness?.[step]);
  $('setup-notes').value = c.readiness?.notes || '';
  syncPlan();
}
function read() {
  const client = clientOf(state.editing?.slug);
  return {
    slug: $('slug').value.trim().toLowerCase(),
    status: client?.status === 'archived' ? 'archived' : document.querySelector('input[name="status"]:checked')?.value || 'waiting',
    company: { name: $('company-name').value.trim() },
    address: tidyAddress($('address').value) ?? $('address').value.trim(),
    contact: { name: $('contact-name').value.trim(), email: $('contact-email').value.trim(), mobile: normalizeMobile($('contact-mobile').value) ?? $('contact-mobile').value.trim() },
    services: { enabled: SERVICES.filter(([id]) => $(id).checked).map(([, key]) => key) },
    plan: { mode: $('plan-bundle').checked ? 'bundle_six' : 'per_service', perServiceCents: parseMoney($('per-service').value), bundleCents: parseMoney($('bundle').value) },
    readiness: { ...Object.fromEntries(STEPS.map(step => [step, $(`step-${step}`).checked])), notes: $('setup-notes').value.trim() },
  };
}
function syncPlan() {
  const record = { services: { enabled: SERVICES.filter(([id]) => $(id).checked) }, plan: { mode: $('plan-bundle').checked ? 'bundle_six' : 'per_service', perServiceCents: parseMoney($('per-service').value), bundleCents: parseMoney($('bundle').value) } };
  $('service-count').textContent = `${record.services.enabled.length} of ${SERVICES.length}`;
  $('plan-total').textContent = planTotal(record);
  $('per-service').closest('.field').classList.toggle('is-quiet', record.plan.mode === 'bundle_six');
  $('bundle').closest('.field').classList.toggle('is-quiet', record.plan.mode !== 'bundle_six');
}
$('company-name').addEventListener('input', () => { if (!state.editing?.slug && !state.slugTouched) $('slug').value = slugify($('company-name').value); });
$('slug').addEventListener('input', () => { state.slugTouched = true; });
$('contact-mobile').addEventListener('blur', () => { const value = normalizeMobile($('contact-mobile').value); if (value) $('contact-mobile').value = formatMobile(value); });
const onEdit = event => { syncPlan(); syncSaveBar(); const id = event?.target?.id; if (id && $(`${id}-error`)?.textContent) setFieldError(id, ''); };
$('client-form').addEventListener('input', onEdit);
$('client-form').addEventListener('change', onEdit);

// ---------- Saving ----------
function setStatus(text, kind = '') { $('form-status').textContent = text; $('form-status').dataset.kind = kind; if (text) $('detail').classList.remove('is-idle'); }
function syncSaveBar() {
  const isNew = !state.editing?.slug, dirty = isDirty(), saved = state.savedSlug === state.editing?.slug && !isNew;
  $('save-client').disabled = !isNew && !dirty;
  $('save-client').classList.toggle('is-saved', saved && !dirty);
  $('save-label').textContent = isNew ? 'Add client' : dirty ? 'Save changes' : saved ? 'Saved' : 'No changes';
  $('detail').classList.toggle('is-dirty', dirty);
  if (dirty && $('form-status').dataset.kind !== 'error') setStatus('Unsaved changes');
  else if (!dirty && $('form-status').textContent === 'Unsaved changes') setStatus('');
  $('detail').classList.toggle('is-idle', !isNew && !dirty && !saved && !$('form-status').textContent);
}
function setFieldError(id, message) {
  const input = $(id);
  if ($(`${id}-error`)) $(`${id}-error`).textContent = message;
  if (message) input?.setAttribute('aria-invalid', 'true'); else input?.removeAttribute('aria-invalid');
  input?.closest('.field')?.classList.toggle('has-error', Boolean(message));
}
function clearErrors() {
  for (const node of document.querySelectorAll('#client-form .field-error')) if (node.textContent) setFieldError(node.id.replace(/-error$/, ''), '');
  $('form-summary').hidden = true; setStatus('');
}
const labelOf = id => (document.querySelector(`label[for="${id}"]`)?.firstChild?.textContent || id).trim();
function focusField(id) {
  const section = sectionOfField(id);
  if (section !== state.route.section) { state.route = { ...state.route, section }; setHash(hashOf(state.route), true); showSection(section); }
  $(id).focus({ preventScroll: true });
  $(id).scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' });
}
function showErrors(errors) {
  clearErrors();
  const list = Object.entries(errors);
  for (const [id, message] of list) setFieldError(id, message);
  $('form-summary').replaceChildren(el('p', {}, icon('alert'), el('b', { text: list.length === 1 ? 'One field needs attention before saving.' : `${list.length} fields need attention before saving.` })), el('ul', {}, ...list.map(([id]) => el('li', {}, el('button', { type: 'button', class: 'link', text: labelOf(id), onclick: () => focusField(id) })))));
  $('form-summary').hidden = false;
  setStatus('Not saved yet', 'error');
  focusField(list[0][0]);
}
const change = body => api('/api/clients', { method: 'POST', body: JSON.stringify(body) });
async function loadClients() {
  state.clients = (await api('/api/clients')).clients;
}
$('client-form').addEventListener('submit', async event => {
  event.preventDefault();
  const record = read(), isNew = !state.editing.slug;
  const errors = checkClient(record, { mobileOk: normalizeMobile($('contact-mobile').value) !== null, taken: isNew && Boolean(clientOf(record.slug)) });
  if (Object.keys(errors).length) { showErrors(errors); return; }
  const button = $('save-client'); button.disabled = true; button.classList.add('is-busy'); $('save-label').textContent = 'Saving…'; setStatus('');
  state.saving = true;
  // The fields hold still while it saves, so what is marked Saved is what was sent.
  for (const section of document.querySelectorAll('#client-form .sect')) section.inert = true;
  try {
    const addressBefore = clientOf(state.editing.slug)?.address || '';
    const moved = !isNew && record.address && record.address !== addressBefore;
    if (moved) setStatus('Confirm the new address with your passkey.');
    const confirm = moved ? { confirm: await door.touch(`address:${record.slug}`) } : {};
    await change(isNew ? { action: 'create', record } : { action: 'update', slug: state.editing.slug, version: state.editing.version, record, ...confirm });
    await loadClients();
    const client = clientOf(record.slug);
    state.savedSlug = record.slug;
    clearErrors();
    state.saving = false;
    if (isNew) { state.editing = null; await go(`#/c/${encodeURIComponent(record.slug)}/client`, { replace: true }); state.savedSlug = record.slug; setStatus(`${record.company.name} was added.`, 'good'); }
    else { fill(client); state.editing.version = client.version; state.editing.snapshot = JSON.stringify(read()); dress(client); setStatus('Saved', 'good'); if (client.address !== addressBefore) loadHealth(client); }
  } catch (error) {
    if (signedOut(error)) return;
    const found = {};
    for (const issue of error.issues || []) { const id = fieldForIssue(issue.path); if (id && !found[id]) found[id] = issue.message; }
    if (Object.keys(found).length) showErrors(found); else setStatus(error.message, 'error');
  } finally {
    state.saving = false;
    for (const section of document.querySelectorAll('#client-form .sect')) section.inert = false;
    button.classList.remove('is-busy');
    if (state.editing) { syncSaveBar(); renderMarks(); renderList(); }
  }
});
const act = run => async () => { const client = clientOf(state.editing?.slug); if (!client) return; try { await run(client); } catch (error) { if (!signedOut(error)) setStatus(error.message, 'error'); } };
const reopen = slug => { state.editing = null; applyRoute({ ...state.route, view: 'client', slug }); };
$('rename').addEventListener('click', act(async client => {
  if (isDirty()) { setStatus('Save or undo your changes first, then rename.', 'error'); return; }
  const to = await askDialog({ title: 'Rename the short name', body: 'The client and its FlipSpeak code move to the new name together. Crews keep the same code.', confirmLabel: 'Rename', input: { label: 'New short name', value: client.slug, hint: '2 to 40 lowercase letters, numbers or hyphens.', validate: value => !/^[a-z0-9-]{2,40}$/.test(value) ? 'Use 2 to 40 lowercase letters, numbers or hyphens.' : value !== client.slug && clientOf(value) ? 'Another client already uses this short name.' : '' } });
  if (!to || to === client.slug) return;
  await change({ action: 'rename', from: client.slug, to }); await loadClients(); reopen(to); setStatus(`Renamed to ${to}.`, 'good');
}));
$('archive').addEventListener('click', act(async client => {
  if (!(await askDialog({ title: `Archive ${client.company.name}?`, body: 'They leave the list and their FlipSpeak crew is signed out. Everything here is kept, their install keeps running, and Restore brings them back.', confirmLabel: 'Archive', tone: 'danger' }))) return;
  await change({ action: 'archive', slug: client.slug }); await loadClients(); reopen(client.slug); setStatus(`${client.company.name} is archived.`, 'good');
}));
$('restore').addEventListener('click', act(async client => { await change({ action: 'restore', slug: client.slug }); await loadClients(); reopen(client.slug); setStatus(`${client.company.name} is back on the list.`, 'good'); }));

// ---------- Opening a client's own install ----------
$('open-client').addEventListener('click', async () => {
  const client = clientOf(state.editing?.slug); if (!client) return;
  if (isDirty()) { $('open-status').textContent = 'Save or undo your changes first, then open.'; $('open-status').dataset.kind = 'error'; return; }
  const reason = await askDialog({ title: `Open ${client.company.name}?`, body: 'You confirm with Face ID, Touch ID or your security key, then go in as administrator for up to one hour. The visit is written down in their install, where the owner can read it. If you are signed in there as the owner in this browser, this replaces that sign-in.', confirmLabel: 'Confirm and open', input: { label: 'What for? (optional)', value: '', hint: 'The owner sees this next to the visit.', validate: value => (value.length > 200 ? 'Keep it under 200 characters.' : '') } });
  if (reason === false) return;
  const button = $('open-client'), status = $('open-status');
  button.disabled = true; status.textContent = ''; status.dataset.kind = '';
  try {
    const confirm = await door.touch(`open:${client.slug}`);
    status.textContent = `Opening ${client.company.name}…`;
    const pass = await api('/api/open', { method: 'POST', body: JSON.stringify({ slug: client.slug, reason, confirm }) });
    // The pass goes in the body of a form, so it is never in an address or a history list.
    const form = el('form', { method: 'post', action: pass.enter, hidden: true }, el('input', { type: 'hidden', name: 'code', value: pass.code }));
    document.body.append(form); form.submit(); form.remove();
  } catch (error) { if (!signedOut(error)) { status.textContent = error.message; status.dataset.kind = 'error'; } }
  finally { button.disabled = false; }
});
// Coming back with the browser's Back button may show the page as it was left.
addEventListener('pageshow', event => { if (event.persisted && state.loaded) { $('open-status').textContent = ''; loadClients().catch(signedOut); } });

// ---------- Sections ----------
function renderNav() {
  const nav = $('section-nav');
  if (!nav.childElementCount) nav.replaceChildren(...SECTIONS.map(section => el('li', { class: 'stop', role: 'presentation' }, el('button', { type: 'button', role: 'tab', id: `tab-${section.id}`, 'aria-controls': `sect-${section.id}`, 'data-section': section.id, onclick: () => pick(section.id), onkeydown: tabKeys }, el('span', { class: 'mark', 'aria-hidden': 'true' }), el('span', { class: 'stop-name', text: section.label }), el('span', { class: 'stop-note' })))));
  renderMarks();
}
function pick(section) { state.route = { ...state.route, section }; setHash(hashOf(state.route), true); showSection(section, true); }
function tabKeys(event) {
  const order = SECTIONS.map(section => section.id), at = order.indexOf(event.currentTarget.dataset.section);
  const next = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: order.length - 1 }[event.key];
  if (next == null) return;
  event.preventDefault();
  const id = order[(next + order.length) % order.length];
  pick(id); $(`tab-${id}`).focus();
}
function renderMarks() {
  const client = clientOf(state.editing?.slug) || defaultClient();
  const marks = marksFor(client, state.codes);
  for (const { id } of SECTIONS) {
    const tab = $(`tab-${id}`); if (!tab) return;
    tab.querySelector('.mark').className = `mark mark-${marks[id].state}`;
    tab.querySelector('.stop-note').textContent = marks[id].note;
  }
}
function showSection(id, animate = false) {
  for (const section of document.querySelectorAll('#client-form .sect')) {
    const on = section.dataset.section === id;
    section.hidden = !on; section.classList.toggle('entering', on && animate && !reduced.matches);
  }
  // A new section starts at its top, wherever the last one was scrolled to.
  if (animate) { const top = $('client-form').getBoundingClientRect().top - 180; if (top < 0) scrollBy({ top }); }
  for (const { id: other } of SECTIONS) { const tab = $(`tab-${other}`); if (!tab) continue; tab.setAttribute('aria-selected', String(other === id)); tab.tabIndex = other === id ? 0 : -1; }
  if (!desktop.matches) $(`tab-${id}`)?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: reduced.matches ? 'auto' : 'smooth' });
}

// ---------- How their install is doing ----------
async function loadHealth(client) {
  const summary = $('health-summary'), list = $('health-list');
  const say = (text, tone, mark) => { summary.replaceChildren(el('span', { class: `mark mark-${mark}`, 'aria-hidden': 'true' }), el('span', { text })); summary.dataset.tone = tone; };
  state.healthFor = client?.slug || '';
  $('health-running').textContent = ''; list.replaceChildren(); $('health-details').hidden = true; $('health-reload').hidden = !client?.address;
  if (!client) { say('Nothing to check yet.', '', 'none'); return; }
  if (!client.address) { say('No install yet. Once its address is saved, its version and checks show here.', '', 'none'); return; }
  say('Asking their install…', '', 'none');
  $('health').setAttribute('aria-busy', 'true'); $('health-reload').disabled = true;
  try {
    const data = await api(`/api/health?client=${encodeURIComponent(client.slug)}`);
    if (state.healthFor !== client.slug) return;
    const rows = healthRows(data), failing = rows.filter(item => !item.ok).length, tone = toneOf(data);
    if (!rows.length && !data.lastRun) say('Their install answers. Its hourly checks have not run yet.', '', 'none');
    else say(tone === 'stopped' ? 'Their install answers, but none of its checks has run in three days.' : failing ? `${failing} of ${rows.length} checks failing` : `All ${rows.length} checks passing`, tone === 'good' ? 'good' : 'bad', tone === 'good' ? 'done' : 'alert');
    $('health-running').textContent = `Easy Street ${data.running.version}${data.lastRun ? ` · checks last ran ${when(data.lastRun)}` : ''}${data.companyDetails === 'not saved' ? ' · company details not filled in yet' : ''}`;
    list.replaceChildren(...rows.map(item => { const plain = plainCheck(item); return el('li', { class: `health-item ${item.ok ? 'is-good' : 'is-bad'}` }, el('span', { class: `mark mark-${item.ok ? 'done' : 'alert'}`, 'aria-hidden': 'true' }), el('div', {}, el('strong', { text: plain.name }), el('small', { text: item.ok ? 'OK' : item.since ? `Failing since ${when(item.since)}` : 'Failing' }), !item.ok && plain.impact ? el('small', { class: 'impact', text: plain.impact }) : null, !item.ok && item.detail ? el('small', { class: 'health-detail', text: item.detail }) : null)); }));
    $('health-details').hidden = !rows.length; $('health-details').open = desktop.matches || failing > 0;
  } catch (error) { if (state.healthFor === client.slug && !signedOut(error)) say(error.message, 'error', 'alert'); }
  finally { if (state.healthFor === client.slug) { $('health').removeAttribute('aria-busy'); $('health-reload').disabled = false; } }
}
$('health-reload').addEventListener('click', () => loadHealth(clientOf(state.editing?.slug)));

// ---------- Start and end ----------
async function enter() {
  try {
    const [, codes] = await Promise.all([loadClients(), api('/api/codes').catch(() => ({ tenants: [] }))]);
    state.codes = new Map(codes.tenants.map(item => [item.slug, item]));
    state.loaded = true; state.editing = null;
    applyRoute(parse(location.hash));
  } catch (error) { if (!signedOut(error)) fatal(error); }
}
$('sign-out').addEventListener('click', async () => {
  if (!(await mayLeave({ view: 'away', slug: '' }))) return;
  try { await door.signOut(); } catch (error) { if (error.status !== 401) { setStatus(error.message, 'error'); return; } }
  state.editing = null;
  history.replaceState(null, '', '/');
  location.reload();
});
hydrateIcons();
door.start().catch(fatal);
