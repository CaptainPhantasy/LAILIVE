// Company details: the owner's page for what the receptionist, documents and notices run on,
// the monthly report, and the list of every time the administrator opened this install.
import { askDialog } from '../shared/dialog.js';
import { TIMEZONES, el, formatMobile, normalizeMobile, when } from '../shared/format.js';
import { hydrateIcons, icon } from '../shared/icons.js';
import { palette } from '../../lib/stationery/colors.js';
import { toPng } from './picture.js';
import { checkDetails, fieldForIssue, importWords, mergeImport, tabOfField, visitWords } from './model.js';

const $ = id => document.getElementById(id);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const COLORS = ['brand', 'second', 'third'];
const TABS = ['company', 'receptionist', 'report', 'visits'];
const state = { version: '', saved: false, viewer: 'owner', snapshot: '', details: null, tab: 'company', visitsLoaded: false, busy: false };

async function api(path, options = {}) {
  let response;
  try { response = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, credentials: 'same-origin', cache: 'no-store' }); }
  catch { throw Object.assign(new Error('The page could not reach your install. Check the connection and try again.'), { status: 0 }); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'That did not go through. Try again.'), { status: response.status, issues: data.issues });
  return data;
}
function show(view) { for (const id of ['boot', 'door', 'page']) $(id).hidden = id !== view; }

// ---------- Signing in ----------
async function openDoor(message = '') {
  show('door'); $('visit-banner').hidden = true;
  let configured = true;
  try { configured = (await api('/api/owner/login')).configured; } catch { /* the form still says what went wrong */ }
  $('door-form').hidden = !configured; $('door-link').hidden = configured; $('door-retry').hidden = true;
  $('door-title').textContent = configured ? 'Sign in' : 'Set your password first';
  $('door-note').textContent = message || (configured ? 'Use the same password as your workspace.' : 'You choose it once, in your workspace. Then come back here.');
  $('door-title').focus();
}
function fatal(error) {
  show('door'); $('door-form').hidden = true; $('door-link').hidden = true; $('door-retry').hidden = false;
  $('door-title').textContent = 'Company details did not open'; $('door-note').textContent = error.message;
}
$('door-retry').addEventListener('click', () => location.reload());
$('door-form').addEventListener('submit', async event => {
  event.preventDefault();
  const field = $('password');
  if (!field.value) { $('door-error').textContent = 'Type your password.'; field.focus(); return; }
  $('door-submit').disabled = true; $('door-error').textContent = '';
  try { await api('/api/owner/login', { method: 'POST', body: JSON.stringify({ password: field.value }) }); field.value = ''; await load(); }
  catch (error) { $('door-error').textContent = error.message; field.focus(); field.select(); }
  finally { $('door-submit').disabled = false; }
});
const signedOut = error => { if (error?.status !== 401) return false; openDoor(state.viewer === 'administrator' ? 'This administrator visit has ended.' : 'Your sign-in ended. Sign in again.'); return true; };

// ---------- Tabs, kept in the address ----------
const tabFromHash = () => { const name = location.hash.replace(/^#/, ''); return TABS.includes(name) ? name : 'company'; };
function openTab(name, { focus = false } = {}) {
  const changed = name !== state.tab; state.tab = name;
  for (const tab of TABS) {
    $(`tab-${tab}`).setAttribute('aria-selected', String(tab === name)); $(`tab-${tab}`).tabIndex = tab === name ? 0 : -1;
    $(`sect-${tab}`).hidden = tab !== name; $(`sect-${tab}`).classList.toggle('entering', tab === name && changed && !reduced.matches);
  }
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  if (changed) scrollTo({ top: 0 });
  if (focus) $(`tab-${name}`).focus();
  syncSave();
  if (name === 'visits') loadVisits();
}
for (const tab of TABS) {
  $(`tab-${tab}`).addEventListener('click', () => openTab(tab));
  $(`tab-${tab}`).addEventListener('keydown', event => {
    const at = TABS.indexOf(tab), next = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: TABS.length - 1 }[event.key];
    if (next == null) return;
    event.preventDefault(); openTab(TABS[(next + TABS.length) % TABS.length], { focus: true });
  });
}
addEventListener('hashchange', () => { if (!$('page').hidden) openTab(tabFromHash()); });

// ---------- The form ----------
function fill(details) {
  const { company: c, owner: o, receptionist: r } = details;
  $('company-name').value = c.name; $('domain').value = c.domain;
  $('brand-color').value = c.brandColor; $('second-color').value = c.secondaryColor; $('third-color').value = c.tertiaryColor;
  $('phone').value = formatMobile(c.phone); $('public-email').value = c.email; $('address').value = c.address; $('about').value = c.about; $('voice').value = c.voice;
  $('signer').value = o.name; $('signer-role').value = o.role;
  showColors();
  $('timezone').replaceChildren(...TIMEZONES.map(([value, label]) => el('option', { value, text: label })));
  if (!TIMEZONES.some(([value]) => value === c.timezone)) $('timezone').append(el('option', { value: c.timezone, text: c.timezone }));
  $('timezone').value = c.timezone;
  $('owner-email').value = o.signInEmail; $('owner-mobile').value = formatMobile(o.mobile); $('notifications').value = o.notificationEmails.join(', ');
  $('receptionist-enabled').checked = r.enabled; $('receptionist-name').value = r.name; $('receptionist-greeting').value = r.greeting; $('receptionist-hours').value = r.hours;
}
const read = () => ({
  company: { name: $('company-name').value.trim(), domain: $('domain').value.trim(), logoUrl: state.details?.company.logoUrl || '', brandColor: $('brand-color').value.trim(), secondaryColor: $('second-color').value.trim(), tertiaryColor: $('third-color').value.trim(), timezone: $('timezone').value,
    phone: normalizeMobile($('phone').value) ?? $('phone').value.trim(), email: $('public-email').value.trim(), address: $('address').value.trim(), about: $('about').value.trim(), voice: $('voice').value.trim() },
  owner: { name: $('signer').value.trim(), role: $('signer-role').value.trim(), signInEmail: $('owner-email').value.trim(), notificationEmails: $('notifications').value.split(/[,\n;]/).map(value => value.trim()).filter(Boolean), mobile: normalizeMobile($('owner-mobile').value) ?? $('owner-mobile').value.trim() },
  receptionist: { name: $('receptionist-name').value.trim(), enabled: $('receptionist-enabled').checked, greeting: $('receptionist-greeting').value.trim(), hours: $('receptionist-hours').value.trim() },
});
const isDirty = () => Boolean(state.snapshot) && JSON.stringify(read()) !== state.snapshot;
const say = (text, kind = '') => { $('save-status').textContent = text; $('save-status').dataset.kind = kind; };
function syncSave() {
  const dirty = isDirty(), kind = $('save-status').dataset.kind;
  if (dirty && kind !== 'error') say('Unsaved changes'); else if (!dirty && $('save-status').textContent === 'Unsaved changes') say('');
  // The bar follows an unsaved change to every tab, so it is never forgotten on another one.
  $('savebar').hidden = !dirty && !$('save-status').textContent;
  $('details').hidden = $('savebar').hidden && !['company', 'receptionist'].includes(state.tab);
  $('save').disabled = !dirty || state.busy; $('undo').hidden = !dirty;
}
function fieldError(id, message) {
  if ($(`${id}-error`)) $(`${id}-error`).textContent = message;
  if (message) $(id)?.setAttribute('aria-invalid', 'true'); else $(id)?.removeAttribute('aria-invalid');
}
function clearErrors() { for (const node of document.querySelectorAll('#details .field-error')) if (node.textContent) fieldError(node.id.replace(/-error$/, ''), ''); $('summary').hidden = true; }
function goTo(id) { openTab(tabOfField(id)); $(id).focus({ preventScroll: true }); $(id).scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' }); }
function showErrors(errors) {
  clearErrors();
  const list = Object.entries(errors);
  for (const [id, message] of list) fieldError(id, message);
  const label = id => (document.querySelector(`label[for="${id}"]`)?.firstChild?.textContent || id).trim();
  $('summary').replaceChildren(el('p', {}, icon('alert'), el('b', { text: list.length === 1 ? 'One field needs attention.' : `${list.length} fields need attention.` })), el('ul', {}, ...list.map(([id]) => el('li', {}, el('button', { type: 'button', class: 'link', text: label(id), onclick: () => goTo(id) })))));
  $('summary').hidden = false; say('Not saved yet', 'error'); syncSave(); goTo(list[0][0]);
}
function take(data) {
  const locked = data.contactsLocked;
  for (const id of ['owner-email', 'owner-mobile', 'notifications']) $(id).readOnly = locked;
  $('contacts-locked').hidden = !locked;
  state.version = data.version; state.saved = data.saved; state.viewer = data.viewer; state.details = data.details;
  $('own-stationery').hidden = !data.ownStationery; if (!$('import-site').value) $('import-site').value = data.details.company.domain; showLogo(data.logo);
  fill(data.details); state.snapshot = JSON.stringify(read());
  $('changes-zone').hidden = !data.changes.length;
  $('changes').replaceChildren(...data.changes.map(change => el('li', {}, el('b', { text: change.fields.join(', ') }), el('small', { text: `${change.by === 'administrator' ? 'Administrator' : 'Owner'} · ${when(change.at)}` }))));
  const to = data.details.owner.notificationEmails.length ? data.details.owner.notificationEmails : [data.details.owner.signInEmail].filter(Boolean);
  $('report-to').textContent = to.length ? `It goes to ${to.join(', ')}.` : 'Add an email under Company first, so it has somewhere to go.';
}
for (const type of ['input', 'change']) $('details').addEventListener(type, event => {
  if (['logo-file', 'import-site'].includes(event.target.id)) return;
  const swatch = COLORS.find(id => event.target.id === `${id}-swatch`);
  if (swatch) $(`${swatch}-color`).value = event.target.value;
  if (swatch || COLORS.some(id => event.target.id === `${id}-color`) || ['company-name', 'domain'].includes(event.target.id)) showColors();
  if (event.target.id && $(`${event.target.id}-error`)?.textContent) {
    fieldError(event.target.id, '');
    if (![...document.querySelectorAll('#details .field-error')].some(node => node.textContent)) $('summary').hidden = true;
  }
  if ($('save-status').dataset.kind) say('');
  syncSave();
});
for (const id of ['owner-mobile', 'phone']) $(id).addEventListener('blur', () => { const value = normalizeMobile($(id).value); if (value) $(id).value = formatMobile(value); });
$('undo').addEventListener('click', () => { fill(state.details); clearErrors(); say(''); syncSave(); });
addEventListener('beforeunload', event => { if (isDirty()) { event.preventDefault(); event.returnValue = ''; } });
$('details').addEventListener('submit', async event => {
  event.preventDefault();
  if (state.busy || !isDirty()) return;
  const details = read(), errors = checkDetails(details, { mobileOk: normalizeMobile($('owner-mobile').value) !== null, phoneOk: normalizeMobile($('phone').value) !== null });
  if (Object.keys(errors).length) { showErrors(errors); return; }
  state.busy = true; clearErrors(); say('Saving…'); syncSave();
  for (const id of ['sect-company', 'sect-receptionist']) $(id).inert = true;
  try { take(await api('/api/company/details', { method: 'POST', body: JSON.stringify({ details, version: state.version }) })); say('Saved', 'good'); setTimeout(() => { if ($('save-status').textContent === 'Saved') { say(''); syncSave(); } }, 4000); }
  catch (error) {
    if (signedOut(error)) return;
    const found = {};
    for (const issue of error.issues || []) { const id = fieldForIssue(issue.path); if (id && !found[id]) found[id] = issue.message; }
    if (Object.keys(found).length) showErrors(found); else say(error.message, 'error');
  } finally { state.busy = false; for (const id of ['sect-company', 'sect-receptionist']) $(id).inert = false; syncSave(); }
});

// ---------- Logo and colors ----------
function showColors() {
  const valid = id => /^#[0-9a-f]{6}$/i.test($(`${id}-color`).value.trim()) ? $(`${id}-color`).value.trim().toLowerCase() : '';
  const first = valid('brand') || '#244337';
  // An empty second or third color follows the first, here as on the documents.
  for (const id of COLORS) $(`${id}-swatch`).value = valid(id) || first;
  const used = palette({ brandColor: first, secondaryColor: valid('second'), tertiaryColor: valid('third') });
  for (const [name, value] of [['--one', used.primary], ['--two', used.secondary], ['--three', used.tertiary]]) $('sample').style.setProperty(name, value);
  $('sample-name').textContent = $('company-name').value.trim() || 'Your company'; $('sample-link').textContent = $('domain').value.trim() || 'example.com';
}
function showLogo(logo) {
  $('logo-picture').hidden = !logo; $('logo-none').hidden = Boolean(logo); $('logo-remove').hidden = !logo;
  $('logo-choose').textContent = logo ? 'Choose another' : 'Choose a picture';
  if (logo) $('logo-picture').src = logo.url; else $('logo-picture').removeAttribute('src');
}
const logoSays = (text, kind = '') => { $('logo-status').textContent = text; $('logo-status').dataset.kind = kind; };
async function saveLogo(picture, source) {
  const { logo } = await api('/api/company/logo', { method: 'POST', body: JSON.stringify({ picture, source }) });
  showLogo(logo);
}
$('logo-file').addEventListener('change', async () => {
  const file = $('logo-file').files[0]; $('logo-file').value = '';
  if (!file) return;
  logoSays('Saving your logo…'); $('logo-file').disabled = true;
  try { await saveLogo(await toPng(file), 'owner'); logoSays('Your logo is saved.', 'good'); }
  catch (error) { if (!signedOut(error)) logoSays(error.message, 'error'); }
  finally { $('logo-file').disabled = false; }
});
$('logo-remove').addEventListener('click', async () => {
  if (!(await askDialog({ title: 'Remove the logo?', body: 'Documents and emails will show your company name instead.', confirmLabel: 'Remove it', tone: 'danger' }))) return;
  try { await api('/api/company/logo', { method: 'DELETE' }); showLogo(null); logoSays('The logo is removed.'); $('logo-file').focus(); }
  catch (error) { if (!signedOut(error)) logoSays(error.message, 'error'); }
});

// ---------- From the website ----------
const importSays = (kind, ...lines) => { $('import-status').dataset.kind = kind; $('import-status').replaceChildren(...lines.filter(Boolean).map(text => el('p', { text }))); };
async function importSite() {
  const website = $('import-site').value.trim() || $('domain').value.trim();
  if (state.busy) return;
  if (!website) { importSays('error', 'Type your website, like example.com.'); $('import-site').focus(); return; }
  state.busy = true; $('import-go').disabled = true; $('import').setAttribute('aria-busy', 'true'); syncSave();
  importSays('', 'Reading your website. This can take up to a minute.');
  let ready = false;
  try {
    const data = await api('/api/company/import', { method: 'POST', body: JSON.stringify({ website }) });
    // A saved main color is the owner's; the one a new page opens with is not.
    const { details, filled, kept } = mergeImport(read(), data.found, { colorChosen: state.saved && state.details.company.brandColor !== '#244337' });
    let logoProblem = '';
    if (data.logo && $('logo-picture').hidden) { try { await saveLogo(await toPng(data.logo), 'website'); filled.unshift('logo'); logoSays('This logo came from your website.', 'good'); } catch (error) { if (signedOut(error)) return; logoProblem = 'Your logo could not be copied. Choose it as a picture below.'; } }
    fill(details); clearErrors();
    $('signer-people').replaceChildren(...data.people.map(person => el('option', { value: person.name, text: person.role })));
    const choose = !details.owner.name && data.people.length;
    $('signer-hint').hidden = !choose; if (choose) $('signer-hint').textContent = `Your website names ${importWords(data.people.map(person => person.role ? `${person.name} (${person.role})` : person.name))}.`;
    // The site's address may still be missing its owner: that one is never taken from a website.
    ready = isDirty() && !Object.keys(checkDetails(details)).length;
    importSays('good', filled.length ? `Filled in ${importWords(filled)}.` : 'Everything your website says is already here.',
      data.missing.length ? `Left blank, because your website doesn't say it: ${data.missing.join(', ')}.` : '',
      kept.length ? `Kept what you had for ${importWords(kept)}.` : '', logoProblem,
      data.wordsRead ? '' : 'Your own words could not be read this time. Press Fill it in again later to try.',
      ready ? '' : isDirty() ? "Add the owner's email under Contacts, then press Save." : '');
  } catch (error) { if (!signedOut(error)) importSays('error', error.message); }
  finally { state.busy = false; $('import-go').disabled = false; $('import').removeAttribute('aria-busy'); syncSave(); }
  if (ready) $('details').requestSubmit();
}
$('import-go').addEventListener('click', importSite);
$('import-site').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); importSite(); } });

// ---------- Monthly report ----------
const report = (text, kind = '') => { $('report-status').textContent = text; $('report-status').dataset.kind = kind; };
$('report-preview').addEventListener('click', async () => {
  $('report-preview').disabled = true; report('Putting it together…');
  try { const data = await api('/api/company/report'); $('report-frame').srcdoc = data.html; $('report-frame').hidden = false; report(data.subject); }
  catch (error) { if (!signedOut(error)) report(error.message, 'error'); }
  finally { $('report-preview').disabled = false; }
});
$('report-test').addEventListener('click', async () => {
  if (!(await askDialog({ title: 'Send a test copy?', body: `${$('report-to').textContent} It is marked as a test.`, confirmLabel: 'Send it' }))) return;
  $('report-test').disabled = true; report('Sending…');
  try { const data = await api('/api/company/report', { method: 'POST', body: JSON.stringify({ action: 'test' }) }); report(`Sent to ${data.sentTo.join(', ')}.`, 'good'); }
  catch (error) { if (!signedOut(error)) report(error.message, 'error'); }
  finally { $('report-test').disabled = false; }
});

// ---------- Administrator visits ----------
async function loadVisits() {
  try {
    const { visits, viewer } = await api('/api/company/visits');
    $('visits-status').textContent = visits.length ? '' : 'No visits yet.';
    $('visits').replaceChildren(...visits.map(visit => {
      const words = visitWords(visit, when);
      return el('li', { class: `visit is-${visit.state.replace(' ', '-')}` },
        el('div', { class: 'visit-when' }, el('b', { text: words.when }), el('small', { text: words.length })),
        el('p', { class: 'visit-why', text: visit.reason || 'No reason given' }),
        el('div', { class: 'visit-end' }, visit.state === 'open' && viewer === 'owner' ? el('button', { type: 'button', class: 'btn btn-danger-quiet', text: 'End this visit', onclick: () => endVisit(visit.id) }) : el('small', { text: words.end })));
    }));
  } catch (error) { if (!signedOut(error)) { $('visits-status').textContent = error.message; $('visits-status').dataset.kind = 'error'; } }
}
async function endVisit(id) {
  if (!(await askDialog({ title: 'End this visit?', body: 'The administrator is out right away. Anything they already saved stays saved.', confirmLabel: 'End visit', tone: 'danger' }))) return;
  try { await api('/api/company/visits', { method: 'POST', body: JSON.stringify({ action: 'end', id }) }); await loadVisits(); $('visits-status').textContent = 'The visit has ended.'; }
  catch (error) { if (!signedOut(error)) { await loadVisits(); $('visits-status').textContent = error.message; } }
}
async function banner() {
  if (state.viewer !== 'administrator') { $('visit-banner').hidden = true; return; }
  const open = (await api('/api/company/visits').catch(() => ({ visits: [] }))).visits.find(visit => visit.state === 'open');
  $('visit-text').textContent = open ? `You are here as administrator until ${new Date(open.endsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}. The owner can see this visit.` : 'You are here as administrator. The owner can see this visit.';
  $('visit-banner').hidden = false;
}
$('leave').addEventListener('click', async () => {
  if (isDirty() && !(await askDialog({ title: 'Leave without saving?', body: 'Your changes on this page have not been saved.', confirmLabel: 'Leave', cancelLabel: 'Keep editing', tone: 'danger' }))) return;
  state.snapshot = '';
  try { await api('/api/owner/login', { method: 'DELETE' }); await openDoor('The visit is closed, and you can close this page. To come back, press Open in the console.'); $('door-title').textContent = 'You have left'; $('door-form').hidden = true; $('door-link').hidden = true; }
  catch (error) { $('visit-text').textContent = error.message; }
});

async function load() {
  try { take(await api('/api/company/details')); }
  catch (error) { if (error.status === 401) return openDoor(state.viewer === 'administrator' ? 'This administrator visit has ended.' : ''); return fatal(error); }
  show('page'); openTab(tabFromHash()); return banner();
}
hydrateIcons();
load();
