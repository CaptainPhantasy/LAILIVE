import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { LEGACY_BOOKING_CALENDAR_ID } from '../lib/booking-live-provider.js';
import { createBookingPage } from '../lib/booking-page.js';

const time = Date.parse('2026-10-17T19:00:00Z');
const env = { TENANT_SLUG: 'simple-man' };
const site = 'https://simple-man.example';
const config = { business: { legal_name: 'Simple Man Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };

async function withPage(fn, { tenantConfig = config, configured = true } = {}) {
  const pg = new PGlite(), db = drizzle(pg), sent = [], events = new Map();
  const provider = { configured, calendarId: LEGACY_BOOKING_CALENDAR_ID, calls: [], busy: async () => [...events.values()].map(event => ({ start: event.start.dateTime, end: event.end.dateTime })),
    insert: async event => { provider.calls.push(event); const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; },
    get: async id => events.get(id) };
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['simple-man', JSON.stringify(tenantConfig), JSON.stringify({ company: { name: 'Simple Man Plumbing', brandColor: '#1f4d3a' }, owner: { signInEmail: 'dave@example.test', notificationEmails: ['dave@example.test'] } })]);
  const booking = createLiveBooking({ getDb: () => db, env, provider, now: () => time });
  const page = createBookingPage({ getDb: () => db, env, now: () => time, booking, mail: async message => { sent.push(message); }, log: () => {} });
  const get = (query = '', headers = {}) => page(new Request(`${site}/api/book${query}`, { headers }));
  const post = (body, headers = { origin: site }) => page(new Request(`${site}/api/book`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  try { await fn({ get, post, provider, sent }); } finally { await pg.close(); }
}

test('the page lists only real open times inside the company\'s hours', async () => withPage(async ({ get }) => {
  const body = await (await get('?from=2026-10-19')).json();
  assert.equal(body.bookingOn, true);
  assert.equal(body.company.name, 'Simple Man Plumbing');
  assert.equal(body.company.color, '#1f4d3a');
  assert.ok(body.slots.length > 0);
  assert.ok(body.slots.every(slot => slot.start && slot.label));
  assert.ok(body.slots.some(slot => slot.label.startsWith('Monday, October 19 at 8:00')));
  assert.equal((await get('?from=nope')).status, 400);
}));

test('a time is booked once, only with a confirmation, and the owner is told once', async () => withPage(async ({ get, post, provider, sent }) => {
  const slot = (await (await get('?from=2026-10-19')).json()).slots[0];
  const details = { requestId: randomUUID(), slotStart: slot.start, name: 'Pat Visitor', email: 'pat@example.test', need: 'Kitchen drain' };
  assert.equal((await post({ ...details, confirmed: false })).status, 400);
  assert.equal((await post({ ...details, email: 'pat@', confirmed: true })).status, 400);
  assert.equal(provider.calls.length, 0);
  const first = await (await post({ ...details, confirmed: true })).json();
  assert.equal(first.booked, true);
  assert.equal(first.label, slot.label);
  const again = await (await post({ ...details, confirmed: true })).json();
  assert.equal(again.booked, true);
  assert.equal(provider.calls.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'dave@example.test');
  assert.match(sent[0].body, /Book Online page/);
  assert.match(sent[0].body, /What they need: Kitchen drain/);
  const taken = await post({ ...details, requestId: randomUUID(), name: 'Sam Other', email: 'sam@example.test', confirmed: true });
  assert.equal(taken.status, 409);
  assert.equal((await (await get('?from=2026-10-19')).json()).slots.some(item => item.start === slot.start), false);
}));

test('another website cannot book through the page', async () => withPage(async ({ post, provider }) => {
  const response = await post({ requestId: randomUUID(), slotStart: '2026-10-19T13:00:00.000Z', name: 'Pat Visitor', email: 'pat@example.test', confirmed: true }, { origin: 'https://copycat.example' });
  assert.equal(response.status, 403);
  assert.equal(provider.calls.length, 0);
}));

test('without a calendar or readable hours the page says booking is closed', async () => {
  await withPage(async ({ get, post }) => {
    const body = await (await get()).json();
    assert.equal(body.bookingOn, false);
    assert.deepEqual(body.slots, []);
    assert.equal(body.company.phone, '(812) 555-0100');
    assert.equal((await post({ requestId: randomUUID(), slotStart: '2026-10-19T13:00:00.000Z', name: 'Pat Visitor', email: 'pat@example.test', confirmed: true })).status, 409);
  }, { configured: false });
  await withPage(async ({ get }) => {
    assert.equal((await (await get()).json()).bookingOn, false);
  }, { tenantConfig: { ...config, pricing: { hours: 'it depends on the season' } } });
});
