import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { createBookingPage } from '../lib/booking-page.js';

// Review 6182735704 on e0d4f2d: a retry that books, a retry that cannot, and
// wording that says the owner was asked only when he was.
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
async function setup(fn, { mailOk = true } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const provider = calendar();
  try {
    await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
    await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
    const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => time });
    const page = createBookingPage({ getDb: () => db, env: client, now: () => time, booking, mail: async message => { sent.push(message); return mailOk; }, log: () => {} });
    const slots = (await (await page(new Request('https://fixtureplumbing.example/api/book?from=2026-12-04'))).json()).slots;
    const post = body => page(new Request('https://fixtureplumbing.example/api/book', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://fixtureplumbing.example' }, body: JSON.stringify({ name: 'Dana Miller', email: 'dana@example.com', confirmed: true, ...body }) }));
    await fn({ slots, post, provider, sent });
  } finally { await pg.close(); }
}

test('a first write that never landed is booked by the second Confirm, once', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  const insert = provider.insert;
  provider.insert = async () => { provider.insert = insert; throw new Error('timeout before write'); };
  const first = await post({ requestId, slotStart: slots[0].start });
  assert.equal(first.status, 503);
  assert.equal((await first.json()).retrySame, true);
  assert.equal(provider.events.size, 0, 'nothing landed');
  const second = await post({ requestId, slotStart: slots[0].start });
  assert.equal(second.status, 200);
  assert.equal((await second.json()).booked, true, 'the same press books it');
  assert.equal(provider.events.size, 1);
  assert.equal(sent.length, 1, 'one owner notice');
  assert.match(sent[0].subject, /^Online booking: Dana Miller/);
  assert.equal((await (await post({ requestId, slotStart: slots[0].start })).json()).booked, true, 'a third press is a replay');
  assert.equal(provider.events.size, 1);
  assert.equal(sent.length, 1);
}));

test('a retry that still cannot verify stops asking for presses and asks the owner once', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.insert = async () => { throw new Error('calendar write failing'); };
  const first = await post({ requestId, slotStart: slots[0].start });
  assert.equal((await first.json()).retrySame, true);
  const second = await post({ requestId, slotStart: slots[0].start });
  assert.equal(second.status, 503);
  const body = await second.json();
  assert.equal(body.held, true);
  assert.equal(body.retrySame, undefined, 'no further press is asked for');
  assert.equal(body.error, "We could not complete that booking. We've asked the owner to check Friday, December 4 at 8:00 AM and confirm it with you, so please don't book another time. You can also call us at (812) 555-0100.");
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^Online booking to check: Dana Miller, Friday, December 4 at 8:00 AM$/);
  const third = await (await post({ requestId, slotStart: slots[0].start })).json();
  assert.equal(third.held, true);
  assert.equal(sent.length, 1, 'the owner is asked once');
}));

test('when the owner email fails, the visitor is not told the owner was asked', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = true;
  assert.equal((await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' })).status, 503);
  const [event] = provider.events.values();
  provider.events.set(event.id, { ...event, start: { ...event.start, dateTime: slots[1].start } });
  const body = await (await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' })).json();
  assert.equal(body.held, true);
  assert.equal(sent.length, 1, 'the notice was tried');
  assert.doesNotMatch(body.error, /asked the owner/);
  assert.equal(body.error, "Your first try may already have booked Friday, December 4 at 8:00 AM. Please call us at (812) 555-0100 to confirm it, and don't book another time.");
}, { mailOk: false }));

test('an unverifiable retry with a failing owner email also says to call', async () => setup(async ({ slots, post, provider }) => {
  const requestId = randomUUID();
  provider.insert = async () => { throw new Error('calendar write failing'); };
  await post({ requestId, slotStart: slots[0].start });
  const body = await (await post({ requestId, slotStart: slots[0].start })).json();
  assert.equal(body.error, "We could not complete that booking. Please call us at (812) 555-0100 to confirm it, and don't book another time.");
}, { mailOk: false }));
