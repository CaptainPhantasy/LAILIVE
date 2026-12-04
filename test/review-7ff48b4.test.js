import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { createBookingPage } from '../lib/booking-page.js';

// Review 6182578925 on 7ff48b4: two findings in Book Online's wording.
const own = `${'d'.repeat(64)}@group.calendar.google.com`;
const client = { TENANT_SLUG: 'fixture-plumbing', FRONTDESK_PUBLIC_ORIGIN: 'https://fixtureplumbing.example' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'] } };
const config = { business: { legal_name: 'Fixture Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };
const time = Date.parse('2026-12-03T19:00:00Z');
function calendar() {
  const events = new Map();
  const state = { lose: false, down: false };
  const provider = { configured: true, calendarId: own, calls: [], state,
    busy: async () => { if (state.down) throw new Error('calendar unreachable'); return [...events.values()].map(event => ({ start: event.start.dateTime, end: event.end.dateTime })); },
    insert: async event => { provider.calls.push(event); const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); if (state.lose) { state.lose = false; throw new Error('timeout after write'); } return saved; },
    get: async id => { if (!events.has(id)) throw new Error('Not found'); return events.get(id); },
    patch: async (id, changes) => { provider.patches.push({ id, changes }); const saved = { ...events.get(id), ...changes }; events.set(id, saved); return saved; },
    patches: [], events };
  return provider;
}
async function setup(fn) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const provider = calendar();
  try {
    await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
    await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
    const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => time });
    const page = createBookingPage({ getDb: () => db, env: client, now: () => time, booking, mail: async message => { sent.push(message); return true; }, log: () => {} });
    const slots = (await (await page(new Request('https://fixtureplumbing.example/api/book?from=2026-12-04'))).json()).slots;
    const post = body => page(new Request('https://fixtureplumbing.example/api/book', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://fixtureplumbing.example' }, body: JSON.stringify({ name: 'Dana Miller', email: 'dana@example.com', confirmed: true, ...body }) }));
    await fn({ slots, post, provider, sent });
  } finally { await pg.close(); }
}

test('a calendar that cannot be reached is not told to the visitor as a taken time', async () => setup(async ({ slots, post, provider }) => {
  provider.state.down = true;
  const response = await post({ requestId: randomUUID(), slotStart: slots[0].start });
  assert.equal(response.status, 503, 'not a 409, so the page does not reload the times as if one was taken');
  assert.equal((await response.json()).error, "Our calendar can't be reached right now. Please try again in a moment, or call us at (812) 555-0100.");
  assert.equal(provider.calls.length, 0);
  provider.state.down = false;
  assert.equal((await (await post({ requestId: randomUUID(), slotStart: slots[0].start })).json()).booked, true, 'the time was free all along');
}));

test('a real conflict still says the time is gone', async () => setup(async ({ slots, post }) => {
  assert.equal((await (await post({ requestId: randomUUID(), slotStart: slots[0].start })).json()).booked, true);
  const second = await post({ requestId: randomUUID(), slotStart: slots[0].start, name: 'Eve Park', email: 'eve@example.com' });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error, 'That time is no longer available. Choose another one.');
}));

test('details corrected after an unconfirmed try: the one event is corrected in place, never a second', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = true;
  const first = await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  assert.equal(first.status, 503);
  assert.equal((await first.json()).retrySame, true, 'the page keeps the same details for the retry');
  assert.equal(sent.length, 0);
  const corrected = await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  assert.equal(corrected.status, 200);
  const body = await corrected.json();
  assert.equal(body.booked, true);
  assert.equal(provider.calls.length, 1, 'still one insert');
  assert.equal(provider.events.size, 1, 'one event on the calendar');
  const [event] = provider.events.values();
  assert.deepEqual(event.attendees.map(person => person.email), ['dana@example.com'], 'the mistyped guest is replaced');
  assert.equal(provider.patches.length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^Online booking \(details corrected\): Dana Miller, Friday, December 4 at 8:00 AM$/);
  assert.match(sent[0].body, /dana@example\.com/);
  // The same corrected request again: a replay, nothing new.
  assert.equal((await (await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' })).json()).booked, true);
  assert.equal(provider.events.size, 1);
  assert.equal(sent.length, 1);
}));

test('a first try that never reached the calendar is written fresh with the corrected details', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  const insert = provider.insert;
  provider.insert = async () => { provider.insert = insert; throw new Error('timeout before write'); };
  assert.equal((await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' })).status, 503);
  assert.equal(provider.events.size, 0);
  const fixed = await (await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' })).json();
  assert.equal(fixed.booked, true);
  assert.equal(provider.events.size, 1);
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@example.com']);
  assert.equal(sent.length, 1);
}));

test('an event that no longer matches the first try is held for the owner, nothing new is booked', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = true;
  assert.equal((await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' })).status, 503);
  const [event] = provider.events.values();
  provider.events.set(event.id, { ...event, start: { ...event.start, dateTime: slots[1].start } });
  const changed = await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  assert.equal(changed.status, 409);
  const body = await changed.json();
  assert.equal(body.held, true);
  assert.match(body.error, /^Your first try may already have booked Friday, December 4 at 8:00 AM\./);
  assert.equal(provider.events.size, 1);
  assert.equal(provider.patches.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^Online booking to check: Dana Miller/);
}));
