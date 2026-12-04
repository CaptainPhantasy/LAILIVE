import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { createBookingPage } from '../lib/booking-page.js';

// Book Online after a Confirm whose outcome is not known at once. One booking
// key per chosen time; the server keeps one record per key, settles it against
// the calendar before answering, and the page's retry only asks what happened.
// Every case found in reviews 6182382965 (on 3a67a80), 6182578925 (on 7ff48b4)
// and 6182735704 (on e0d4f2d) has a test here.
const own = `${'d'.repeat(64)}@group.calendar.google.com`;
const client = { TENANT_SLUG: 'fixture-plumbing', FRONTDESK_PUBLIC_ORIGIN: 'https://fixtureplumbing.example' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'] } };
const config = { business: { legal_name: 'Fixture Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };
const START = Date.parse('2026-12-03T19:00:00Z');
const SETTLED = 21000; // past the 20-second settle wait after an attempt ended

// A stand-in calendar. `blind`: reads (get and list) fail. `down`: free/busy
// fails. `drop`: an insert fails without writing (true for every insert, a
// number for that many). `lose`: an insert writes, then its answer is lost.
function calendar() {
  const events = new Map();
  const state = { blind: false, down: false, drop: 0, lose: 0 };
  const take = key => { if (state[key] === true) return true; if (state[key] > 0) { state[key]--; return true; } return false; };
  const provider = { configured: true, calendarId: own, calls: [], patches: [], reads: 0, state, events,
    busy: async () => { if (state.down) throw new Error('calendar unreachable'); return [...events.values()].filter(e => e.status === 'confirmed').map(e => ({ start: e.start.dateTime, end: e.end.dateTime })); },
    insert: async event => {
      provider.calls.push(event);
      if (take('drop')) throw new Error('timeout before write');
      if (events.has(event.id)) throw new Error('409 duplicate id');
      const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved);
      if (take('lose')) throw new Error('timeout after write');
      return saved;
    },
    get: async id => { provider.reads++; if (state.blind) throw new Error('calendar unreachable'); if (!events.has(id)) throw new Error('Not found'); return events.get(id); },
    list: async (min, max) => { provider.reads++; if (state.blind) throw new Error('calendar unreachable'); return [...events.values()].filter(e => Date.parse(e.start.dateTime) < Date.parse(max) && Date.parse(e.end.dateTime) > Date.parse(min)); },
    patch: async (id, changes) => { provider.patches.push({ id, changes }); const saved = { ...events.get(id), ...changes }; events.set(id, saved); return saved; } };
  return provider;
}
async function setup(fn, { mailOk = true } = {}) {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const provider = calendar(); const clock = { now: START };
  try {
    await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
    await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
    const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => clock.now });
    const page = createBookingPage({ getDb: () => db, env: client, now: () => clock.now, booking, mail: async message => { sent.push(message); return typeof mailOk === 'function' ? mailOk(message) : mailOk; }, log: () => {} });
    const times = async () => (await (await page(new Request('https://fixtureplumbing.example/api/book?from=2026-12-04'))).json()).slots;
    const slots = await times();
    const post = body => page(new Request('https://fixtureplumbing.example/api/book', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://fixtureplumbing.example' }, body: JSON.stringify({ name: 'Dana Miller', email: 'dana@example.com', confirmed: true, ...body }) }));
    const check = requestId => page(new Request(`https://fixtureplumbing.example/api/book?request=${encodeURIComponent(requestId)}`));
    const later = ms => { clock.now += ms; };
    await fn({ slots, times, post, check, later, provider, sent, pg });
  } finally { await pg.close(); }
}
const read = async response => ({ status: response.status, ...await response.json() });
const checks = sent => sent.filter(m => /^Online booking to check/.test(m.subject));
const bookings = sent => sent.filter(m => /^Online booking( \(details corrected\))?:/.test(m.subject));

// Round 6182382965 (on 3a67a80)
test('a Confirm whose calendar answer was lost after the write is booked on that press, and the owner told once', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1;
  const first = await read(await post({ requestId, slotStart: slots[0].start }));
  assert.equal(first.status, 200);
  assert.equal(first.booked, true, 'settled against the calendar before answering');
  assert.equal(provider.calls.length, 1);
  assert.equal(bookings(sent).length, 1);
  assert.equal(sent[0].to, 'owner@fixtureplumbing.example');
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start }))).booked, true, 'a second press replays');
  assert.equal(provider.calls.length, 1);
  assert.equal(sent.length, 1);
}));

test('the visitor reads the page\'s own words, never the engine\'s instructions for the phone agent', async () => setup(async ({ slots, post, check, later, provider }) => {
  provider.state.drop = true; provider.state.blind = true;
  const requestId = randomUUID();
  const first = await read(await post({ requestId, slotStart: slots[0].start }));
  later(SETTLED);
  const settled = await read(await check(requestId));
  const past = await read(await post({ requestId: randomUUID(), slotStart: '2026-12-01T15:00:00.000Z' }));
  for (const answer of [first, settled, past]) assert.doesNotMatch(answer.error, /owner must check|Do not promise|Take a request/);
  assert.equal(past.status, 409);
  assert.equal(past.error, 'That time is no longer available. Choose another one.');
}));

// Round 6182578925 (on 7ff48b4)
test('a calendar that cannot be reached is not told as a taken time', async () => setup(async ({ slots, post, provider }) => {
  provider.state.down = true;
  const answer = await read(await post({ requestId: randomUUID(), slotStart: slots[0].start }));
  assert.equal(answer.status, 503);
  assert.equal(answer.error, "Our calendar can't be reached right now. Please try again in a moment, or call us at (812) 555-0100.");
  assert.equal(provider.calls.length, 0);
  provider.state.down = false;
  assert.equal((await read(await post({ requestId: randomUUID(), slotStart: slots[0].start }))).booked, true);
}));

test('a real conflict says the time is gone', async () => setup(async ({ slots, post }) => {
  assert.equal((await read(await post({ requestId: randomUUID(), slotStart: slots[0].start }))).booked, true);
  const second = await read(await post({ requestId: randomUUID(), slotStart: slots[0].start, name: 'Eve Park', email: 'eve@example.com' }));
  assert.equal(second.status, 409);
  assert.equal(second.error, 'That time is no longer available. Choose another one.');
}));

test('details corrected after an unsettled try correct the one event in place, never a second', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  const first = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' }));
  assert.equal(first.status, 202); assert.equal(first.pending, true);
  provider.state.blind = false;
  const corrected = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(corrected.booked, true);
  assert.equal(provider.calls.length, 1); assert.equal(provider.events.size, 1); assert.equal(provider.patches.length, 1);
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@example.com']);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /^Online booking \(details corrected\): Dana Miller, Friday, December 4 at 8:00 AM$/);
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }))).booked, true);
  assert.equal(provider.events.size, 1); assert.equal(sent.length, 1);
}));

test('a first try proven never to have landed is booked fresh with the corrected details', async () => setup(async ({ slots, post, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.drop = 1;
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' }))).status, 202);
  assert.equal(provider.events.size, 0);
  const early = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(early.status, 202, 'while the first try could still land, nothing new is written');
  assert.equal(provider.calls.length, 1);
  later(SETTLED);
  const fixed = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(fixed.booked, true);
  assert.equal(provider.events.size, 1);
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@example.com']);
  assert.equal(bookings(sent).length, 1);
}));

test('an event that no longer matches the first try is held for the owner, nothing new is booked', async () => setup(async ({ slots, post, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  provider.state.blind = false;
  const [event] = provider.events.values();
  provider.events.set(event.id, { ...event, start: { ...event.start, dateTime: slots[1].start } });
  const changed = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(changed.status, 409); assert.equal(changed.held, true);
  assert.match(changed.error, /^Your first try may already have booked Friday, December 4 at 8:00 AM\. We've asked the owner/);
  assert.equal(provider.events.size, 1); assert.equal(provider.patches.length, 0);
  assert.equal(checks(sent).length, 1);
}));

// Round 6182735704 (on e0d4f2d)
test('a write that never landed: the check reports it failed, the hour is free again, and Confirm books it once', async () => setup(async ({ slots, times, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.drop = 1;
  const first = await read(await post({ requestId, slotStart: slots[0].start }));
  assert.equal(first.status, 202);
  assert.equal(first.pending, true);
  assert.ok(!(await times()).some(slot => slot.start === slots[0].start), 'held while it could still land');
  assert.equal((await read(await check(requestId))).pending, true);
  later(SETTLED);
  const settled = await read(await check(requestId));
  assert.equal(settled.failed, true);
  assert.equal(settled.error, "That booking didn't go through, and nothing was booked. Press Confirm booking to try again, or call us at (812) 555-0100.");
  assert.ok((await times()).some(slot => slot.start === slots[0].start), 'the hour is offered again');
  assert.equal(sent.length, 0, 'nothing was booked, so the owner has nothing to check');
  const again = await read(await post({ requestId, slotStart: slots[0].start }));
  assert.equal(again.booked, true);
  assert.equal(provider.events.size, 1);
  assert.equal(bookings(sent).length, 1);
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start }))).booked, true);
  assert.equal((await read(await check(requestId))).booked, true);
  assert.equal(provider.events.size, 1); assert.equal(sent.length, 1);
}));

test('a calendar that stays unreadable is held for the owner, who is emailed once, and nothing more is pressed', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.drop = true; provider.state.blind = true;
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start }))).status, 202);
  later(SETTLED);
  const held = await read(await check(requestId));
  assert.equal(held.status, 503); assert.equal(held.held, true);
  assert.equal(held.error, "We could not complete that booking. We've asked the owner to check Friday, December 4 at 8:00 AM and confirm it with you, so please don't book another time. You can also call us at (812) 555-0100.");
  assert.equal(checks(sent).length, 1);
  assert.match(sent[0].subject, /^Online booking to check: Dana Miller, Friday, December 4 at 8:00 AM$/);
  assert.equal((await read(await check(requestId))).held, true);
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start }))).held, true);
  assert.equal(checks(sent).length, 1, 'the owner is asked once');
  assert.equal(provider.calls.length, 1, 'a held request is never written again');
}));

test('when the owner email fails, the visitor is told to call, not that the owner was asked', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  provider.state.blind = false;
  const [event] = provider.events.values();
  provider.events.set(event.id, { ...event, start: { ...event.start, dateTime: slots[1].start } });
  const changed = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(changed.error, "Your first try may already have booked Friday, December 4 at 8:00 AM. Please call us at (812) 555-0100 to confirm it, and don't book another time.");
  const other = randomUUID();
  provider.state.drop = true; provider.state.blind = true;
  assert.equal((await post({ requestId: other, slotStart: slots.at(-1).start })).status, 202);
  later(SETTLED);
  const held = await read(await check(other));
  assert.equal(held.error, "We could not complete that booking. Please call us at (812) 555-0100 to confirm it, and don't book another time.");
  assert.ok(checks(sent).length >= 2, 'each notice was tried');
}, { mailOk: false }));

test('an answer lost on the way to the phone: the check reports the booking, with no second event or owner email', async () => setup(async ({ slots, post, check, provider, sent }) => {
  const requestId = randomUUID();
  const booked = await read(await post({ requestId, slotStart: slots[0].start })); // the phone never receives this
  assert.equal(booked.booked, true);
  const reads = provider.reads;
  const asked = await read(await check(requestId));
  assert.equal(asked.booked, true);
  assert.equal(asked.label, 'Friday, December 4 at 8:00 AM');
  assert.equal(provider.reads, reads, 'a recorded booking is answered from the record');
  assert.equal(provider.calls.length, 1); assert.equal(sent.length, 1);
}));

// The check itself
test('the check never writes an event and answers only what is recorded', async () => setup(async ({ slots, post, check, later, provider }) => {
  assert.equal((await read(await check(randomUUID()))).failed, true, 'an unknown key booked nothing');
  assert.equal((await check('not-a-key')).status, 400);
  const requestId = randomUUID();
  provider.state.drop = true;
  await post({ requestId, slotStart: slots[0].start });
  for (let i = 0; i < 4; i++) { await check(requestId); later(10000); }
  assert.equal(provider.calls.length, 1, 'checks only read');
}));

// Round 6182931871 (on de7df96)
test('Confirm after a recorded failure checks the hour first: an appointment the owner entered meanwhile is never double-booked', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.drop = 1;
  await post({ requestId, slotStart: slots[0].start });
  later(SETTLED);
  assert.equal((await read(await check(requestId))).failed, true);
  const end = new Date(Date.parse(slots[0].start) + 3600000).toISOString();
  provider.events.set('owner-own-job', { id: 'owner-own-job', kind: 'calendar#event', status: 'confirmed', summary: 'Hendricks: water heater install', start: { dateTime: slots[0].start }, end: { dateTime: end } });
  const again = await read(await post({ requestId, slotStart: slots[0].start }));
  assert.equal(again.status, 409);
  assert.equal(again.error, 'That time is no longer available. Choose another one.');
  assert.equal(provider.events.size, 1, "only the owner's own job");
  assert.equal(sent.length, 0);
  // A corrected retry of a failed key takes the same check.
  const fixed = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' }));
  assert.equal(fixed.status, 409);
  assert.equal(provider.events.size, 1);
}));

test('the chat and the phone never correct in place: the same key and time with another person is held, the first booking untouched', async () => setup(async ({ slots, provider }) => {
  const db = drizzle(new PGlite());
  const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => START });
  const requestId = `closer:session-1:${'a'.repeat(16)}`;
  const first = await booking.reserve({ slotStart: slots[0].start, name: 'Dana Miller', email: 'dana@example.com', approved: true, requestId }, { company: 'Fixture Plumbing', need: 'Leaking water heater', schedule: { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 17 * 60 } });
  assert.equal(first.booked, true);
  const second = await booking.reserve({ slotStart: slots[0].start, name: 'Tom Miller', email: 'tom@example.com', approved: true, requestId }, { company: 'Fixture Plumbing', need: 'Kitchen drain', schedule: { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 17 * 60 } });
  assert.equal(second.booked, false);
  assert.equal(second.conflict, true, 'another person on the same hour is a taken time, not a correction');
  assert.equal(second.detailsChanged, undefined);
  assert.equal(provider.patches.length, 0);
  const [event] = provider.events.values();
  assert.deepEqual(event.attendees.map(person => person.email), ['dana@example.com']);
  assert.match(event.summary, /Dana Miller$/);
}));

test('a correction that cannot be written is held: the owner is told once and no further press is asked for', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1;
  provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  provider.state.blind = false;
  provider.patch = async () => { throw new Error('PATCH refused'); };
  for (let press = 0; press < 3; press++) {
    const answer = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
    assert.equal(answer.status, 409); assert.equal(answer.held, true); assert.equal(answer.pending, undefined);
    assert.equal(answer.error, "Your booking for Friday, December 4 at 8:00 AM is on our calendar with the details you first entered, but we couldn't update it with your changes. We've asked the owner to check Friday, December 4 at 8:00 AM and confirm it with you, so please don't book another time. You can also call us at (812) 555-0100.");
  }
  assert.equal(checks(sent).length, 1, 'the owner is told once');
  assert.match(checks(sent)[0].body, /dana@example\.com/);
  assert.equal(bookings(sent).length, 0);
  assert.equal(provider.events.size, 1);
  // The page's own check never calls it booked while the record holds other
  // details: pending while the correction could still land, then held.
  assert.equal((await read(await check(requestId))).pending, true);
  later(66000);
  const asked = await read(await check(requestId));
  assert.equal(asked.booked, false); assert.equal(asked.held, true);
  assert.match(asked.error, /^Your booking for Friday, December 4 at 8:00 AM is on our calendar with the details you first entered/);
  assert.equal(bookings(sent).length, 0); assert.equal(checks(sent).length, 1);
}));

// Round on 96374f7
test('a correction that fails after an earlier hold: never answered booked, and the owner hears of the correction once', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  assert.equal((await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' })).status, 202);
  later(SETTLED);
  assert.equal((await read(await check(requestId))).held, true, 'held: the calendar could not be read');
  assert.equal(checks(sent).length, 1);
  provider.state.blind = false;
  provider.patch = async () => { throw new Error('PATCH refused'); };
  const corrected = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(corrected.held, true); assert.equal(corrected.booked, false);
  later(66000);
  const asked = await read(await check(requestId));
  assert.equal(asked.booked, false); assert.equal(asked.held, true);
  assert.equal(bookings(sent).length, 0, 'no "booked" email naming an address the calendar does not have');
  assert.equal(checks(sent).length, 2, 'the failed correction is its own notice, sent once');
  assert.match(checks(sent)[1].body, /dana@example\.com/);
  assert.match(checks(sent)[1].body, /could not be updated/);
  await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  assert.equal(checks(sent).length, 2);
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@exmaple.com']);
}));

test('a hold the visitor left behind is settled when the times are read: an hour the calendar proves free is offered again', async () => setup(async ({ slots, times, post, check, later, provider, pg }) => {
  const requestId = randomUUID();
  provider.state.drop = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start });
  later(SETTLED);
  assert.equal((await read(await check(requestId))).held, true);
  assert.ok(!(await times()).some(slot => slot.start === slots[0].start), 'held while the calendar cannot be read');
  provider.state.blind = false;
  later(3600000);
  assert.ok((await times()).some(slot => slot.start === slots[0].start), 'released once the calendar proves the hour free');
  assert.equal((await pg.query("SELECT status FROM legacy_live_bookings WHERE request_id = $1", [`web:${requestId}`])).rows[0].status, 'failed');
  assert.equal(provider.calls.length, 1, 'nothing was written by the release');
}));

test('a left-behind hold whose event is on the calendar is confirmed, not released', async () => setup(async ({ slots, times, post, later, provider, pg }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start });
  provider.state.blind = false;
  later(SETTLED);
  assert.ok(!(await times()).some(slot => slot.start === slots[0].start));
  assert.equal((await pg.query("SELECT status FROM legacy_live_bookings WHERE request_id = $1", [`web:${requestId}`])).rows[0].status, 'confirmed');
  assert.equal(provider.events.size, 1);
}));

test('a rewritten need is carried to the calendar and the owner, whether the first answer was lost or only its receipt', async () => {
  // The first try booked and only its answer was lost on the way to the phone.
  await setup(async ({ slots, post, provider, sent }) => {
    const requestId = randomUUID();
    assert.equal((await read(await post({ requestId, slotStart: slots[0].start, need: 'Quote for a new faucet' }))).booked, true);
    const retry = await read(await post({ requestId, slotStart: slots[0].start, need: 'Water heater is leaking into the basement, gas smell near the unit' }));
    assert.equal(retry.booked, true);
    const [event] = provider.events.values();
    assert.match(event.description, /Need: Water heater is leaking into the basement, gas smell near the unit/);
    assert.doesNotMatch(event.description, /faucet/);
    assert.equal(provider.calls.length, 1);
    assert.equal(bookings(sent).length, 2);
    assert.match(sent[1].subject, /^Online booking \(details corrected\):/);
    assert.match(sent[1].body, /gas smell/);
  });
  // The first try's receipt was lost and the calendar could not be read.
  await setup(async ({ slots, post, provider, sent }) => {
    const requestId = randomUUID();
    provider.state.lose = 1; provider.state.blind = true;
    assert.equal((await post({ requestId, slotStart: slots[0].start, need: 'Quote for a new faucet' })).status, 202);
    provider.state.blind = false;
    assert.equal((await read(await post({ requestId, slotStart: slots[0].start, need: 'Water heater is leaking into the basement' }))).booked, true);
    const [event] = provider.events.values();
    assert.match(event.description, /Need: Water heater is leaking into the basement/);
    assert.equal(bookings(sent).length, 1);
    assert.match(sent[0].body, /Water heater is leaking/);
  });
});

// Round 6183322665 (on 898791d)
test('in the chat a second call for the same booking, with the need worded differently, is the same booking', async () => setup(async ({ slots, provider }) => {
  const db = drizzle(new PGlite());
  const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => START });
  const schedule = { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 17 * 60 };
  const requestId = `closer:session-1:${'b'.repeat(16)}`;
  const details = { slotStart: slots[0].start, name: 'Dana Miller', email: 'dana@example.com', approved: true, requestId };
  assert.equal((await booking.reserve(details, { company: 'Fixture Plumbing', need: 'Leaking water heater', schedule })).booked, true);
  const again = await booking.reserve(details, { company: 'Fixture Plumbing', need: 'Water heater is leaking', schedule });
  assert.equal(again.booked, true); assert.equal(again.replay, true);
  assert.equal(provider.calls.length, 1); assert.equal(provider.patches.length, 0);
}));

for (const change of ['moved', 'deleted']) {
  test(`a held booking whose event the owner ${change} frees its hour, and her key answers what the calendar shows`, async () => setup(async ({ slots, times, post, check, later, provider, pg }) => {
    const requestId = randomUUID();
    provider.state.lose = 1; provider.state.blind = true;
    await post({ requestId, slotStart: slots[0].start });
    later(SETTLED);
    assert.equal((await read(await check(requestId))).held, true);
    const [event] = provider.events.values();
    provider.events.set(event.id, change === 'moved'
      ? { ...event, start: { dateTime: slots.at(-1).start }, end: { dateTime: new Date(Date.parse(slots.at(-1).start) + 3600000).toISOString() } }
      : { ...event, status: 'cancelled' });
    provider.state.blind = false;
    later(3600000);
    assert.ok((await times()).some(slot => slot.start === slots[0].start), 'the hour is offered again');
    const row = (await pg.query('SELECT status, starts_at FROM legacy_live_bookings WHERE request_id = $1', [`web:${requestId}`])).rows[0];
    if (change === 'moved') {
      // Moved: still her booking, at the calendar's new time.
      assert.equal(row.status, 'confirmed');
      assert.equal(new Date(row.starts_at).toISOString(), new Date(slots.at(-1).start).toISOString());
      const asked = await read(await check(requestId));
      assert.equal(asked.booked, true); assert.equal(asked.start, new Date(slots.at(-1).start).toISOString());
      const pressed = await read(await post({ requestId, slotStart: slots[0].start }));
      assert.equal(pressed.booked, true); assert.equal(pressed.start, new Date(slots.at(-1).start).toISOString(), 'a press answers the moved time');
    } else {
      // Deleted: closed; her key stays held and is never re-booked.
      assert.equal(row.status, 'released');
      assert.equal((await read(await check(requestId))).held, true);
      assert.equal((await read(await post({ requestId, slotStart: slots[0].start }))).booked, false);
    }
    assert.equal(provider.calls.length, 1, 'nothing is re-booked on her key');
  }));
}

test('holds that cannot settle never starve later ones, and long-past ones are not read', async () => setup(async ({ slots, times, post, check, later, provider, pg }) => {
  provider.state.drop = true; provider.state.blind = true;
  const spread = [];
  for (const slot of slots) if (spread.every(other => Math.abs(Date.parse(other.start) - Date.parse(slot.start)) >= 3 * 3600000)) spread.push(slot);
  for (const slot of spread.slice(0, 4)) assert.equal((await post({ requestId: randomUUID(), slotStart: slot.start })).status, 202);
  later(SETTLED);
  // Three of them become unreadable for good (their event id is never answerable).
  const stuck = (await pg.query("SELECT request_id, event_id FROM legacy_live_bookings ORDER BY starts_at LIMIT 3")).rows.map(row => row.event_id);
  provider.state.blind = false;
  const get = provider.get, list = provider.list;
  provider.get = async id => { if (stuck.includes(id)) throw new Error('unreadable'); return get(id); };
  provider.list = async (min, max) => { const items = await list(min, max); if (spread.slice(0, 3).some(slot => Date.parse(slot.start) === Date.parse(min))) throw new Error('unreadable'); return items; };
  for (let load = 0; load < 3; load++) await times();
  const fourth = (await pg.query("SELECT status FROM legacy_live_bookings ORDER BY starts_at OFFSET 3 LIMIT 1")).rows[0].status;
  assert.equal(fourth, 'failed', 'the fourth hold is reached and released');
  // Long past: not read at all.
  later(40 * 86400000);
  const reads = provider.reads;
  await times();
  assert.equal(provider.reads, reads, 'past appointments are not read');
}));

// Round 6183513593 (on cdf5564)
test('chat and phone: a corrected retry after a write that never landed books with the corrected details', async () => setup(async ({ slots, later, provider }) => {
  const db = drizzle(new PGlite());
  const clock = { now: START };
  const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => clock.now });
  const schedule = { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 17 * 60 };
  const requestId = `closer:session-1:${'c'.repeat(16)}`;
  provider.state.drop = 1; provider.state.blind = true;
  const first = await booking.reserve({ slotStart: slots[0].start, name: 'Dana Miller', email: 'dana@exmaple.com', approved: true, requestId }, { company: 'Fixture Plumbing', schedule });
  assert.equal(first.booked, false); assert.equal(provider.events.size, 0);
  provider.state.blind = false; clock.now += SETTLED;
  const fixed = await booking.reserve({ slotStart: slots[0].start, name: 'Dana Miller', email: 'dana@example.com', approved: true, requestId }, { company: 'Fixture Plumbing', schedule });
  assert.equal(fixed.booked, true, 'nothing was booked, so the corrected details book');
  assert.equal(provider.events.size, 1);
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@example.com']);
  // While the earlier attempt is still unsettled, other details are not told the hour is taken.
  const other = `closer:session-2:${'d'.repeat(16)}`;
  provider.state.drop = 1; provider.state.blind = true;
  await booking.reserve({ slotStart: slots.at(-1).start, name: 'Eve Park', email: 'eve@exmaple.com', approved: true, requestId: other }, { company: 'Fixture Plumbing', schedule });
  const early = await booking.reserve({ slotStart: slots.at(-1).start, name: 'Eve Park', email: 'eve@example.com', approved: true, requestId: other }, { company: 'Fixture Plumbing', schedule });
  assert.equal(early.booked, false); assert.equal(early.conflict, undefined); assert.equal(early.uncertain, true);
}));

test('Book Online: a correction that reached the calendar but whose answer was lost is read back and reported booked', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  later(SETTLED);
  assert.equal((await read(await check(requestId))).held, true);
  provider.state.blind = false;
  const patch = provider.patch;
  provider.patch = async (id, changes) => { await patch(id, changes); throw new Error('timeout after PATCH'); };
  const corrected = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(corrected.booked, true, 'the corrected event is read back');
  assert.deepEqual([...provider.events.values()][0].attendees.map(person => person.email), ['dana@example.com']);
  assert.equal((await read(await check(requestId))).booked, true);
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }))).booked, true);
  assert.equal(checks(sent).length, 1, 'only the first hold asked the owner to check');
  assert.equal(bookings(sent).length, 1);
  assert.match(bookings(sent)[0].subject, /\(details corrected\)/);
}));

test("Book Online: the page's check alone reads back a correction whose answer was lost", async () => setup(async ({ slots, post, check, later, provider, pg }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  provider.state.blind = false;
  // The correction lands on the calendar, but its press never reached the record.
  const [event] = provider.events.values();
  const row = (await pg.query('SELECT fingerprint FROM legacy_live_bookings')).rows[0];
  await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }); // corrected and recorded
  const fixedPrint = (await pg.query('SELECT fingerprint FROM legacy_live_bookings')).rows[0].fingerprint;
  await pg.query('UPDATE legacy_live_bookings SET fingerprint = $1', [row.fingerprint]);
  assert.notEqual(fixedPrint, row.fingerprint);
  assert.equal((await read(await check(requestId))).booked, true, 'the event carries the corrected details');
  assert.equal((await pg.query('SELECT fingerprint FROM legacy_live_bookings')).rows[0].fingerprint, fixedPrint);
  void event; void later;
}));

// Round 6183754932 (on dacb3ca)
test('a check during a correction still being written answers pending, then booked once it lands', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  later(SETTLED);
  await check(requestId);
  provider.state.blind = false;
  // The correcting press is still writing when the page checks.
  let land;
  const patch = provider.patch;
  provider.patch = (id, changes) => new Promise(resolve => { land = () => resolve(patch(id, changes)); });
  const pressing = post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  await new Promise(resolve => setTimeout(resolve, 200));
  later(2000);
  const during = await read(await check(requestId));
  assert.equal(during.pending, true, 'not reported failed while it may still land');
  assert.equal(sent.filter(m => /could not be updated/.test(m.body)).length, 0);
  land();
  assert.equal((await read(await pressing)).booked, true);
  assert.equal((await read(await check(requestId))).booked, true);
  assert.equal(sent.filter(m => /could not be updated/.test(m.body)).length, 0, 'no "could not be updated" email');
}));

test('a further change after a correction whose answer and read-back were lost is applied, not held for good', async () => setup(async ({ slots, post, check, later, provider }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@exmaple.com' });
  later(SETTLED);
  await check(requestId);
  provider.state.blind = false;
  // The correction is written, but its answer and its read-back are both lost.
  const patch = provider.patch;
  provider.patch = async (id, changes) => { await patch(id, changes); provider.state.blind = true; throw new Error('timeout after PATCH'); };
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }))).held, true);
  provider.state.blind = false; provider.patch = patch;
  later(120000);
  const more = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com', phone: '(812) 555-0199' }));
  assert.equal(more.booked, true, 'the further change is applied to her own event');
  const [event] = provider.events.values();
  assert.deepEqual(event.attendees.map(person => person.email), ['dana@example.com']);
  assert.match(event.description, /Callback: \(812\) 555-0199/);
  assert.equal((await read(await check(requestId))).booked, true);
}));

// Round 6183896830 (on bfe798c)
test('after a correction left unconfirmed, putting the first details back is checked against the event and applied', async () => setup(async ({ slots, post, check, later, provider, sent }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  later(SETTLED);
  await check(requestId);
  provider.state.blind = false;
  const patch = provider.patch;
  provider.patch = async (id, changes) => { await patch(id, changes); provider.state.blind = true; throw new Error('timeout after PATCH'); };
  assert.equal((await read(await post({ requestId, slotStart: slots[0].start, email: 'dana.miller@work.example' }))).held, true);
  provider.state.blind = false; provider.patch = patch;
  later(120000);
  const back = await read(await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' }));
  assert.equal(back.booked, true);
  const [event] = provider.events.values();
  assert.deepEqual(event.attendees.map(person => person.email), ['dana@example.com'], 'the event is put back to the address she confirmed');
  later(70000);
  assert.equal((await read(await check(requestId))).booked, true);
  assert.ok(bookings(sent).every(message => /dana@example\.com/.test(message.body)));
}));

test("the page's check does not say booked for the first details while the event holds an unconfirmed correction", async () => setup(async ({ slots, post, check, later, provider, pg }) => {
  const requestId = randomUUID();
  provider.state.lose = 1; provider.state.blind = true;
  await post({ requestId, slotStart: slots[0].start, email: 'dana@example.com' });
  later(SETTLED);
  await check(requestId);
  provider.state.blind = false;
  const patch = provider.patch;
  provider.patch = async (id, changes) => { await patch(id, changes); provider.state.blind = true; throw new Error('timeout after PATCH'); };
  await post({ requestId, slotStart: slots[0].start, email: 'dana.miller@work.example' });
  provider.state.blind = false; provider.patch = patch;
  // The page's record goes back to the first details without a press reaching the engine.
  await pg.query("UPDATE legacy_book_requests SET email = 'dana@example.com'");
  later(120000);
  const asked = await read(await check(requestId));
  assert.notEqual(asked.booked, true, 'the event holds dana.miller@work.example');
}));
