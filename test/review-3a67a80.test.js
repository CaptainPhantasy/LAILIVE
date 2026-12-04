import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { createBookingPage } from '../lib/booking-page.js';
import { createServiceRunner } from '../lib/darla-services.js';
import { createCompetitorWatch } from '../lib/competitor-watch.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Review 6182382965 on 3a67a80: three findings, each a test here.
const own = `${'e'.repeat(64)}@group.calendar.google.com`;
const client = { TENANT_SLUG: 'fixture-plumbing', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://fixtureplumbing.example' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'] } };
const config = { business: { legal_name: 'Fixture Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };
const time = Date.parse('2026-12-03T19:00:00Z');
async function provision(pg) {
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
}
function calendar({ loseFirstAnswer = false, failWrites = false } = {}) {
  const events = new Map(); let lost = false;
  const provider = { configured: true, calendarId: own, calls: [], busy: async () => [...events.values()].map(event => ({ start: event.start.dateTime, end: event.end.dateTime })),
    insert: async event => {
      provider.calls.push(event);
      if (failWrites) throw new Error('timeout');
      const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved);
      if (loseFirstAnswer && !lost) { lost = true; throw new Error('timeout after write'); }
      return saved;
    },
    get: async id => { if (!events.has(id)) throw Object.assign(new Error('Not found'), { status: 404 }); return events.get(id); } };
  return provider;
}
async function bookingPage(pg, provider, sent) {
  const db = drizzle(pg);
  const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => time });
  const page = createBookingPage({ getDb: () => db, env: client, now: () => time, booking, mail: async message => { sent.push(message); return true; }, log: () => {} });
  const slots = (await (await page(new Request('https://fixtureplumbing.example/api/book?from=2026-12-04'))).json()).slots;
  const post = body => page(new Request('https://fixtureplumbing.example/api/book', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://fixtureplumbing.example' }, body: JSON.stringify({ name: 'Dana Miller', email: 'dana@example.com', confirmed: true, ...body }) }));
  return { slots, post };
}

test('a booking that completes on a second Confirm still tells the owner, once', async () => {
  const pg = new PGlite(); const sent = []; const provider = calendar({ loseFirstAnswer: true });
  try {
    await provision(pg);
    const { slots, post } = await bookingPage(pg, provider, sent);
    const requestId = randomUUID();
    const first = await post({ requestId, slotStart: slots[0].start });
    assert.equal(first.status, 503);
    assert.doesNotMatch((await first.json()).error, /owner must check|Do not promise/);
    assert.equal(sent.length, 0);
    const second = await (await post({ requestId, slotStart: slots[0].start })).json();
    assert.equal(second.booked, true);
    assert.equal(provider.calls.length, 1, 'one event on the calendar');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'owner@fixtureplumbing.example');
    assert.match(sent[0].subject, /^Online booking: Dana Miller, /);
    assert.equal((await (await post({ requestId, slotStart: slots[0].start })).json()).booked, true);
    assert.equal(sent.length, 1, 'a third press sends nothing new');
  } finally { await pg.close(); }
});

test('the visitor reads the page\'s own words, never the engine\'s agent instructions', async () => {
  const pg = new PGlite(); const sent = [];
  try {
    await provision(pg);
    const { slots, post } = await bookingPage(pg, calendar({ failWrites: true }), sent);
    const unsure = await (await post({ requestId: randomUUID(), slotStart: slots[0].start })).json();
    assert.equal(unsure.error, 'We could not confirm that booking. Please press Confirm booking again, or call us at (812) 555-0100.');
    const past = await post({ requestId: randomUUID(), slotStart: '2026-12-01T15:00:00.000Z' });
    assert.equal(past.status, 409);
    assert.equal((await past.json()).error, 'That time is no longer available. Choose another one.');
    assert.equal(sent.length, 0);
  } finally { await pg.close(); }
});

test('a competitor change whose email failed is named to him and found again on the next check', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; let mailUp = false;
  let page = '<p>Drain cleaning $99</p>';
  const mail = async message => { if (!mailUp) return false; sent.push(message); return true; };
  const fetcher = async () => new Response(page, { status: 200 });
  const env = { RECEPTIONIST_SESSION_SECRET: client.RECEPTIONIST_SESSION_SECRET, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
  const runner = fields => createServiceRunner({ getDb: () => db, mail, env, now: () => time, extractService: async () => fields, factories: { competitors: ({ env: scoped }) => createCompetitorWatch({ getDb: () => db, mail, env: scoped, now: () => time, fetcher }) } });
  try {
    mailUp = true;
    const added = await runner({ url: 'https://rival.example/prices', label: 'Rival prices' })('competitor_watch', 'Watch rival.example/prices for me, label it Rival prices.');
    assert.equal(added.ok, true, added.message);
    sent.length = 0;
    assert.match((await runner({})('competitor_check', 'Check my competitors now.')).message, /no changes since the last check/);
    page = '<p>Drain cleaning $79, this week only</p>';
    mailUp = false;
    const down = await runner({})('competitor_check', 'Check my competitors now.');
    assert.match(down.message, /Checked 1 competitor page: 1 changed\. The email did not reach you for Rival prices \(https:\/\/rival\.example\/prices\); it will show as changed again on the next check\./);
    mailUp = true;
    const again = await runner({})('competitor_check', 'Check my competitors now.');
    assert.match(again.message, /1 changed\. I emailed you the change\./);
    assert.equal(sent.filter(message => /^Competitor page changed: Rival prices/.test(message.subject)).length, OWNER_ADDRESSES.length, 'one notice per owner address, sent once');
    assert.match((await runner({})('competitor_check', 'Check my competitors now.')).message, /no changes since the last check/);
  } finally { await pg.close(); }
});
