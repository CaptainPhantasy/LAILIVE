import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { createBookingPage } from '../lib/booking-page.js';
import { createSilentCloser } from '../lib/silent-closer.js';
import { createServiceRunner } from '../lib/darla-services.js';
import { createFollowupHandler } from '../lib/followups.js';

// Review 6182198599 on f1ca7e9: five findings, each a test here.
const own = `${'f'.repeat(64)}@group.calendar.google.com`;
const client = { TENANT_SLUG: 'fixture-plumbing', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://fixtureplumbing.example' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'] } };
const config = { business: { legal_name: 'Fixture Plumbing', trade: 'plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };
function stand_in() {
  const events = new Map();
  const provider = { configured: true, calendarId: own, calls: [], busy: async () => [...events.values()].map(event => ({ start: event.start.dateTime, end: event.end.dateTime })),
    insert: async event => { provider.calls.push(event); const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; },
    get: async id => { if (!events.has(id)) throw new Error('Not found'); return events.get(id); } };
  return provider;
}
async function provision(pg) {
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
}

test('a booking by email past the 23-day window is refused once, not retried as an outage', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const now = () => Date.parse('2026-12-03T19:00:00Z');
  const booking = createLiveBooking({ getDb: () => db, env: {}, provider: stand_in(), now });
  const runner = when => createServiceRunner({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env: { RECEPTIONIST_SESSION_SECRET: client.RECEPTIONIST_SESSION_SECRET, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }, now, booking, extractService: async () => ({ customer_name: 'Carol Henderson', customer_email: 'carol@example.com', when }) });
  try {
    const far = await runner('2026-12-29T14:00')('booking', 'Book Carol Henderson (carol@example.com) on December 29 at 2pm');
    assert.equal(far.ok, false);
    assert.ok(!far.retryable, far.message);
    assert.match(far.message, /I can only book up to 23 days ahead, and Tuesday, December 29 at 2:00 PM is further out than that/);
    assert.equal(sent.length, 0);
    const near = await runner('2026-12-08T14:00')('booking', 'Book Carol Henderson (carol@example.com) on December 8 at 2pm');
    assert.equal(near.ok, true, near.message);
    assert.ok(sent.some(message => /Booking ready to confirm/.test(message.subject)));
  } finally { await pg.close(); }
});

test('a client\'s calendar invitation carries the client\'s name and the visitor\'s need, never Legacy AI', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const provider = stand_in(); const sent = [];
  const time = Date.parse('2026-12-03T19:00:00Z');
  try {
    await provision(pg);
    const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => time });
    const page = createBookingPage({ getDb: () => db, env: client, now: () => time, booking, mail: async message => { sent.push(message); }, log: () => {} });
    const slots = (await (await page(new Request('https://fixtureplumbing.example/api/book?from=2026-12-04'))).json()).slots;
    const result = await (await page(new Request('https://fixtureplumbing.example/api/book', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://fixtureplumbing.example' }, body: JSON.stringify({ requestId: randomUUID(), slotStart: slots[0].start, name: 'Dana Miller', email: 'dana@example.com', need: 'Leaking kitchen faucet', confirmed: true }) }))).json();
    assert.equal(result.booked, true);
    const event = provider.calls[0];
    assert.equal(event.summary, 'Fixture Plumbing appointment: Dana Miller');
    assert.match(event.description, /^Booked online with Fixture Plumbing\./);
    assert.match(event.description, /Need: Leaking kitchen faucet/);
    assert.doesNotMatch(`${event.summary}\n${event.description}`, /Legacy AI|Darla/);
    // Legacy AI's own deployment keeps its wording.
    const legacy = stand_in();
    const mine = createLiveBooking({ getDb: () => db, env: {}, provider: legacy, now: () => time });
    const afternoon = slots.find(item => / 1:00 PM$/.test(item.label));
    assert.equal((await mine.reserve({ slotStart: afternoon.start, name: 'Dana Miller', email: 'dana@example.com', approved: true, requestId: 'legacy-check-1' })).booked, true);
    assert.equal(legacy.calls[0].summary, 'Legacy AI consultation — Dana Miller');
  } finally { await pg.close(); }
});

test('with its record unreadable or missing, a client\'s chat and booking page answer unavailable, never as Legacy AI', async () => {
  const broken = { execute: async () => { throw new Error('timeout exceeded when trying to connect'); }, transaction: async () => { throw new Error('timeout exceeded when trying to connect'); } };
  const pg = new PGlite(); const empty = drizzle(pg);
  try {
    for (const db of [broken, empty]) {
      let asked = 0;
      const booking = { configured: true, rate: async () => true, availability: async () => ({ available: true, slots: [] }) };
      const closer = createSilentCloser({ getDb: () => db, env: client, booking, mail: async () => true, respond: async () => { asked++; return { text: 'Hi.' }; }, log: () => {} });
      const get = await closer(new Request('https://fixtureplumbing.example/api/closer', { headers: { origin: 'https://fixtureplumbing.example' } }));
      assert.equal(get.status, 503);
      assert.doesNotMatch(JSON.stringify(await get.json()), /Legacy AI/);
      const post = await closer(new Request('https://fixtureplumbing.example/api/closer', { method: 'POST', headers: { origin: 'https://legacyai.space', 'content-type': 'application/json' }, body: JSON.stringify({ session: 'visitor-0001', messages: [{ role: 'user', content: 'Hello' }] }) }));
      assert.equal(post.status, 503);
      assert.equal(post.headers.get('access-control-allow-origin'), null, 'legacyai.space is never let in for a client');
      assert.equal(asked, 0, 'the model is not asked to speak as anyone');
      const page = createBookingPage({ getDb: () => db, env: client, booking, mail: async () => {}, log: () => {} });
      const book = await page(new Request('https://fixtureplumbing.example/api/book'));
      assert.equal(book.status, 503);
      assert.doesNotMatch(JSON.stringify(await book.json()), /Legacy AI/);
    }
  } finally { await pg.close(); }
});

test('a follow-up plan whose approval email failed is not reported as started, and asking again emails the link', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; let mailUp = false;
  const inquiry = '11111111-2222-4333-8444-555555555555';
  const mail = async message => { if (!mailUp) return false; sent.push(message); return true; };
  const env = { RECEPTIONIST_SESSION_SECRET: client.RECEPTIONIST_SESSION_SECRET, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', FOLLOWUP_SECRET: 'followup-secret' };
  const steps = [{ delay_days: 0, subject: 'Checking in', body: 'Just checking in to see whether you still need help with the water heater.' }];
  try {
    await pg.query('CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL)');
    await pg.query('CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL, message text, created_at timestamptz NOT NULL DEFAULT now())');
    await pg.query("INSERT INTO legacy_contacts(id,name,email) VALUES ('99999999-8888-4777-8666-555555555555','Pat Inquiry','pat@example.com')");
    await pg.query(`INSERT INTO legacy_inquiries(id,contact_id,message) VALUES ($1::uuid,'99999999-8888-4777-8666-555555555555','Need a water heater quote')`, [inquiry]);
    const run = createServiceRunner({ getDb: () => db, mail, env, now: () => Date.parse('2026-12-03T19:00:00Z'), extractService: async () => ({ customer_email: 'pat@example.com' }), draftFollowups: async () => steps });
    const first = await run('followup', 'Follow up with pat@example.com about the water heater.');
    assert.equal(first.ok, false);
    assert.equal(first.retryable, true);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_followup_steps WHERE notified=false')).rows[0].n, 1);
    mailUp = true;
    const again = await run('followup', 'Follow up with pat@example.com about the water heater.');
    assert.equal(again.ok, true, again.message);
    assert.match(again.message, /approval link had not reached you\. I emailed it to you again now/);
    assert.ok(sent.length >= 1 && sent.every(message => /Follow-up plan for Pat Inquiry/.test(message.subject)));
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_followup_steps')).rows[0].n, 1, 'no second plan');
    const third = await run('followup', 'Follow up with pat@example.com about the water heater.');
    assert.match(third.message, /already has a follow-up plan \(1 waiting for your approval\)/);
    // The handler itself answers 503 when the email fails.
    mailUp = false;
    await pg.query("UPDATE legacy_followup_steps SET status='cancelled'");
    const handler = createFollowupHandler({ getDb: () => db, mail, env });
    const response = await handler(new Request('https://legacyai.space/api/frontdesk/followups', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'followup-secret' }, body: JSON.stringify({ inquiry_id: inquiry, steps }) }));
    assert.equal(response.status, 503);
  } finally { await pg.close(); }
});

test('a chat booking whose last model step fails keeps its receipt and tells the owner', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const provider = stand_in(); const sent = [];
  const time = Date.parse('2026-12-03T19:00:00Z');
  try {
    await provision(pg);
    const booking = createLiveBooking({ getDb: () => db, env: client, provider, now: () => time });
    let slot;
    const closer = createSilentCloser({ getDb: () => db, env: client, now: () => time, booking, mail: async message => { sent.push(message); return true; }, log: () => {}, respond: async ({ tools }) => {
      slot ||= (await tools.check_availability.execute({ fromDate: '2026-12-04' }, { toolCallId: 'a', messages: [] })).slots[0].start;
      const done = await tools.book_appointment.execute({ slotStart: slot, name: 'Dana Miller', email: 'dana@example.com', need: 'Leaking faucet', confirmed: true }, { toolCallId: 'b', messages: [] });
      assert.equal(done.booked, true);
      throw new Error('gateway timeout');
    } });
    const response = await closer(new Request('https://fixtureplumbing.example/api/closer', { method: 'POST', headers: { origin: 'https://fixtureplumbing.example', 'content-type': 'application/json' }, body: JSON.stringify({ session: 'visitor-0001', messages: [{ role: 'user', content: 'Yes, book it' }] }) }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.booked, true);
    assert.match(body.reply, /^You're booked for Friday, December 4 at /);
    assert.equal(provider.calls.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'owner@fixtureplumbing.example');
    assert.match(sent[0].body, /What they need: Leaking faucet/);
  } finally { await pg.close(); }
});

test('a service whose owner email did not arrive says so instead of reporting it done', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const env = { RECEPTIONIST_SESSION_SECRET: client.RECEPTIONIST_SESSION_SECRET, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
  try {
    const runner = fields => createServiceRunner({ getDb: () => db, mail: async () => false, env, now: () => Date.parse('2026-12-03T19:00:00Z'), extractService: async () => fields });
    const job = await runner({ customer_name: 'Jo Rivera', service: 'Drain cleaning' })('job_create', 'Put Jo Rivera on the schedule for drain cleaning.');
    assert.ok(!job.retryable);
    assert.match(job.message, /The new job was saved, but the email with its link did not reach you/);
    const list = await runner({})('job_list', 'Send me the job list.');
    assert.match(list.message, /The job list is ready, but the email with its link did not reach you\. Ask me for it again/);
  } finally { await pg.close(); }
});
