import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { LEGACY_BOOKING_CALENDAR_ID } from '../lib/booking-live-provider.js';
import { createSilentCloser, companyFacts, closerInstructions } from '../lib/silent-closer.js';

const time = Date.parse('2026-10-17T19:00:00Z');
const env = { TENANT_SLUG: 'simple-man' };
const origin = 'https://simplemanplumbing.com';
const config = {
  business: { legal_name: 'Simple Man Plumbing', trade: 'plumbing', service_area: ['Bloomington', 'Nashville'] },
  pricing: { services: [{ name: 'Drain cleaning', price_cents: 18900 }], diagnostic_fee_cents: 8900, hours: 'Monday–Friday 8am–5pm', emergency_definition: 'Water you cannot shut off.' },
  warranty: { text: 'One year on labor.' },
  routing: { public_phone: '(812) 555-0100' },
};

function fakeProvider() {
  const events = new Map();
  const provider = { configured: true, calendarId: LEGACY_BOOKING_CALENDAR_ID, calls: [], busy: async () => [],
    insert: async event => { provider.calls.push(event); const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; },
    get: async id => { if (!events.has(id)) throw new Error('Not found'); return events.get(id); } };
  return provider;
}

async function withCloser(fn, { tenantConfig = config, script = async () => ({ text: 'Hi.' }), mailImpl } = {}) {
  const pg = new PGlite(), db = drizzle(pg), provider = fakeProvider(), sent = [];
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['simple-man', JSON.stringify(tenantConfig), JSON.stringify({ company: { name: 'Simple Man Plumbing', domain: 'simplemanplumbing.com' }, owner: { signInEmail: 'dave@example.test', notificationEmails: ['dave@example.test'] } })]);
  const booking = createLiveBooking({ getDb: () => db, env, provider, now: () => time });
  const state = { script };
  const mail = mailImpl ? async message => { sent.push(message); return mailImpl(message); } : async message => { sent.push(message); return { sent: true }; };
  const closer = createSilentCloser({ getDb: () => db, env, now: () => time, booking, mail, respond: input => state.script(input), log: () => {} });
  const post = (body, headers = {}) => closer(new Request('https://simple-man.example/api/closer', { method: 'POST', headers: { origin, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  try { await fn({ closer, post, provider, sent, state, pg }); } finally { await pg.close(); }
}

const ask = (content, session = 'visitor-0001') => ({ session, messages: [{ role: 'user', content }] });

test('the chat answers only on the company\'s own website', async () => withCloser(async ({ closer, post }) => {
  const stranger = await closer(new Request('https://simple-man.example/api/closer', { method: 'OPTIONS', headers: { origin: 'https://copycat.example' } }));
  assert.equal(stranger.status, 403);
  assert.equal(stranger.headers.get('access-control-allow-origin'), null);
  assert.equal((await post(ask('Hello'), { origin: 'https://copycat.example' })).status, 403);
  assert.equal((await post(ask('Hello'), { origin: '' })).status, 403);

  const preflight = await closer(new Request('https://simple-man.example/api/closer', { method: 'OPTIONS', headers: { origin: 'https://www.simplemanplumbing.com' } }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://www.simplemanplumbing.com');
  const answer = await post(ask('Hello'));
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual(await answer.json(), { reply: 'Hi.', booked: false });
}));

test('the chat answers from this company\'s facts and never as Legacy AI', async () => withCloser(async ({ post, state }) => {
  let seen;
  state.script = async input => { seen = input.instructions; return { text: '**Drain cleaning** is $189.' }; };
  const body = await (await post(ask('How much is drain cleaning?'))).json();
  assert.equal(body.reply, 'Drain cleaning is $189.');
  assert.match(seen, /website assistant for Simple Man Plumbing, a plumbing business/);
  assert.match(seen, /"Drain cleaning","price":"\$189"/);
  assert.match(seen, /The diagnostic visit is \$89\./);
  assert.match(seen, /One year on labor\./);
  assert.match(seen, /\(812\) 555-0100/);
  assert.doesNotMatch(seen, /Legacy AI|Douglas/);
}));

test('a visit is booked on the real calendar only after the visitor confirms, and the owner is told', async () => withCloser(async ({ post, provider, sent, state }) => {
  const slot = '2026-10-19T16:00:00.000Z';
  state.script = async ({ tools }) => {
    const open = await tools.check_availability.execute({ fromDate: '2026-10-19' }, { toolCallId: 'a', messages: [] });
    assert.equal(open.available, true);
    assert.ok(open.slots.some(item => item.start === slot));
    const early = await tools.book_appointment.execute({ slotStart: slot, name: 'Pat Visitor', email: 'pat@example.test', need: 'Kitchen drain', confirmed: false }, { toolCallId: 'b', messages: [] });
    assert.equal(early.booked, false);
    assert.equal(provider.calls.length, 0);
    return { text: 'Shall I book Monday at noon?' };
  };
  assert.deepEqual(await (await post(ask('Can someone come Monday?'))).json(), { reply: 'Shall I book Monday at noon?', booked: false });
  assert.equal(sent.length, 0);

  state.script = async ({ tools }) => {
    const done = await tools.book_appointment.execute({ slotStart: slot, name: 'Pat Visitor', email: 'pat@example.test', need: 'Kitchen drain', confirmed: true }, { toolCallId: 'c', messages: [] });
    assert.equal(done.booked, true);
    return { text: `You're booked for ${done.label}.` };
  };
  const body = await (await post(ask('Yes, book it'))).json();
  assert.equal(body.booked, true);
  assert.equal(provider.calls.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'dave@example.test');
  assert.match(sent[0].subject, /^Website booking: Pat Visitor, /);
  assert.match(sent[0].body, /What they need: Kitchen drain/);
}));

test('hours that cannot be read pause booking instead of guessing', async () => withCloser(async ({ post, provider, state }) => {
  state.script = async ({ tools }) => {
    const open = await tools.check_availability.execute({ fromDate: '2026-10-19' }, { toolCallId: 'a', messages: [] });
    assert.equal(open.available, false);
    assert.match(open.reason, /paused/);
    const tried = await tools.book_appointment.execute({ slotStart: '2026-10-19T16:00:00.000Z', name: 'Pat Visitor', email: 'pat@example.test', confirmed: true }, { toolCallId: 'b', messages: [] });
    assert.equal(tried.booked, false);
    return { text: 'Online booking is paused.' };
  };
  assert.equal((await (await post(ask('Book me in'))).json()).booked, false);
  assert.equal(provider.calls.length, 0);
}, { tenantConfig: { ...config, pricing: { ...config.pricing, hours: 'Call us, it depends on the season' } } }));

test('a message reaches the owner once, only after the visitor confirms, and a failed send is not called saved', async () => {
  let fail = true;
  await withCloser(async ({ post, sent, state }) => {
    const details = { name: 'Pat Visitor', email: 'pat@example.test', request: 'Please quote a water heater swap.' };
    state.script = async ({ tools }) => {
      assert.equal((await tools.leave_message.execute({ ...details, confirmed: false }, { toolCallId: 'a', messages: [] })).saved, false);
      assert.equal((await tools.leave_message.execute({ ...details, email: 'pat@', confirmed: true }, { toolCallId: 'b', messages: [] })).saved, false);
      const failed = await tools.leave_message.execute({ ...details, confirmed: true }, { toolCallId: 'c', messages: [] });
      assert.equal(failed.saved, false);
      assert.match(failed.reason, /\(812\) 555-0100/);
      fail = false;
      const saved = await tools.leave_message.execute({ ...details, confirmed: true }, { toolCallId: 'd', messages: [] });
      assert.equal(saved.saved, true);
      const again = await tools.leave_message.execute({ ...details, confirmed: true }, { toolCallId: 'e', messages: [] });
      assert.equal(again.replay, true);
      return { text: 'The owner has your message.' };
    };
    await post(ask('Tell the owner I need a quote'));
    assert.equal(sent.length, 2);
    assert.equal(sent[1].to, 'dave@example.test');
    assert.match(sent[1].body, /Please quote a water heater swap\./);
  }, { mailImpl: async () => { if (fail) throw new Error('down'); return { sent: true }; } });
});

test('bad requests and over-busy conversations are turned away politely', async () => withCloser(async ({ post }) => {
  assert.equal((await post({ session: 'x', messages: [] })).status, 400);
  assert.equal((await post({ session: 'visitor-0001', messages: [{ role: 'assistant', content: 'Hi' }] })).status, 400);
  for (let index = 0; index < 60; index++) assert.equal((await post(ask('Hi', 'visitor-busy'))).status, 200);
  const limited = await post(ask('Hi', 'visitor-busy'));
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).reply, /call or email us/);
}));

test('the company facts come from the client\'s own setup', async () => withCloser(async ({ pg }) => {
  const facts = await companyFacts({ getDb: () => drizzle(pg), env });
  assert.equal(facts.name, 'Simple Man Plumbing');
  assert.equal(facts.domain, 'simplemanplumbing.com');
  assert.deepEqual(facts.schedule && { start: facts.schedule.start, end: facts.schedule.end }, { start: 8 * 60, end: 17 * 60 });
  assert.match(closerInstructions(facts, '2026-10-17'), /Today is 2026-10-17\./);
}));

test('the chat speaks as the business, never states the booking window as business hours, and drops booking when it is off', () => {
  const base = { name: 'Legacy AI', trade: '', area: [], services: [], diagnostic: '', emergency: '', warranty: '', phone: '', domain: 'legacyai.space' };
  const noHours = closerInstructions({ ...base, hoursText: '', schedule: { days: [1, 2, 3, 4, 5], start: 720, end: 960 } }, '2026-12-03', { bookingOn: false });
  assert.match(noHours, /speak for the business as "we"/);
  assert.match(noHours, /"hours":"not stated"/);
  assert.doesNotMatch(noHours, /appointment_times/);
  assert.match(noHours, /online booking is off right now\. Do not offer to book/);
  assert.doesNotMatch(noHours, /offer to book a visit or/);
  const on = closerInstructions({ ...base, hoursText: '', schedule: { days: [1, 2, 3, 4, 5], start: 720, end: 960 } }, '2026-12-03', { bookingOn: true });
  assert.match(on, /"hours":"not stated"/);
  assert.match(on, /"appointment_times":/);
  assert.match(on, /call check_availability/);
});

test('the chat tells the model booking is off when the calendar is not connected', async () => {
  const pg = new PGlite(), db = drizzle(pg);
  try {
    await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
    await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['simple-man', JSON.stringify(config), JSON.stringify({ company: { name: 'Simple Man Plumbing', domain: 'simplemanplumbing.com' } })]);
    const booking = { configured: false, rate: async () => true, availability: async () => ({}), reserve: async () => ({}) };
    let seen;
    const closer = createSilentCloser({ getDb: () => db, env, now: () => time, booking, mail: async () => {}, respond: async input => { seen = input.instructions; return { text: 'Hi.' }; }, log: () => {} });
    const response = await closer(new Request('https://x.example/api/closer', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(ask('Book me')) }));
    assert.equal(response.status, 200);
    assert.match(seen, /online booking is off right now/);
  } finally { await pg.close(); }
});

test('readiness review: the chat works on its own deployment, says what is on, and never promises to keep details', async () => withCloser(async ({ closer, provider }) => {
  // The deployment's own address (a preview or a client's vercel.app site) may use its chat.
  const own = await closer(new Request('https://simple-man.example/api/closer', { method: 'OPTIONS', headers: { origin: 'https://simple-man.example' } }));
  assert.equal(own.status, 204);
  assert.equal(own.headers.get('access-control-allow-origin'), 'https://simple-man.example');
  // The widget asks what to promise in its header.
  const info = await closer(new Request('https://simple-man.example/api/closer', { headers: { origin } }));
  assert.equal(info.status, 200);
  const infoBody = await info.json();
  assert.deepEqual({ ...infoBody, color: undefined }, { name: 'Simple Man Plumbing', color: undefined, bookingOn: true, phone: '(812) 555-0100' });
  assert.match(infoBody.color, /^#[0-9a-f]{6}$/i);
  assert.equal((await closer(new Request('https://simple-man.example/api/closer', { headers: { origin: 'https://copycat.example' } }))).status, 403);
  // The widget's own same-site request carries no Origin header; it still gets the answer.
  const sameSite = await closer(new Request('https://simple-man.example/api/closer'));
  assert.equal(sameSite.status, 200);
  assert.equal((await sameSite.json()).bookingOn, true);
  provider.configured = false;
  // Without a confirmed yes, nothing is kept: the chat must not say it will hold the details.
  const facts = { name: 'X', services: [], area: [], schedule: null };
  assert.match(closerInstructions(facts, '2026-10-17', { bookingOn: false }), /nothing has been sent or kept/);
  assert.match(closerInstructions(facts, '2026-10-17', { bookingOn: false }), /Never say you will hold, keep or save their details/);
}));

test('Legacy AI\'s own chat answers from its public site; a client\'s chat never does', async () => {
  const pg = new PGlite(), db = drizzle(pg);
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query("INSERT INTO legacy_tenants(slug, config) VALUES ('legacy-ai', '{}'::jsonb), ('simple-man', $1::jsonb)", [JSON.stringify(config)]);
  try {
    // A client with trade settings but no company record is not yet set up:
    // its chat does not speak at all, rather than as Legacy AI.
    await assert.rejects(companyFacts({ getDb: () => db, env: { TENANT_SLUG: 'simple-man' } }), /company record is missing/);
    await pg.query(`UPDATE legacy_tenants SET platform='{"company":{"name":"Simple Man Plumbing","domain":"simplemanplumbing.com"}}'::jsonb WHERE slug='simple-man'`);
    const own = await companyFacts({ getDb: () => db, env: {} });
    assert.equal(own.name, 'Legacy AI');
    assert.equal(own.offerings.length, 54);
    assert.ok(own.offerings.some(line => line.startsWith('The Silent Closer: ')));
    assert.match(own.pricingNote, /Custom websites start around \$3,500/);
    assert.equal(own.phone, '812-412-3454');
    const prompt = closerInstructions(own, '2026-10-17', { bookingOn: false });
    assert.match(prompt, /"offerings":\[/);
    assert.match(prompt, /start around \$3,500/);
    const client = await companyFacts({ getDb: () => db, env: { TENANT_SLUG: 'simple-man' } });
    assert.deepEqual(client.offerings, []);
    assert.equal(client.pricingNote, '');
    assert.doesNotMatch(closerInstructions(client, '2026-10-17'), /offerings|3,500|Silent Closer/);
  } finally { await pg.close(); }
});

test('stage 2 review: a replayed chat booking keeps its receipt and tells the owner once', async () => withCloser(async ({ post, provider, sent, state }) => {
  const slot = '2026-10-19T16:00:00.000Z';
  state.script = async ({ tools }) => {
    const done = await tools.book_appointment.execute({ slotStart: slot, name: 'Pat Visitor', email: 'pat@example.test', confirmed: true }, { toolCallId: 'a', messages: [] });
    assert.equal(done.booked, true);
    return { text: `You're booked for ${done.label}.` };
  };
  assert.equal((await (await post(ask('Yes, book it'))).json()).booked, true);
  assert.equal((await (await post(ask('Yes, book it'))).json()).booked, true);
  assert.equal(provider.calls.length, 1);
  assert.equal(sent.length, 1);
}));

test('stage 2 review: a message still on its way is never reported as sent', async () => {
  let release, outcome = 'fail';
  const gate = () => new Promise(resolve => { release = resolve; });
  await withCloser(async ({ post, sent, state }) => {
    const details = { name: 'Pat Visitor', email: 'pat@example.test', request: 'Please quote a water heater swap.', confirmed: true };
    state.script = async ({ tools }) => {
      const first = tools.leave_message.execute(details, { toolCallId: 'a', messages: [] });
      await new Promise(resolve => setTimeout(resolve, 50));
      const second = await tools.leave_message.execute(details, { toolCallId: 'b', messages: [] });
      assert.equal(second.saved, false);
      assert.equal(second.pending, true);
      release();
      assert.equal((await first).saved, false);
      outcome = 'ok';
      const third = await tools.leave_message.execute(details, { toolCallId: 'c', messages: [] });
      assert.equal(third.saved, true);
      const fourth = await tools.leave_message.execute(details, { toolCallId: 'd', messages: [] });
      assert.equal(fourth.replay, true);
      return { text: 'Done.' };
    };
    await post(ask('Tell the owner'));
    assert.equal(sent.length, 2);
  }, { mailImpl: async () => { if (outcome === 'fail') { await gate(); throw new Error('down'); } return { sent: true }; } });
});
