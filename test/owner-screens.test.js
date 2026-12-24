import test from 'node:test';
import assert from 'node:assert/strict';
import { SCREENS, START, BAR_SIZE, tidy, move, setBar, setHidden, sayMenu } from '../lib/owner-menu.js';
import { createBook, listed, tabOf, rows, split, headline, screenCounts, todays, tomorrows, moneyNow, byItself, search, others, dayWord, daysBetween } from '../src/owner/records.js';

// Thursday, December 24 2026, 10:00 AM in Indiana.
const NOW = Date.parse('2026-12-24T15:00:00Z');
const hours = n => new Date(NOW + n * 3600000).toISOString(), days = n => hours(n * 24);
const inquiry = (id, message, at = -2, more = {}) => ({ id, name: id, email: `${id}@example.test`, company: '', message, createdAt: hours(at), ...more });
const job = (jobId, status, at, more = {}) => ({ jobId, customer: jobId, service: 'Repair', status, scheduledAt: at, ...more });
const invoice = (documentId, more = {}) => ({ documentId, title: documentId, recipient: 'kim@example.test', status: 'open', amountCents: 50000, owedCents: 50000, paidCents: 0, dueDate: '2026-12-31', daysLate: 0, ...more });
const doc = (id, kind, status, more = {}) => ({ id, kind, status, title: id, recipient: 'kim@example.test', reference: '', createdAt: days(-1), deliveredAt: status === 'draft' ? null : days(-1), ...more });
const work = (quote, more = {}) => ({ quote, root: quote, customer: 'Kim Doe', recipient: 'kim@example.test', title: quote, reference: 'Q-1', totalCents: 90000, status: 'accepted', acceptedAt: days(-1), jobs: [], invoices: [], extras: [], credits: [], ...more });
const book = (data, marks = {}, now = NOW) => createBook(data, new Map(Object.entries(marks)), now);
const keys = list => list.map(item => item.key);

test('days are counted on the Indiana calendar, not in 24-hour blocks', () => {
  assert.equal(daysBetween('2026-12-24T04:59:00Z', '2026-12-24T05:01:00Z'), 1, 'midnight in Indiana is 5:00 UTC in winter');
  assert.equal(dayWord('2026-12-25T04:00:00Z', NOW), 'today'); assert.equal(dayWord('2026-12-25T06:00:00Z', NOW), 'tomorrow');
});

test('Today leads with what is urgent, and a message that says no rush waits', () => {
  const b = book({ inquiries: { inquiries: [inquiry('ann', 'Could you quote a new fence?'), inquiry('bo', 'The kitchen pipe burst, water everywhere', -1), inquiry('cy', 'No rush, but the emergency exit sign is loose')], quotes: [] } });
  const { first, later } = split(b);
  assert.deepEqual(first.map(row => row.key), ['i-bo', 'i-ann']); assert.match(first[0].why, /Sounds urgent: “burst”/);
  assert.deepEqual(later.map(row => row.key), ['i-cy']);
  assert.match(headline(b), /^No visits today\. bo sounds urgent\.$/);
});

test('three things at most stand first, and everything else is still said', () => {
  const b = book({ inquiries: { inquiries: ['a', 'b', 'c', 'd', 'e'].map((id, n) => inquiry(id, 'Hello', -n - 1)), quotes: [] } });
  const { first, later } = split(b);
  assert.equal(first.length, 3); assert.equal(later.length, 2);
  assert.equal(screenCounts(b).inquiries, 5, 'the number beside the screen counts all of them');
});

test('one person is one row, matched by email or phone and never by name alone', () => {
  const b = book({ inquiries: { inquiries: [inquiry('kim', 'When can you start?', -2, { email: 'Kim@Example.test' })], quotes: [] }, invoices: { invoices: [invoice('inv', { daysLate: 5 })] }, jobs: { jobs: [job('J1', 'scheduled', null, { customer: 'kim' })] } });
  const mine = rows(b).find(row => row.key === 'i-kim');
  assert.deepEqual(keys(mine.also), ['b-inv']);
  assert.ok(rows(b).some(row => row.key === 'v-J1'), 'the same name with no email or phone stays its own row');
  assert.deepEqual(keys(others(b, b.get('i-kim'))), ['b-inv']);
});

test('jobs stand by the day: how it went, today, needs a day, coming up', () => {
  const b = book({ jobs: { jobs: [job('LATER', 'scheduled', days(3)), job('NOW', 'scheduled', hours(3)), job('PAST', 'scheduled', days(-1)), job('DRAFT', 'draft', null), job('DONE', 'done', days(-2)), job('NEXT', 'scheduled', days(1))] }, activity: { calls: [], reviews: [], followups: [], bookings: [{ request_id: 'live|1', starts_at: hours(5), ends_at: hours(6), status: 'confirmed', name: 'Lee', phone: '812-555-0100', need: 'Estimate' }] } });
  assert.deepEqual(keys(listed(b, 'jobs')), ['v-PAST', 'v-NOW', 'o-live%7C1', 'v-DRAFT', 'v-NEXT', 'v-LATER']);
  assert.deepEqual(keys(listed(b, 'jobs', 'closed')), ['v-DONE']);
  assert.deepEqual(keys(todays(b)), ['v-NOW', 'o-live%7C1']); assert.deepEqual(keys(tomorrows(b)), ['v-NEXT']);
  assert.equal(rows(b).find(row => row.key === 'v-PAST').act, 'settle');
  assert.match(headline(b), /^Two visits today\./);
});

test('a quote is listed once, with the work it became, and a replaced version is out of the way', () => {
  const b = book({ documents: { documents: [doc('q1', 'quote', 'signed', { items: [] }), doc('q2', 'quote', 'sent', { deliveredAt: days(-9) }), doc('old', 'quote', 'sent'), doc('new', 'quote', 'sent', { revises: 'old', createdAt: hours(-3) }), doc('d', 'quote', 'draft')] }, work: { accepted: [work('q1')] } });
  assert.deepEqual(keys(listed(b, 'quotes')).sort(), ['q-d', 'q-new', 'q-q1', 'q-q2']);
  assert.equal(b.get('q-old').aside, 'replaced');
  assert.equal(b.get('q-q1').title, 'Kim Doe'); assert.equal(b.get('q-q1').meta, '$900.00');
  assert.match(rows(b).flatMap(row => [row, ...row.also]).find(row => row.key === 'q-q2').why, /No answer for 9 days/);
});

test('an invoice waits for its job before it waits for the owner', () => {
  const line = { id: 'bill', kind: 'invoice', amountCents: 90000, paidCents: 0, status: 'draft' };
  const at = status => book({ documents: { documents: [doc('bill', 'invoice', 'draft')] }, work: { accepted: [work('q', { jobs: [{ id: 'x', jobId: 'J1', status }], invoices: [line] })] } });
  const early = at('scheduled').get('d-bill'), ready = at('done');
  assert.equal(early.screen, 'invoices'); assert.equal(early.aside, 'when the job is done'); assert.deepEqual(rows(at('scheduled')).filter(row => row.key === 'd-bill'), []);
  assert.equal(rows(ready).find(row => row.key === 'd-bill').why, 'Job done, ready to bill');
});

test('billed per visit, an invoice waits for its own visit only', () => {
  const line = (id, visit) => ({ id, visit, kind: 'invoice', amountCents: 5000, paidCents: 0, status: 'draft' });
  const b = book({ documents: { documents: [doc('one', 'invoice', 'draft'), doc('two', 'invoice', 'draft')] }, work: { accepted: [work('q', { billing: 'visit', visits: 2, jobs: [{ id: 'x', jobId: 'J1', status: 'done', visit: 1 }, { id: 'y', jobId: 'J2', status: 'scheduled', visit: 2 }], invoices: [line('one', 1), line('two', 2)] })] } });
  assert.equal(b.get('d-one').early, false); assert.equal(b.get('d-two').early, true);
});

test('a new price on an accepted quote stays open until it is answered', () => {
  const first = doc('first', 'quote', 'signed', { createdAt: days(-9) }), at = (status, more = {}) => book({ documents: { documents: [first, doc('next', 'quote', status, { revises: 'first', ...more })] }, work: { accepted: [work('first')] } });
  for (const status of ['draft', 'sent']) assert.deepEqual(keys(listed(at(status), 'quotes')).sort(), ['q-first', 'q-next'], status);
  const done = book({ documents: { documents: [first, doc('next', 'quote', 'signed', { revises: 'first' })] }, work: { accepted: [work('next', { root: 'first' })] } });
  assert.deepEqual(keys(listed(done, 'quotes')), ['q-next']); assert.equal(done.get('q-first').aside, 'replaced');
});

test('an invoice for older work does not count as answering a new message; a quote does', () => {
  const at = kind => book({ inquiries: { inquiries: [inquiry('kim', 'The pipe burst')], quotes: [] }, documents: { documents: [doc('x', kind, 'sent', { deliveredAt: hours(-1) })] } });
  assert.ok(rows(at('invoice')).some(row => row.key === 'i-kim' && row.rank === 1));
  assert.ok(!rows(at('quote')).some(row => row.key === 'i-kim'));
});

test('a paid invoice whose card link is still open stays in front of the owner until it is closed', () => {
  const paid = more => book({ invoices: { invoices: [invoice('p', { status: 'paid', owedCents: 0, paidAt: days(-1), ...more })] } }), open = paid({ payLinkOpen: true });
  assert.deepEqual(keys(listed(open, 'invoices')), ['b-p']); assert.match(rows(open)[0].why, /card link still works/); assert.equal(moneyNow(open).owed, 0);
  assert.deepEqual(keys(listed(paid({}), 'invoices', 'paid')), ['b-p']);
});

test('the money line counts what is still owed, and says nothing when invoices did not load', () => {
  const b = book({ invoices: { invoices: [invoice('a'), invoice('b', { daysLate: 3, owedCents: 20000 }), invoice('c', { status: 'paid', owedCents: 0, paidAt: days(-1) })] }, work: { accepted: [], paidThisWeekCents: 12500 } });
  assert.deepEqual(moneyNow(b), { owed: 70000, late: 20000, came: 12500 });
  assert.equal(moneyNow(book({})), null);
  assert.equal(tabOf(b.get('b-c')), 'paid');
  assert.deepEqual(keys(listed(b, 'invoices')), ['b-b', 'b-a'], 'the late one first');
});

test('what the owner finished, put off or put in Trash leaves the open list and Today, and stays findable', () => {
  const data = { inquiries: { inquiries: ['a', 'b', 'c', 'd'].map(id => inquiry(id, 'Hello')), quotes: [] } };
  const b = book(data, { 'inquiry:a': { mark: 'handled', said: 'Handled' }, 'inquiry:b': { snoozedUntil: days(2) }, 'inquiry:c': { mark: 'trash', trash: true }, 'inquiry:d': { pinned: true, note: 'Ask about the gutters' } });
  for (const [tab, key] of [['open', 'i-d'], ['closed', 'i-a'], ['snoozed', 'i-b'], ['trash', 'i-c']]) assert.deepEqual(keys(listed(b, 'inquiries', tab)), [key], tab);
  assert.deepEqual(rows(b).map(row => row.key), ['i-d']);
  assert.deepEqual(search(b, 'gutters').found.map(hit => hit.item.key), ['i-d'], 'a private note is searched');
  assert.equal(search(b, 'c').found.find(hit => hit.item.key === 'i-c').where, 'in Trash');
});

test('an old item is still said, but never ahead of today', () => {
  const b = book({ inquiries: { inquiries: [inquiry('old', 'Pipe burst', -24 * 30), inquiry('new', 'Hello')], quotes: [] } });
  const { first, later } = split(b);
  assert.deepEqual(first.map(row => row.key), ['i-new']); assert.match(later[0].waits, /Close it if it’s settled/);
});

test('search finds a phone number typed any way, a last name, and an invoice number', () => {
  const b = book({ jobs: { jobs: [job('JOB-7', 'done', days(-3), { customer: 'Marlene Fox', phone: '+1 (812) 555-0177', email: 'fox@example.test' })] }, invoices: { invoices: [invoice('x')] }, documents: { documents: [doc('x', 'invoice', 'sent', { reference: 'INV-0042', client: 'Kim Doe' })] } });
  for (const typed of ['8125550177', '812-555-0177', '(812) 555', '555 0177']) assert.deepEqual(search(b, typed).found.map(hit => hit.item.key), ['v-JOB-7'], typed);
  assert.deepEqual(search(b, 'fox').found.map(hit => hit.item.key), ['v-JOB-7']);
  assert.deepEqual(search(b, '0042').found.map(hit => hit.item.key), ['b-x']);
  assert.deepEqual(search(b, 'zebra').found, []); assert.deepEqual(search(b, '').found, []);
  assert.deepEqual(search(b, 'invo').screens.map(screen => screen.id), ['invoices']);
});

test('only what leaves with no press is listed as going out by itself', () => {
  const step = (id, status) => ({ id, status, step: 1, subject: 'Checking in', name: 'Dee', email: 'dee@example.test', due_at: days(1) });
  const b = book({ activity: { calls: [], bookings: [], reviews: [], followups: [step('1', 'approved'), step('2', 'draft'), step('3', 'held')] }, preferences: { choices: { digest: true, chase: true } }, work: { accepted: [], billing: { autoSend: { invoices: true, deposit: false } } } });
  assert.deepEqual(byItself(b).map(line => line.key), ['e-1', undefined, undefined]);
  assert.match(byItself(b)[1].text, /invoice, when its job is marked done/);
  assert.equal(byItself(book({})).length, 0);
});

test('an empty or half-loaded workspace still draws', () => {
  for (const b of [book({}), book({ inquiries: { inquiries: [], quotes: [] } })]) { assert.equal(headline(b), 'No visits today. Nothing is waiting on you.'); assert.deepEqual(rows(b), []); for (const { id } of SCREENS) assert.deepEqual(listed(b, id), []); }
});

test('a workspace names its own receptionist, and an invoice names its customer from any record of the same address', () => {
  const call = { id: 'c', kind: 'unanswered_question', channel: 'website', visitor_name: '', contact: '', question: 'Do you do roofs?', summary: '', created_at: hours(-1) }, activity = { calls: [call], bookings: [], reviews: [], followups: [] };
  assert.equal(rows(book({ activity, status: { company: { name: 'Simple Man', receptionist: 'June' } } }))[0].why, 'June had no answer for them');
  assert.equal(rows(book({ activity }))[0].why, 'Your receptionist had no answer for them');
  assert.equal(book({ invoices: { invoices: [invoice('a')] }, jobs: { jobs: [job('J', 'done', days(-2), { customer: 'Kim Doe', email: 'KIM@example.test' })] } }).get('b-a').title, 'Kim Doe');
});

test('the menu keeps every screen, whatever was stored', () => {
  assert.deepEqual(tidy({ order: ['pin', 'nonsense', 'pin'], bar: ['today', 'gone'], hidden: ['today', 'research'] }).order.slice().sort(), SCREENS.map(screen => screen.id).filter(id => id !== 'today').sort());
  const saved = tidy({ order: ['pin'], bar: [], hidden: ['research', 'nope'] });
  assert.equal(saved.order[0], 'pin'); assert.deepEqual(saved.hidden, ['research']); assert.ok(saved.bar.length >= 1 && saved.bar.length <= BAR_SIZE);
  assert.deepEqual(tidy(null), tidy(START));
  assert.equal(move(START, 'invoices', 0).order[0], 'invoices');
  assert.ok(setHidden(START, 'research', true).hidden.includes('research'));
  assert.ok(!setBar(START, 'jobs', false).bar.includes('jobs'));
});

test('the menu changes in the owner\'s own words, and says what it did not understand', () => {
  assert.equal(sayMenu('put invoices first', START).prefs.order[0], 'invoices');
  assert.ok(sayMenu('hide competitor research', START).prefs.hidden.includes('research'));
  const swap = sayMenu('put quotes on the bottom bar instead of jobs', START).prefs.bar;
  assert.ok(swap.includes('quotes') && !swap.includes('jobs'));
  assert.deepEqual(sayMenu('make me a sandwich', START).said, [], 'nothing is changed by a sentence that names no screen');
});
