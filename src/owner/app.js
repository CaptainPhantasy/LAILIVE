// The owner workspace: sign-in, the records from the server, the screens and their addresses,
// Today, search and the owner's own menu. What the records mean is worked out in records.js,
// what one record shows is in views.js, and the small pieces are in ui.js.
import { mountPaymentsPanel } from '../shared/payments-panel.js';
import { nextPath } from './next.js';
import { loadedNotice, signedOutNotice } from './words.js';
import { renderBilling } from './work.js';
import { SCREENS, START, BAR_SIZE, tidy, move, setBar, setHidden, sayMenu, screenById, nameOf } from '../../lib/owner-menu.js';
import { createBook, listed, tabOf, TABS, GROUPS, rows, split, whyWait, headline, screenCounts, todays, tomorrows, moneyNow, byItself, search, others, money, plural, cap, longDate, time, dayOf } from './records.js';
import { viewOf } from './views.js';
import { icon } from './icons.js';
import { $, h, node, phone, desk, still, EASE, status, hush, link, out, fold, row, action, confirmAction, unsaved } from './ui.js';

const NEXT = nextPath(location.search);
let paHistory = [], doorConfigured, data = {}, failed = [], marks = new Map(), book = null, readAt = 0, prefs = tidy(START), query = '', menuWords = '', laterOpen = false;
const details = new Map();

/* ---------- The door and the server ---------- */
function showLogin() { $('workspace').hidden = true; $('login').hidden = false; $('start').open && $('start').close(); }
// The door is a password and an HttpOnly cookie. No provider, no redirect, and the browser
// attaches the cookie on its own, so nothing here handles a token.
async function api(path, options = {}) {
  const r = await fetch(path, { ...options, headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}) }, cache: 'no-store' });
  if (r.status === 401) { showLogin(); throw Object.assign(Error('Enter your owner password to open your workspace.'), { data: {}, signedOut: true }); }
  if (!r.ok) { let said; try { said = await r.json(); } catch { /* not JSON */ } throw Object.assign(Error(said?.error || 'The request could not be completed.'), { data: said }); }
  return r;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());
const PATHS = { contacts: '/api/owner/contacts', inquiries: '/api/owner/inquiries', jobs: '/api/owner/jobs', documents: '/api/owner/documents', invoices: '/api/owner/invoices', status: '/api/owner/status', preferences: '/api/owner/preferences', activity: '/api/owner/activity', marks: '/api/owner/marks', work: '/api/owner/quote-work' };
// What each list needs from the server; when one of them failed, that screen says so.
const NEEDS = { inquiries: ['inquiries'], activity: ['activity'], quotes: ['documents', 'work', 'inquiries'], jobs: ['jobs', 'activity'], invoices: ['invoices', 'documents', 'work'], documents: ['documents'], contacts: ['contacts'], updates: ['status', 'preferences'] };
const PART = { contacts: 'website visitors', inquiries: 'inquiries', jobs: 'jobs', documents: 'documents', invoices: 'invoices', status: 'daily updates', preferences: 'your saved choices', activity: 'calls, bookings and reviews', marks: 'what you finished or put away', work: 'accepted quotes' };
async function refresh({ quiet = false } = {}) {
  if (!quiet) status('Loading your private records…');
  const keys = Object.keys(PATHS), results = await Promise.allSettled(keys.map(key => api(PATHS[key]).then(r => r.json())));
  // Every section answering "sign in" is the door being shut, not ten failures.
  const unauthorized = results.some(result => result.reason?.signedOut);
  if (unauthorized) { status(signedOutNotice(doorConfigured)); return false; }
  const next = {}; failed = [];
  results.forEach((result, n) => { if (result.status === 'fulfilled') next[keys[n]] = result.value; else failed.push(keys[n]); });
  data = next; readAt = Date.now(); details.clear();
  marks = new Map((data.marks?.marks || []).map(mark => [`${mark.kind}:${mark.id}`, mark]));
  if (data.preferences?.menu) prefs = tidy(data.preferences.menu);
  book = createBook(data, marks, readAt);
  const first = $('workspace').hidden;
  $('login').hidden = true; $('workspace').hidden = false;
  if (!$('payments').dataset.mounted) { $('payments').dataset.mounted = '1'; mountPaymentsPanel($('payments'), { endpoint: '/api/owner/payments' }); }
  drawUpdates();
  if (first) begin(); else draw({ keep: true });
  if (failed.length) status(`Some parts could not be loaded: ${failed.map(key => PART[key]).join(', ')}. Everything else is here. Press Load the latest to try again.`, true);
  // An old link that points to nothing says so on arrival; clearing the "Loading" line must not take that away.
  else if (first && route.lost) status(LOST, true); else if (!quiet) status('');
  return true;
}
const reload = async () => { if (await refresh() && !failed.length) { const closed = (kind, id) => { const m = marks.get(`${kind}:${id}`); return Boolean(m?.mark || m?.snoozedUntil); }; const said = loadedNotice(data, failed, closed); status(said.text, said.error); } };
// Coming back to a page left open: yesterday's Today is never shown as today's.
document.addEventListener('visibilitychange', () => { if (!document.hidden && book && !$('workspace').hidden && Date.now() - readAt > 5 * 60000 && !unsaved($('workspace'))) refresh({ quiet: true }).catch(() => {}); });

// The page's own helpers, handed to the parts that draw records (views.js, work.js).
const markOf = (kind, id) => marks.get(`${kind}:${id}`);
async function choose(kind, id, body, { leave = false } = {}) {
  const at = route.key, said = await post('/api/owner/marks', { kind, id, ...body });
  await refresh({ quiet: true });
  if (leave && at && route.key === at) go(screenHash(from), { replace: true });
  // Closing or snoozing is undone from the message itself, the same as Reopen or Wake now.
  const back = { close: 'reopen', snooze: 'wake' }[body.action];
  return back ? { text: said.text, undo: async () => { try { const undone = await post('/api/owner/marks', { kind, id, action: back }); await refresh({ quiet: true }); status(undone.text); } catch (e) { status(e.message, true); } } } : said.text;
}
async function loadDetail(id) {
  try { details.set(id, (await api(`/api/owner/inquiries?id=${encodeURIComponent(id)}`).then(r => r.json())).inquiry); } catch (e) { if (e.signedOut) return; details.set(id, {}); status(`The rest of this inquiry could not be loaded. ${e.message}`, true); }
  if (shownKey.slice(2) === id && !unsaved($('detail'))) drawDetail(shownKey);
}
async function draftReply(inquiry) {
  status('Preparing a draft; no email will be sent.');
  const { draft } = await post('/api/owner/follow-up', { inquiryId: inquiry.id, instructions: '' });
  await loadDetail(inquiry.id);
  $('detail').querySelector('.letter')?.scrollIntoView({ behavior: still.matches ? 'auto' : 'smooth', block: 'nearest' });
  return `Reply draft saved for ${inquiry.name || inquiry.email}: "${draft.subject}". Nothing has been sent.`;
}
const ctx = { api, refresh: () => refresh({ quiet: true }), node, action, confirmAction, fold, row, markOf, choose, details, loadDetail, draftReply, book: () => book, now: () => book.now };

/* ---------- Addresses: a screen, or one record ---------- */
// The addresses of the old one-page workspace still open the right screen: emails already
// sent carry #s-quote-work, and the PIN page carries #s-pin.
const OLD = { 's-quote-work': 's-quotes', 's-activity': 's-activity', detail: 's-inquiries', login: 'today' };
// While a company is being set up, nothing it sends reaches a customer; the page says so.
const practiceLine = () => data.status?.practiceMailTo ? h('p', { class: 'mark-line', text: `Practice mode is on. Every email goes to ${data.status.practiceMailTo}, and none to a customer.` }) : null;
const PLACES = ['today', 'more', 'menu', 'find'], PAGES = ['assistant', 'research', 'payments', 'updates', 'pin'];
const screenHash = id => PLACES.includes(id) ? id : `s-${id}`;
let route = { screen: 'today', key: '', tab: 'open' }, from = 'today', trail = [], shownKey = '';
const scrolls = {};
function read(hash) {
  let name = hash.replace(/^#/, ''); name = OLD[name] || name;
  if (!name || name === 'content') return { screen: 'today', key: '', tab: 'open' };
  if (PLACES.includes(name)) return { screen: name, key: '', tab: 'open' };
  const [head, tab] = name.split('/');
  if (head.startsWith('s-') && screenById(head.slice(2))) return { screen: head.slice(2), key: '', tab: TABS.some(([id]) => id === tab) ? tab : 'open' };
  const item = book?.get(name);
  return item ? { screen: item.screen, key: name, tab: tabOf(item) } : { screen: 'today', key: '', tab: 'open', lost: true };
}
const LOST = 'What that link points to isn’t among your recent records, so this is Today instead.';
function go(to, { replace = false } = {}) {
  const target = `#${to}`; if ($('start').open) $('start').close();
  if (location.hash === target) return arrive();
  if (replace) { trail.pop(); history.replaceState(null, '', target); arrive(); } else location.hash = target;
}
function arrive() {
  if (!book || $('workspace').hidden) return;
  hush();
  const next = read(location.hash), before = route, name = location.hash.slice(1) || 'today';
  scrolls[before.key || before.screen] = scroller().scrollTop;
  if (trail.at(-2) === name) trail.pop(); else if (trail.at(-1) !== name) trail.push(name);
  if (trail.length > 40) trail = trail.slice(-40);
  // An item opened from Today or Search goes back there; opened any other way, to its own list.
  if (!next.key) from = next.screen; else if (!before.key && !['today', 'find'].includes(before.screen)) from = next.screen; else if (before.key && desk.matches && !['today', 'find'].includes(from)) from = next.screen;
  route = next;
  draw({ before });
  if (next.lost) status(LOST, true);
}
function begin() {
  route = read(location.hash); from = route.key ? route.screen : route.screen; trail = [location.hash.slice(1) || 'today'];
  draw(); document.body.dataset.ready = 'yes';
}

/* ---------- Drawing ---------- */
const scroller = () => phone.matches ? document.scrollingElement : $('list');
const under = () => route.key && !phone.matches ? from : route.screen;
const isPage = screen => PLACES.includes(screen) || PAGES.includes(screen);
function draw({ keep = false, before = null } = {}) {
  const spots = keep ? positions() : null, screen = under(), key = route.key, top = scroller().scrollTop, detailTop = $('detail').scrollTop;
  if (key && !book.get(key)) return go(screenHash(from), { replace: true });
  const typing = keep && document.activeElement?.id && $('list').contains(document.activeElement) ? document.activeElement.id : '';
  Object.assign(document.body.dataset, { screen, item: key ? 'yes' : 'no', shape: isPage(screen) ? 'page' : 'list' });
  if (!key && !isPage(screen) && route.tab !== 'open' && !listed(book, screen, route.tab).length) route.tab = 'open';
  // On a computer the list always has something open beside it.
  const open = key || (desk.matches && !isPage(screen) ? listed(book, screen, route.tab)[0]?.key || '' : '');
  drawNav(); drawTop();
  // Today, More, Search and the menu are drawn from what is kept (the words typed there too).
  if (!(keep && PAGES.includes(screen) && unsaved($('list')))) drawList(screen, open);
  // What is being typed stays when only the records around it were loaded again.
  if (!(keep && open === shownKey && unsaved($('detail')) && document.activeElement !== document.body && $('detail').contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName))) drawDetail(open);
  $('scrim').hidden = !(key && !phone.matches && (!desk.matches || isPage(screen)));
  const h2 = $('detail').querySelector('h2'); document.title = `${key && h2 ? h2.textContent : { more: 'More', menu: 'Change the menu', find: 'Search' }[screen] || nameOf(screen)} · Easy Street`;
  if (keep) { scroller().scrollTop = top; $('detail').scrollTop = detailTop; settle(spots); if (typing) $(typing)?.focus({ preventScroll: true }); return; }
  $('detail').scrollTop = 0; if (phone.matches && key) scrollTo(0, 0);
  if (!(key && phone.matches)) scroller().scrollTop = before?.key && !key ? scrolls[route.screen] || 0 : before && before.screen === route.screen ? top : 0;
  if (before && !still.matches && (before.screen !== route.screen || before.key !== key)) enter(key);
  if (before) (key ? h2 : screen === 'find' ? $('find') : $('list').querySelector('h1'))?.focus({ preventScroll: true });
}
// M1 screen change, 200 ms. M3 an item opens: pushed in from the right on a phone and slid over
// the list on a tablet, 280 ms; settled into its own column on a computer, 200 ms.
function enter(key) {
  const el = key ? $('detail') : $('list').firstElementChild; if (!el) return;
  const slide = key && !(desk.matches && document.body.dataset.shape === 'list');
  el.animate(slide ? [{ transform: 'translateX(48px)', opacity: .3 }, { transform: 'none', opacity: 1 }] : [{ transform: 'translateY(6px)', opacity: .4 }, { transform: 'none', opacity: 1 }], { duration: slide ? 280 : 200, easing: EASE });
}
// M2 when an item leaves, the rest close the gap, 260 ms.
const shownRows = () => [...document.querySelectorAll('#list [data-key]')];
const positions = () => new Map(shownRows().map(el => [el.dataset.key, el.getBoundingClientRect().top]));
function settle(was) { if (still.matches) return; shownRows().forEach(el => { const top = was.get(el.dataset.key); if (top == null) return; const gap = top - el.getBoundingClientRect().top; if (Math.abs(gap) > 1 && Math.abs(gap) < 900) el.animate([{ transform: `translateY(${gap}px)` }, { transform: 'none' }], { duration: 260, easing: EASE }); }); }

/* ---------- The menu and the bar along the top ---------- */
const here = () => route.key ? from : route.screen;
const tally = n => n ? h('span', { class: 'count' }, String(n), h('span', { class: 'sr', text: ' waiting on you' })) : null;
const navLink = (id, count, label) => h('a', { href: `#${screenHash(id)}`, class: 'nav-link', 'aria-current': here() === id ? 'page' : null, 'data-nav': id }, icon(id), h('span', { class: 'nav-name', text: label }), tally(count));
const footText = (el, glyph, long, short) => el.replaceChildren(icon(glyph), h('span', { class: 'nav-name', text: desk.matches ? long : short }));
function drawNav() {
  const n = screenCounts(book), now = split(book).first.length, shown = prefs.order.filter(id => !prefs.hidden.includes(id)), short = !desk.matches;
  const label = id => id === 'today' ? 'Today' : short ? screenById(id).short : nameOf(id);
  $('side-list').replaceChildren(...['today', ...shown].map(id => h('li', {}, navLink(id, id === 'today' ? now : n[id], label(id)))));
  $('company').textContent = data.status?.company?.name || '';
  // A client's copy links to its own website; with none saved there is nowhere to go back to.
  if (data.status && 'website' in data.status) { $('site-link').href = data.status.website || '/'; $('site-link').hidden = !data.status.website; }
  footText($('company-link'), 'company', 'Company details', 'Company'); footText($('menu-link'), 'menu', 'Change the menu', 'Order'); $('menu-link').toggleAttribute('aria-current', route.screen === 'menu');
  footText($('console-link'), 'open', 'Platform console', 'Console'); footText($('site-link'), 'back', 'Back to the site', 'Site'); footText($('sign-out'), 'signout', 'Sign out', 'Sign out');
  const rest = prefs.order.filter(id => !prefs.bar.includes(id)).reduce((sum, id) => sum + (n[id] || 0), 0);
  $('bar').replaceChildren(...prefs.bar.map(id => navLink(id, id === 'today' ? now : n[id], id === 'today' ? 'Today' : screenById(id).short)), h('a', { href: '#more', class: 'nav-link', 'aria-current': !prefs.bar.includes(here()) && here() !== 'find' ? 'page' : null, 'data-nav': 'more' }, icon('more'), h('span', { class: 'nav-name', text: 'More' }), tally(rest)));
}
const backTo = () => trail.length > 1 && !['today', ''].includes(trail.at(-2)) ? trail.at(-2) : trail.length > 1 ? 'today' : screenHash(from);
const placeName = name => { const r = read(`#${name}`); return r.key ? 'Back' : { find: 'Search', more: 'More', menu: 'Menu', today: 'Today' }[r.screen] || screenById(r.screen).short; };
function drawTop() {
  const back = backTo();
  $('top').replaceChildren(route.key && phone.matches ? h('a', { class: 'back', href: `#${back}`, 'aria-label': `Back to ${placeName(back)}` }, icon('back'), placeName(back)) : h('a', { class: 'top-brand', href: '#today', text: 'Easy Street' }),
    h('a', { class: 'top-find', href: '#find', 'aria-label': 'Search' }, icon('search'), h('span', { class: 'top-word', text: 'Search a name, phone number, quote or job' }), h('kbd', { text: '/' })),
    h('button', { type: 'button', class: 'top-btn', id: 'refresh', 'aria-label': 'Load the latest', title: 'Load the latest', onclick: () => reload().catch(e => status(e.message, true)) }, icon('refresh')),
    h('button', { type: 'button', class: 'top-btn wide', id: 'ask-open', 'aria-expanded': String(!$('ask').hidden), 'aria-label': 'Ask the assistant', onclick: () => openAsk($('ask').hidden) }, icon('assistant'), h('span', { class: 'top-word', text: 'Ask' })),
    h('button', { type: 'button', class: 'top-btn wide start', id: 'start-open', 'aria-label': 'Start something', onclick: openStart }, icon('plus'), h('span', { class: 'top-word', text: 'Start something' })));
}
// Every start is a page or a form the owner already has; nothing here reaches a customer.
const START_LIST = [['Quote', '/api/owner/new-document?kind=quote', 'quotes'], ['Invoice', '/api/owner/new-document?kind=invoice', 'invoices'], ['Letter', '/api/owner/new-document?kind=letter', 'documents'], ['Field report', '/api/owner/new-document?kind=field_report', 'documents'], ['Dispatch board', '/owner/dispatch/', 'jobs']];
function openStart() {
  $('start').replaceChildren(h('header', { class: 'ask-head' }, h('h2', { text: 'Start something' }), h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => $('start').close() }, icon('close'))),
    h('ul', { class: 'more' }, START_LIST.map(([name, href, glyph]) => h('li', {}, h('a', { class: 'more-link', href }, icon(glyph, 22), h('span', { text: name === 'Dispatch board' ? 'Move or assign a job' : `Write a ${name.toLowerCase()}`.replace('a invoice', 'an invoice') }), icon('next', 18))))), h('p', { class: 'muted', text: 'What you write is saved as a draft. It goes to a customer only when you approve it.' }));
  $('start').showModal();
}
// The one conversation with the assistant stands on its own screen, or beside any other.
function openAsk(on = true) {
  if (on && route.screen === 'assistant' && !route.key) { $('pa-question').focus(); return; }
  $('ask').hidden = !on; $('ask-open')?.setAttribute('aria-expanded', String(on)); document.body.dataset.ask = on ? 'yes' : 'no';
  if (!on) return $('s-assistant').append($('pa'));
  $('ask').replaceChildren(h('header', { class: 'ask-head' }, h('h2', { text: 'Ask the assistant' }), h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close the assistant', onclick: () => { openAsk(false); $('ask-open').focus(); } }, icon('close'))), $('pa'));
  if (!still.matches) $('ask').animate([{ opacity: .3, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: EASE });
  $('pa-question').focus({ preventScroll: true });
}

/* ---------- Lists ---------- */
const head = (title, note, ...tools) => h('header', { class: 'head' }, h('div', { class: 'head-words' }, h('h1', { tabindex: '-1', text: title }), note && h('p', { class: 'head-note', text: note })), tools.some(Boolean) ? h('div', { class: 'head-tools' }, tools) : null);
const NOTES = {
  inquiries: 'People who wrote to you and want to hear back.', activity: 'Calls and messages that were taken for you, reviews, and follow-up emails.', quotes: 'Every quote in one place, from draft to yes.', jobs: 'Every job and booked appointment, in time order.',
  invoices: 'What to send, who owes you, and who has paid.', documents: 'Letters, reports and signed copies.', contacts: 'Details people typed on your site. Shared names or IP addresses do not merge people.',
};
const NEW = { quotes: ['New quote', '?kind=quote'], invoices: ['New invoice', '?kind=invoice'], documents: ['New document', '?kind=letter'] };
const EMPTY = {
  inquiries: ['No open inquiries.', 'When someone writes to you on your site, they show up here and on Today.'], activity: ['Nothing open here.', 'Calls taken for you and new reviews show up here by themselves.'], quotes: ['No open quotes.', 'Press New quote to write one.'],
  jobs: ['Nothing on the schedule.', 'When a customer says yes to a quote, its job appears here.'], invoices: ['No open invoices.', 'When a job is done, its invoice is ready here.'], documents: ['No documents yet.', 'Letters, reports and signed copies are kept here.'], contacts: ['No identifying visitor details have been saved yet.', 'They show up here when someone types a name, email or phone number on your site.'],
};
const rowEnd = (meta, aside, bad) => h('span', { class: 'row-end' }, h('span', { class: 'row-meta', text: meta }), aside ? h('span', { class: bad ? 'row-aside bad' : 'row-aside', text: aside }) : null);
function rowFor(item, needs, open) {
  const m = item.mark, away = item.state !== 'open' && m ? (m.snoozedUntil && !m.mark ? `back ${longDate(m.snoozedUntil)}` : m.said || '') : '';
  return h('li', { 'data-key': item.key }, h('a', { class: 'row', href: `#${item.key}`, 'aria-current': open === item.key ? 'true' : null },
    h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, needs.has(item.key) ? h('span', { class: 'dot', title: 'Needs you' }, h('span', { class: 'sr', text: 'Needs you. ' })) : null, item.title), h('span', { class: 'row-sub', text: item.sub }), m?.pinned || m?.note ? h('span', { class: 'row-note' }, m.pinned ? h('span', { class: 'tag' }, icon('flag', 14), 'Pinned') : null, m.note ? `Your note: ${m.note}` : null) : null),
    rowEnd(item.meta, away || item.aside, item.bad && !away)));
}
function drawList(screen, open) {
  const box = $('list');
  // A form or report screen is one lasting element, moved in and out, so nothing typed on it is lost.
  const lasting = [...box.children].find(el => PAGES.some(id => el.id === `s-${id}`));
  if (PAGES.includes(screen)) { const page = $(`s-${screen}`); if (lasting === page) return; if (lasting) $('pages').append(lasting); if (screen === 'assistant' && !$('ask').hidden) openAsk(false); if (screen === 'assistant') page.append($('pa')); return box.replaceChildren(page); }
  if (lasting) $('pages').append(lasting);
  if (PLACES.includes(screen)) return box.replaceChildren({ today: todayPage, more: morePage, menu: menuPage, find: findPage }[screen]());
  const missing = (NEEDS[screen] || []).filter(key => failed.includes(key)), start = NEW[screen], page = h('div', { class: 'screen' }, head(nameOf(screen), NOTES[screen], start ? h('a', { class: 'btn small', href: `/api/owner/new-document${start[1]}`, text: start[0] }) : screen === 'jobs' ? h('a', { class: 'btn small', href: '/owner/dispatch/', text: 'Dispatch board' }) : null));
  if (missing.length) page.append(h('div', { class: 'empty bad' }, h('p', { class: 'empty-title', text: 'Part of this screen is missing.' }), h('p', { text: `This could not be loaded just now: ${missing.map(key => PART[key]).join(', ')}. Your records are safe.` }), action('Try again', () => reload())));
  const count = tab => listed(book, screen, tab).length, tabs = TABS.filter(([id]) => id === 'open' || count(id));
  if (tabs.length > 1) page.append(h('div', { class: 'tabs', role: 'group', 'aria-label': 'Which ones to show' }, tabs.map(([id, name]) => h('button', { type: 'button', class: 'tab', 'aria-pressed': String(route.tab === id), text: `${name} ${count(id)}`, onclick: () => go(id === 'open' ? screenHash(screen) : `${screenHash(screen)}/${id}`) }))));
  if (screen === 'invoices' && route.tab === 'open') { const m = moneyNow(book); if (m) page.append(h('div', { class: 'tiles' }, [['Owed to you', m.owed], ['Late', m.late, true], ...(m.came === null ? [] : [['Came in this week', m.came]])].map(([label, cents, bad]) => h('div', { class: 'tile' }, h('span', { class: 'muted', text: label }), h('b', { class: bad && cents ? 'bad' : '', text: money(cents) }))))); }
  if (screen === 'contacts') page.append(h('p', { class: 'muted', text: 'Collecting a detail does not give you permission to contact someone.' }));
  const list = listed(book, screen, route.tab), needs = new Set(rows(book).flatMap(r => [r.key, ...r.also.map(a => a.key)]));
  if (!list.length && !missing.length) page.append(h('div', { class: 'empty' }, h('p', { class: 'empty-title', text: EMPTY[screen][0] }), h('p', { text: EMPTY[screen][1] })));
  let group = null, ul = null;
  for (const item of list) {
    if (!ul || (route.tab === 'open' && group !== item.group)) { group = item.group; if (group && route.tab === 'open') page.append(h('h2', { class: 'group', text: group })); ul = h('ul', { class: 'rows' }); page.append(ul); }
    ul.append(rowFor(item, needs, open));
  }
  if (screen === 'documents') page.append(h('h2', { class: 'group', text: 'Kept on their own screens' }), h('ul', { class: 'more' }, ['quotes', 'invoices'].map(id => moreLine(id))));
  if (screen === 'invoices' && data.work) { const billing = h('div', { class: 'billing' }); renderBilling(ctx, billing, data.work); page.append(h('h2', { class: 'group', text: 'How billing works' }), billing); }
  if (screen === 'contacts') page.append(h('div', { class: 'item-actions' }, action('Save the contact sheet (.csv)', saveSheet)));
  box.replaceChildren(page);
}

/* ---------- Today ---------- */
const STEP = { reply: 'Reply', call: 'Call back', settle: 'Say how', day: 'Pick a day', remind: 'Remind', review: 'Read it', open: 'Look it over' };
const needRow = r => h('li', { 'data-key': r.key, class: 'need-row' }, h('a', { class: 'row', href: `#${r.key}` }, h('span', { class: 'row-main' }, h('span', { class: 'row-title', text: r.title }), h('span', { class: r.bad ? 'row-why bad' : 'row-why', text: r.why }), r.about ? h('span', { class: 'row-sub', text: r.about }) : null, r.also.slice(0, 3).map(a => h('span', { class: 'row-sub', text: `Also: ${a.why[0].toLowerCase()}${a.why.slice(1)}` })))), h('a', { class: 'btn small', href: `#${r.key}`, text: STEP[r.act], 'aria-label': `${STEP[r.act]}, ${r.title}` }));
function visitRow(item, next) {
  const x = item.raw, number = String(item.phone).replace(/[^\d+]/g, '');
  return h('li', { class: next ? 'stop next' : 'stop', 'data-key': item.key }, h('a', { class: 'stop-line', href: `#${item.key}` }, h('span', { class: 'stop-time', text: time(item.at) }), h('span', { class: 'stop-what' }, h('b', { text: item.title }), x.address ? h('span', { class: 'stop-where', text: x.address }) : null, h('span', { class: 'muted', text: [item.kind === 'booking' ? x.need || 'Booked by the customer' : x.service, item.aside && item.aside !== 'booked' && item.aside !== time(item.at) ? item.aside.toLowerCase() : ''].filter(Boolean).join(' · ') }))),
    next && (number || x.address) ? h('div', { class: 'item-actions' }, number ? out('Call', `tel:${number}`, 'small', 'activity') : null, x.address ? out('Directions', `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(x.address)}`, 'small', 'map') : null) : null);
}
function todayPage() {
  const { first, later } = split(book), visits = todays(book), ahead = tomorrows(book), night = book.evening, m = moneyNow(book), alone = byItself(book), section = (title, ...kids) => h('section', { class: 'chunk' }, h('h2', { class: 'group', text: title }), kids);
  const next = visits.find(item => item.at > book.now - 30 * 60000) || visits.at(-1);
  // A brand-new workspace has nothing to list, so it says where to begin.
  if (!book.items.length && !failed.length) return h('div', { class: 'screen today narrow' }, head('Your workspace is ready.', longDate(book.now)), practiceLine(), h('p', { text: 'Inquiries, calls, jobs and invoices show up here by themselves as work comes in, and this page tells you what needs you first. Good places to begin:' }),
    h('ul', { class: 'more' }, [...(data.status && !data.status.company.name ? [['company', 'Fill in your company, so quotes and emails carry its name', '/company/']] : []), ['quotes', 'Write your first quote', '/api/owner/new-document?kind=quote'], ['payments', 'Let customers pay invoices online', '#s-payments'], ['updates', 'Choose the emails you get', '#s-updates'], ['pin', 'Set the PIN you use on the phone', '#s-pin'], ['menu', 'Put the menu in your own order', '#menu']].map(([glyph, text, href]) => h('li', {}, h('a', { class: 'more-link', href }, icon(glyph, 22), h('span', { text }), icon('next', 18))))));
  const page = h('div', { class: 'screen today' }, head(headline(book), longDate(book.now)), practiceLine());
  const main = [
    visits.length ? section(night ? 'Today’s visits' : 'Your visits', h('ul', { class: 'stops' }, visits.map(item => visitRow(item, item === next)))) : null,
    section('First', first.length ? h('ul', { class: 'rows need' }, first.map(needRow)) : h('p', { class: 'muted', text: later.length ? 'Nothing is pressing right now.' : 'Nothing is waiting on you.' })),
    later.length ? h('details', { class: 'fold later', id: 'later', open: laterOpen, ontoggle: e => { laterOpen = e.target.open; } }, h('summary', {}, h('span', {}, h('b', { text: `${later.length} more can wait` }), h('span', { class: 'muted names', text: later.map(r => r.title).join(', ') })), icon('down', 18)), h('ul', { class: 'rows need' }, later.map(r => needRow({ ...r, about: whyWait(r) })))) : null,
  ];
  const side = [
    ahead.length || night ? section('Tomorrow', ahead.length ? h('ul', { class: 'stops' }, ahead.map(item => visitRow(item, false))) : h('p', { class: 'muted', text: 'Nothing is booked tomorrow.' })) : null,
    m ? section('Money', h('ul', { class: 'cash' }, [['Owed to you', m.owed, '#s-invoices'], ['Late', m.late, '#s-invoices', 'bad'], ...(m.came === null ? [] : [['Came in this week', m.came, '#s-invoices/paid']])].map(([label, cents, href, look]) => h('li', {}, h('a', { href }, label, h('b', { class: cents ? look || '' : '', text: money(cents) })))))) : null,
    alone.length ? section('Goes out by itself', h('ul', { class: 'alone' }, alone.map(x => h('li', {}, x.key ? h('a', { class: 'text-link', href: `#${x.key}`, text: x.text }) : x.text)))) : null,
  ];
  if (failed.length) main.unshift(h('div', { class: 'empty bad' }, h('p', { class: 'empty-title', text: 'Today may be missing something.' }), h('p', { text: `This could not be loaded just now: ${failed.map(key => PART[key]).join(', ')}.` }), action('Try again', () => reload())));
  page.append(h('div', { class: 'today-grid' }, h('div', { class: 'today-main' }, main), h('aside', { class: 'today-side' }, side)));
  return page;
}

/* ---------- One record ---------- */
function drawDetail(key) {
  const box = $('detail'); shownKey = key;
  if (!key) return box.replaceChildren(h('p', { class: 'pick', text: listed(book, under(), route.tab).length ? 'Pick one from the list to open it here.' : '' }));
  const item = book.get(key), view = viewOf(ctx, item, others(book, item)), previous = trail.at(-2), nested = key === route.key && previous && read(`#${previous}`).key;
  box.replaceChildren(h('div', { class: 'detail-top' }, nested ? h('a', { class: 'back', href: `#${previous}` }, icon('back'), 'Back') : h('span'), h('a', { class: 'icon-btn detail-close', href: `#${screenHash(from)}`, 'aria-label': 'Close' }, icon('close'))),
    h('div', { class: 'detail-head' }, h('h2', { tabindex: '-1', text: view.title }), view.state ? h('p', { class: view.bad ? 'state bad' : 'state', text: view.state }) : null),
    h('div', { class: 'detail-body two' }, h('div', { class: 'detail-main' }, view.main), h('div', { class: 'detail-side' }, view.side)));
}

/* ---------- Search, More, and the menu itself ---------- */
function findPage() {
  const box = h('input', { id: 'find', type: 'search', autocomplete: 'off', placeholder: 'Name, phone number, quote, job, note…' }), results = h('div', { id: 'results' }); box.value = query;
  const show = () => {
    const q = query.trim(), { found, screens } = search(book, q), top = found.slice(0, 40);
    results.replaceChildren(h('p', { class: 'muted', role: 'status', text: !q ? 'Type a phone number any way you like, with or without dashes. Finished and Trash items are searched too.' : found.length ? `${plural(found.length, 'match', 'matches')}${found.length > top.length ? `, the closest ${top.length} shown. Add a word to narrow it.` : ''}` : screens.length ? '' : `Nothing matches “${q}” in your recent records. Try a last name, a phone number, or an invoice number.` }),
      top.length ? h('ul', { class: 'rows' }, top.map(({ item, where }) => h('li', {}, h('a', { class: 'row', href: `#${item.key}` }, h('span', { class: 'row-main' }, h('span', { class: 'row-title', text: item.title }), h('span', { class: 'row-sub', text: item.sub })), rowEnd({ booking: 'Appointment', call: 'Call', review: 'Review', followup: 'Follow-up email' }[item.kind] || { inquiries: 'Inquiry', quotes: 'Quote', jobs: 'Job', invoices: 'Invoice', documents: 'Document', contacts: 'Visitor' }[item.screen], [where, item.meta].filter(Boolean).join(' · '), item.bad))))) : '',
      screens.length ? h('ul', { class: 'more' }, screens.map(s => moreLine(s.id))) : '');
  };
  box.oninput = () => { query = box.value; show(); }; show();
  return h('div', { class: 'screen narrow' }, h('h1', { class: 'sr', tabindex: '-1', text: 'Search' }), h('label', { class: 'find-box' }, h('span', { class: 'sr', text: 'Search everything' }), icon('search'), box), results);
}
const moreLine = (id, n = {}) => h('li', {}, h('a', { class: 'more-link', href: `#${screenHash(id)}` }, icon(id, 22), h('span', { text: nameOf(id) }), n[id] ? h('span', { class: 'count', text: String(n[id]) }) : null, icon('next', 18)));
function morePage() {
  const n = screenCounts(book), shown = prefs.order.filter(id => !prefs.hidden.includes(id) && !prefs.bar.includes(id)), away = prefs.hidden.filter(id => !prefs.bar.includes(id)), end = (glyph, text, props) => h('li', {}, h(props.href ? 'a' : 'button', { class: 'more-link', ...props }, icon(glyph, 22), h('span', { text })));
  return h('div', { class: 'screen narrow' }, head('More'), h('ul', { class: 'more' }, prefs.bar.includes('today') ? null : h('li', {}, h('a', { class: 'more-link', href: '#today' }, icon('today', 22), h('span', { text: 'Today' }), icon('next', 18))), shown.map(id => moreLine(id, n))), away.length ? [h('h2', { class: 'group', text: 'Hidden from the menu' }), h('ul', { class: 'more' }, away.map(id => moreLine(id, n)))] : null,
    h('ul', { class: 'more end' }, end('company', 'Company details', { href: '/company/' }), end('menu', 'Change the menu', { href: '#menu' }), $('console-link').hidden ? null : end('open', 'Platform console', { href: '/admin/' }), $('site-link').hidden ? null : end('back', 'Back to the site', { href: $('site-link').getAttribute('href') }), end('signout', 'Sign out', { type: 'button', onclick: signOut })));
}
// The menu is shown changed at once and kept on the server, so it is the same on every device.
let saving = Promise.resolve();
function savePrefs(next, text) {
  const undo = prefs, put = value => { prefs = tidy(value); draw({ keep: true }); const sent = prefs; saving = saving.then(() => post('/api/owner/preferences', { menu: sent })).catch(e => status(`The menu changed on this page, but it could not be saved, so it will be back to the old order next time. ${e.message}`, true)); };
  put(next); status(text, false, () => { put(undo); status('The menu is back the way it was.'); });
}
function menuPage() {
  const words = h('input', { id: 'menu-words', type: 'text', maxlength: '300', autocomplete: 'off', placeholder: 'Put quotes on the bottom bar instead of jobs', oninput: e => { menuWords = e.target.value; } }); words.value = menuWords;
  const tell = () => { const text = words.value.trim(); if (!text) return status('Type what you want, like: put invoices first.', true); const r = sayMenu(text, prefs); if (!r.said.length) return status(`I couldn’t tell what to change from “${text}”. Name a screen and where it goes, like: put invoices at the top.`, true); menuWords = ''; savePrefs(r.prefs, r.said.join(' ') + (r.missed.length ? ` I didn’t understand “${r.missed.join('”, “')}”, so I left that part alone.` : '')); };
  const form = h('form', { class: 'inline say', onsubmit: e => { e.preventDefault(); tell(); } }, h('label', { class: 'field' }, h('span', { text: 'Say how you want it, in your own words' }), words), h('button', { type: 'submit', class: 'btn main', text: 'Change it' }));
  const full = prefs.bar.length >= BAR_SIZE, bar = h('p', { class: 'bar-says' }, h('b', { text: 'On your phone’s bottom bar: ' }), `${prefs.bar.map(id => id === 'today' ? 'Today' : screenById(id).short).join(', ')}, and More.${full ? '' : ` There is room for ${BAR_SIZE - prefs.bar.length} more.`}`);
  const shift = (id, by) => { savePrefs(move(prefs, id, prefs.order.indexOf(id) + by), `Moved ${nameOf(id)} ${by < 0 ? 'up' : 'down'}.`); requestAnimationFrame(() => (document.querySelector(`[data-key="menu-${id}"] [data-by="${by}"]:not(:disabled)`) || document.querySelector(`[data-key="menu-${id}"] [data-by="${-by}"]`))?.focus({ preventScroll: true })); };
  const line = (id, n) => {
    const on = prefs.bar.includes(id), hide = prefs.hidden.includes(id), name = nameOf(id), isToday = id === 'today';
    return h('li', { 'data-key': `menu-${id}`, class: hide ? 'menu-row off' : 'menu-row' }, icon(id, 22), h('span', { class: 'menu-name', text: name }),
      h('span', { class: 'menu-move' }, isToday ? h('span', { class: 'muted', text: 'Always first' }) : [[-1, 'up', n === 0], [1, 'down', n === prefs.order.length - 1]].map(([by, way, end]) => h('button', { type: 'button', class: 'icon-btn', 'data-by': String(by), 'aria-label': `Move ${name} ${way}`, disabled: end, onclick: () => shift(id, by) }, icon(way)))),
      h('span', { class: 'menu-opts' }, h('label', { class: 'tick' }, h('input', { type: 'checkbox', id: `bar-${id}`, checked: on, defaultChecked: on, disabled: (!on && full) || (on && prefs.bar.length === 1), onchange: () => savePrefs(setBar(prefs, id, !on), on ? `Took ${name} off the bottom bar. You’ll find it under More.` : `Put ${name} on the bottom bar.`) }), 'Bottom bar'), isToday ? null : h('label', { class: 'tick' }, h('input', { type: 'checkbox', id: `hide-${id}`, checked: hide, defaultChecked: hide, onchange: () => savePrefs(setHidden(prefs, id, !hide), hide ? `${name}: back in the menu.` : `Hid ${name} from the menu. Search still finds it, and Today still tells you if something there needs you.`) }), 'Hide')));
  };
  return h('div', { class: 'screen narrow' }, head('Change the menu', 'Put your screens in the order you use them. It is saved for you as you go, on every device you sign in on.'), form, bar, full ? h('p', { class: 'muted', text: `The bar holds ${BAR_SIZE} and More. To add one, take one off first.` }) : null, h('ul', { class: 'menu-list' }, line('today', -1), prefs.order.map(line)), h('div', { class: 'item-actions' }, h('button', { type: 'button', class: 'btn', text: 'Put it back the way it came', onclick: () => savePrefs(START, 'The menu is back the way it came.') })));
}

/* ---------- The assistant ---------- */
function paMessage(role, text) { const el = h('div', { class: `pa-${role}`, text }); $('pa-answer').append(el); el.scrollIntoView({ behavior: still.matches ? 'auto' : 'smooth', block: 'nearest' }); }
function savePaHistory() { try { sessionStorage.setItem('ownerPaHistory', JSON.stringify(paHistory)); } catch { /* kept for this page only */ } }
$('pa-form').onsubmit = async event => {
  event.preventDefault(); const question = $('pa-question').value.trim(); if (!question) return;
  $('pa-ask').disabled = true; paMessage('user', question); status('Your assistant is reviewing the saved records…');
  try {
    const said = await post('/api/owner/assistant', { question, history: paHistory });
    const text = [said.answer.summary, ...said.answer.nextSteps.map(s => '• ' + s), `Based on ${said.coverage.contacts} recent contacts and ${said.coverage.inquiries} recent inquiries.`].join('\n\n');
    paMessage('assistant', text);
    const historyText = text.length>1200?text.slice(0,1200)+'…':text;
    paHistory.push({ role: 'user', content: question }, { role: 'assistant', content: historyText });
    paHistory=paHistory.slice(-8); savePaHistory(); $('pa-question').value = ''; status('');
  } catch (e) { status(e.message, true); } finally { $('pa-ask').disabled = false; }
};
$('pa-clear').onclick = () => { paHistory = []; try { sessionStorage.removeItem('ownerPaHistory'); } catch { /* nothing kept */ } $('pa-answer').replaceChildren(); status('New conversation started.'); };

/* ---------- Updates, phone line, research, PIN, contact sheet ---------- */
function drawUpdates() {
  $('updates').replaceChildren(...(data.status ? [node('p', 'Daily update: noon and 6:00 PM, Indiana time, by email only.'), node('p', data.status.assistant.conversationsConnected ? 'Assistant conversations: connected.' : 'Assistant conversations: not connected yet. This is connected for you during setup.')] : [node('p', 'Daily updates could not be loaded. Press Load the latest to try again.')]));
  const said = $('notify-status'), choices = data.preferences?.choices;
  said.textContent = choices ? '' : 'Your email choices could not be loaded. Press Load the latest to try again.'; said.classList.toggle('error', !choices);
  if (choices) for (const [id, on] of [['notify-digest', choices.digest !== false], ['notify-chase', choices.chase !== false]]) { $(id).checked = on; $(id).defaultChecked = on; }
}
const saying = (id, text, error = false) => { $(id).textContent = text; $(id).classList.toggle('error', error); };
$('notify-form').onsubmit = async event => { event.preventDefault(); $('notify-save').disabled = true; saying('notify-status', 'Saving…'); try { const saved = await post('/api/owner/preferences', { digest: $('notify-digest').checked, chase: $('notify-chase').checked }); data.preferences = { ...data.preferences, ...saved }; drawUpdates(); saying('notify-status', 'Your choices are saved.'); } catch (e) { saying('notify-status', e.message, true); } finally { $('notify-save').disabled = false; } };
$('digest-now').onclick = async () => { $('digest-now').disabled = true; saying('notify-status', 'Sending the update…'); try { const said = await api('/api/owner/digest-now', { method: 'POST' }).then(r => r.json()); saying('notify-status', said.sent ? 'Update sent to your owner email.' : said.skipped || 'The update was not sent.'); } catch (e) { saying('notify-status', e.message, true); } finally { $('digest-now').disabled = false; } };
// The live phone line, read through the server's own SignalWire token. Read only.
(() => {
  const report = h('pre', { hidden: true });
  const show = async mailIt => { const said = await api('/api/owner/phone-line', mailIt ? { method: 'POST', body: '{}' } : {}).then(r => r.json()); report.textContent = said.text; report.hidden = false; const r = said.report, broken = !r.configured || [r.line, r.resources, r.calls].some(part => part && part.error); if (broken) return { text: `Part of the phone line could not be read; the reason is in the report below.${mailIt ? ' ' + said.said : ''}`, error: true }; return mailIt ? said.said : 'Phone line read. Nothing was changed.'; };
  $('phone-line').append(h('h2', { class: 'group', text: 'Your phone line' }), h('p', { class: 'muted', text: 'See what answers your business number, how it is set up, and the latest calls. This only reads; nothing about your phone line changes.' }), h('div', { class: 'item-actions' }, action('Show the phone line', () => show(false)), action('Email it to me', () => show(true))), report);
})();
async function saveSheet() { const r = await api('/api/owner/contacts?format=csv'), url = URL.createObjectURL(await r.blob()); h('a', { href: url, download: 'website-visitors.csv' }).click(); setTimeout(() => URL.revokeObjectURL(url), 1000); return 'Contact sheet prepared: up to 10,000 recent visitor records and 10,000 submitted inquiries, with their separate sources and permissions.'; }
function showResearch(said) {
  const box = $('competitor-results'); box.replaceChildren();
  if (said.insight) { box.append(node('p', said.insight.summary)); for (const [title, items] of [['Published observations', said.insight.observations], ['Opportunities to consider', said.insight.opportunities]]) box.append(node('h2', title), ...items.map(item => node('p', `${item.text} (Sources: ${item.sourceIds.join(', ')})`))); box.append(node('p', 'Unknowns: ' + said.insight.unknowns.join(' '))); }
  for (const source of said.sources) box.append(h('p', {}, h('a', { class: 'text-link', href: source.url, target: '_blank', rel: 'noopener noreferrer', text: `${source.id}: ${source.title}, read ${new Date(source.asOf).toLocaleString()}` })));
  for (const failure of said.failures || []) box.append(node('p', `${failure.url}: ${failure.error || failure.reason || 'Could not retrieve this page.'}`));
}
$('competitor-form').onsubmit = async event => { event.preventDefault(); $('competitor-run').disabled = true; $('competitor-results').replaceChildren(); status('Reading the published sources…'); try { showResearch(await post('/api/owner/competitors', { urls: $('competitor-urls').value.split(/\n/).map(s => s.trim()).filter(Boolean) })); status('Source review complete.'); } catch (e) { if (e.data?.sources) showResearch(e.data); status(e.message, true); } finally { $('competitor-run').disabled = false; } };
$('pin-form').onsubmit = async event => { event.preventDefault(); $('pin-save').disabled = true; try { await post('/api/owner/pin', { pin: $('owner-pin').value, confirm: $('owner-pin-confirm').value }); $('pin-form').reset(); saying('pin-status', 'Owner PIN saved. Phone activation is a separate step.'); } catch (e) { saying('pin-status', e.message, true); } finally { $('pin-save').disabled = false; } };

/* ---------- Start ---------- */
document.addEventListener('keydown', e => {
  if (!book || $('workspace').hidden) return;
  if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName) && !e.metaKey && !e.ctrlKey) { e.preventDefault(); go('find'); }
  if (e.key === 'Escape' && !$('start').open) { if (!$('ask').hidden) openAsk(false); else if (route.key) go(screenHash(from)); }
});
$('skip').onclick = event => { event.preventDefault(); ($('list').querySelector('h1') || $('owner-password')).focus(); };
$('scrim').onclick = () => go(screenHash(from));
$('start').addEventListener('click', e => { if (e.target === $('start')) $('start').close(); });
for (const size of [phone, desk]) size.addEventListener('change', () => { if (book && !$('workspace').hidden) draw({ keep: true }); });
addEventListener('hashchange', arrive);

async function showConsoleLink() { try { const a = await fetch('/api/admin/login', { credentials: 'same-origin', cache: 'no-store' }).then(x => x.json()); $('console-link').hidden = !a.admin; if (book && route.screen === 'more') draw({ keep: true }); } catch { /* no console on this deployment */ } }
$('login-form').onsubmit = async event => {
  event.preventDefault();
  const password = $('owner-password').value, confirm = $('owner-password-confirm')?.value || '', pin = $('owner-pin-setup').value;
  $('sign-in').disabled = true; status('Checking your password…');
  try {
    const r = await fetch('/api/owner/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({password,confirm,pin}), credentials: 'same-origin', cache: 'no-store' });
    const said = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(said.error || 'The password did not match.');
    $('owner-password').value = ''; $('owner-password-confirm').value = ''; $('owner-pin-setup').value = '';
    // Came from the platform console's door: go straight back there.
    if (NEXT) { status('Signed in. Opening the platform console…'); location.replace(NEXT); return; }
    await refresh();
    // The console link is checked again here: the check on page load ran before sign-in.
    await showConsoleLink();
  } catch (e) { status(e.message, true); } finally { $('sign-in').disabled = false; }
};
async function signOut() {
  try { await fetch('/api/owner/login', { method: 'DELETE', credentials: 'same-origin', cache: 'no-store' }); } catch { /* the cookie may already be gone */ }
  if (!$('ask').hidden) openAsk(false);
  // Nothing private stays in the page behind the door.
  const lasting = $('list').firstElementChild; if (lasting && PAGES.some(id => lasting.id === `s-${id}`)) $('pages').append(lasting);
  for (const id of ['list', 'detail', 'pa-answer', 'competitor-results']) $(id).replaceChildren();
  data = {}; book = null; marks = new Map(); details.clear(); paHistory = []; query = ''; laterOpen = false; try { sessionStorage.removeItem('ownerPaHistory'); } catch { /* nothing kept */ }
  $('console-link').hidden = true; showLogin(); status('Signed out.');
}
$('sign-out').onclick = signOut;
try { paHistory = JSON.parse(sessionStorage.getItem('ownerPaHistory') || '[]'); } catch { paHistory = []; }
paHistory.forEach(message => paMessage(message.role, message.content));
status('Checking sign-in…');
try {
  const r = await fetch('/api/owner/login', { credentials: 'same-origin', cache: 'no-store' });
  if (!r.ok) throw Error('Owner sign-in is not connected on this deployment.');
  const { configured } = await r.json(); doorConfigured = Boolean(configured);
  $('sign-in').disabled = false;
  $('owner-pin-row').hidden = doorConfigured; $('owner-password-confirm-row').hidden = doorConfigured;
  $('login-note').textContent = doorConfigured ? 'Enter your owner password to open your private records.' : 'Choose a password. Your owner PIN authorizes this once, then the password is all you need.';
  let leaving = false;
  if (NEXT) { try { const a = await fetch('/api/admin/login', { credentials: 'same-origin', cache: 'no-store' }).then(x => x.json()); if (a.admin) { leaving = true; status('Opening the platform console…'); location.replace(NEXT); } } catch { /* sign in here first */ } }
  if (!leaving) {
    await refresh();
    // The platform owner gets a way back to the console from the workspace.
    await showConsoleLink();
  }
} catch (e) { status(e.message, true); }
