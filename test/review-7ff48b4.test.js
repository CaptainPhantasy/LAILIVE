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
    get: async id => { if (!events.has(id)) throw new Error('Not found'); return events.get(id); } };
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
  assert.equal((await response.json()).error, 'We could not book that just now. Please try again, or call us at (812) 555-0100.');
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

test('details changed after an unconfirmed try: no second booking, the visitor is told plainly, the owner is asked to check', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = true;
  const first = await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  assert.equal(first.status, 503);
  assert.equal((await first.json()).retrySame, true, 'the page keeps the same details for the retry');
  const changed = await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  assert.equal(changed.status, 409);
  const body = await changed.json();
  assert.equal(body.held, true, 'the page does not send her to another time');
  assert.match(body.error, /^Your first try may already have booked Friday, December 4 at 8:00 AM\. We've asked the owner to check and confirm it with you, so please don't book another time\. You can also call us at \(812\) 555-0100\.$/);
  assert.equal(provider.calls.length, 1, 'still one event');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'owner@fixtureplumbing.example');
  assert.match(sent[0].subject, /^Online booking to check: Dana Miller, Friday, December 4 at 8:00 AM$/);
  assert.match(sent[0].body, /dana@example\.com/);
  assert.equal((await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' })).status, 409);
  assert.equal(sent.length, 1, 'the owner is asked once');
}));
