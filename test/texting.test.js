import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { LEGACY_BOOKING_CALENDAR_ID } from '../lib/booking-live-provider.js';
import { createBookingPage } from '../lib/booking-page.js';
import { createFrontdeskSmsHandler } from '../lib/frontdesk-sms.js';
import { createJobHandler } from '../lib/jobs.js';
import { createTextHoursHandler, createTexting, createTextingHandler, textingSetup } from '../lib/texting.js';
import { createTextingTermsPage } from '../lib/texting-terms.js';
import { consentWording, wordingVersion } from '../lib/texting-rules.js';

// No test here reaches a phone company: every send goes to a stand-in that writes it down.
const site = 'https://fixtureplumbing.example';
const on = {
  TENANT_SLUG: 'fixture-plumbing', FRONTDESK_PUBLIC_ORIGIN: site, FRONTDESK_SMS_FROM: '+18125550100',
  SIGNALWIRE_SPACE_HOST: 'fixture.signalwire.com', SIGNALWIRE_PROJECT_ID: '00000000-0000-4000-8000-000000000001',
  SIGNALWIRE_API_TOKEN: 'test-token', SIGNALWIRE_SIGNING_KEY: 'test-signing-key', CRON_SECRET: 'test-cron-secret',
  RECEPTIONIST_WEBHOOK_SECRET: 'test-inbound-secret', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', JOBS_SECRET: 'jobs-secret',
  FRONTDESK_CUSTOMER_SMS_ENABLED: 'true', TEXTING_REGISTRATION_APPROVED: 'true',
};
const off = { ...on, FRONTDESK_CUSTOMER_SMS_ENABLED: 'false', TEXTING_REGISTRATION_APPROVED: '' };
const NOON = Date.parse('2026-12-28T17:00:00Z'), NIGHT = Date.parse('2026-12-29T03:00:00Z');
const pat = '+18125550123';
const words = consentWording('Fixture Plumbing');

async function world(fn, { env = on, at = NOON, answer } = {}) {
  const pg = new PGlite(), db = drizzle(pg), posts = [], logs = [], mails = [], clock = { now: at };
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing',
    JSON.stringify({ business: { legal_name: 'Fixture Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0199' } }),
    JSON.stringify({ company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example', brandColor: '#1f4d3a' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'], mobile: '+18125550111' } })]);
  const fetcher = async (url, init) => {
    const form = new URLSearchParams(init.body); posts.push({ url, form });
    return answer ? answer(form, posts.length) : Response.json({ sid: `SM${posts.length}`, status: 'queued' }, { status: 201 });
  };
  const deps = { getDb: () => db, env, fetcher, now: () => clock.now, log: entry => logs.push(entry) };
  const texting = createTexting(deps);
  const agree = (phone = pat, ref = randomUUID()) => texting.recordConsent({ phone, state: 'given', source: 'book_online', ref, wording: words });
  const inbound = createFrontdeskSmsHandler({ getDb: () => db, env, mail: async message => { mails.push(message); }, texting });
  const receive = (body, sid = randomUUID(), extra = {}) => inbound(new Request(`${site}/api/frontdesk/sms`, { method: 'POST', headers: { 'x-frontdesk-secret': on.RECEPTIONIST_WEBHOOK_SECRET }, body: new URLSearchParams({ MessageSid: sid, From: pat, To: on.FRONTDESK_SMS_FROM, Body: body, ...extra }) }));
  const outbox = async () => (await pg.query('SELECT * FROM legacy_text_outbox ORDER BY created_at, dedupe_key')).rows;
  try { await fn({ pg, db, deps, texting, posts, logs, mails, clock, agree, receive, outbox }); } finally { await pg.close(); }
}
const hello = { key: 'one', kind: 'test', phone: pat, body: 'Fixture Plumbing: hello. Reply STOP to stop texts.' };

test('switched off, nothing is sent and nothing is saved up for later', async () => {
  for (const env of [off, { ...on, TEXTING_REGISTRATION_APPROVED: '' }, { ...on, FRONTDESK_CUSTOMER_SMS_ENABLED: 'false' }, { ...on, SIGNALWIRE_API_TOKEN: '' }]) await world(async ({ texting, posts, agree, outbox }) => {
    await agree();
    assert.equal(texting.on, false);
    assert.deepEqual(await texting.send(hello), { state: 'off' });
    assert.deepEqual(await texting.flush(), { on: false, sent: 0 });
    assert.equal(posts.length, 0); assert.equal((await outbox()).length, 0);
  }, { env });
});

test('each install texts only through its own complete setup, with nothing borrowed', () => {
  assert.ok(textingSetup(on));
  for (const key of ['FRONTDESK_PUBLIC_ORIGIN', 'FRONTDESK_SMS_FROM', 'SIGNALWIRE_SPACE_HOST', 'SIGNALWIRE_PROJECT_ID', 'SIGNALWIRE_API_TOKEN', 'SIGNALWIRE_SIGNING_KEY']) for (const TENANT_SLUG of ['fixture-plumbing', 'legacy-ai']) assert.equal(textingSetup({ ...on, TENANT_SLUG, [key]: '' }), null, key);
});

test('a person who agreed gets a text once; one who did not gets none', async () => world(async ({ texting, posts, agree, outbox }) => {
  assert.deepEqual(await texting.send(hello), { state: 'skipped', reason: 'no_permission' });
  await agree();
  assert.deepEqual(await texting.send(hello), { state: 'accepted' });
  assert.deepEqual(await texting.send(hello), { state: 'already' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `https://fixture.signalwire.com/api/laml/2010-04-01/Accounts/${on.SIGNALWIRE_PROJECT_ID}/Messages.json`);
  assert.equal(posts[0].form.get('To'), pat); assert.equal(posts[0].form.get('From'), on.FRONTDESK_SMS_FROM);
  assert.ok(posts[0].form.get('StatusCallback').startsWith(`${site}/api/frontdesk/texting?`));
  assert.equal((await outbox())[0].message_id, 'SM1');
  assert.deepEqual(await texting.send({ ...hello, key: 'two', phone: 'ask my wife' }), { state: 'skipped', reason: 'no_phone' });
}));

test('STOP ends texts at once, START brings back only an agreement made before', async () => world(async ({ texting, posts, agree, receive, pg }) => {
  assert.match(await (await receive('START')).text(), /You can text us and we will answer/);
  assert.equal(await texting.consentState(pat), 'none');
  await agree();
  assert.match(await (await receive('Please stop texting me.')).text(), /<Message>Fixture Plumbing: You are unsubscribed/);
  assert.equal(await texting.consentState(pat), 'withdrawn');
  assert.deepEqual(await texting.send(hello), { state: 'skipped', reason: 'no_permission' });
  const start = randomUUID();
  assert.match(await (await receive('Start', start)).text(), /again/);
  assert.equal(await texting.consentState(pat), 'given');
  await receive('STOP');
  await receive('Start', start); // the same START delivered twice cannot undo the newer STOP
  assert.equal(await texting.consentState(pat), 'withdrawn');
  assert.doesNotMatch(await (await receive('Is Tuesday ok?')).text(), /<Message>/);
  assert.equal(posts.length, 0);
  const record = (await pg.query('SELECT state, source, wording FROM legacy_text_consent ORDER BY id')).rows;
  assert.deepEqual(record.map(row => row.state), ['given', 'withdrawn', 'given', 'withdrawn']);
  assert.equal(record[2].wording, words);
}));

test('START after a STOP answers a person\'s own texts again, but is no agreement to be texted', async () => world(async ({ texting, receive }) => {
  await receive('STOP');
  assert.doesNotMatch(await (await receive('Hello?')).text(), /<Message>/);
  assert.match(await (await receive('START')).text(), /You can text us and we will answer/);
  assert.match(await (await receive('Hello?')).text(), /<Message>Fixture Plumbing: Thanks/);
  assert.deepEqual(await texting.send(hello), { state: 'skipped', reason: 'no_permission' });
}));

test('the schedule never touches the database while texting is off', async () => {
  const getDb = () => { throw new Error('the database was touched'); };
  assert.deepEqual(await createTexting({ getDb, env: off, now: () => NOON }).flush(), { on: false, sent: 0 });
});

test('a STOP kept only with the incoming texts still counts', async () => world(async ({ texting, agree, receive, pg }) => {
  await receive('Hello');
  await agree();
  await pg.query("INSERT INTO legacy_frontdesk_sms(message_id,sender,recipient,body,received_at) VALUES ('old-stop',$1,$2,'STOP',now() + interval '1 second')", [pat, on.FRONTDESK_SMS_FROM]);
  assert.equal(await texting.consentState(pat), 'withdrawn');
}));

test('HELP answers with the company\'s own name and phone, and never Legacy AI\'s', async () => world(async ({ receive, mails }) => {
  const text = await (await receive('help')).text();
  assert.match(text, /<Message>Fixture Plumbing appointment and service texts\. Call \(812\) 555-0199 for help\./);
  assert.match(await (await receive('My sink leaks')).text(), /<Message>Fixture Plumbing: Thanks/);
  assert.equal(mails.length, 2);
  assert.ok(mails.every(mail => mail.to === 'owner@fixtureplumbing.example' && !/Legacy AI|Douglas/.test(mail.subject + mail.body)));
}));

test('while the registration is not approved, STOP is kept but nothing is answered', async () => world(async ({ receive, texting, agree }) => {
  await agree();
  assert.doesNotMatch(await (await receive('STOP')).text(), /<Message>/);
  assert.equal(await texting.consentState(pat), 'withdrawn');
}, { env: off }));

test('a text with only pictures is kept and passed to the owner, with SignalWire links only', async () => world(async ({ receive, mails, pg }) => {
  const response = await receive('', 'pics', { NumMedia: '2', MediaUrl0: 'https://fixture.signalwire.com/media/1', MediaUrl1: 'https://evil.example/2' });
  assert.equal(response.status, 200);
  assert.match(mails[0].body, /Pictures sent: 2\./); assert.match(mails[0].body, /fixture\.signalwire\.com\/media\/1/); assert.doesNotMatch(mails[0].body, /evil/);
  assert.deepEqual((await pg.query("SELECT media FROM legacy_frontdesk_sms WHERE message_id='pics'")).rows[0].media, ['https://fixture.signalwire.com/media/1']);
  assert.equal((await receive('', 'empty')).status, 400);
}));

test('a text asked for at night waits for 9 AM, and is dropped when its moment or permission is gone', async () => world(async ({ texting, posts, clock, agree, receive, outbox }) => {
  await agree();
  assert.deepEqual(await texting.send(hello), { state: 'queued', at: '2026-12-29T14:00:00.000Z', hours: { opens: 9, closes: 20 } });
  assert.deepEqual(await texting.send({ ...hello, key: 'late', expiresAt: '2026-12-29T13:30:00Z' }), { state: 'skipped', reason: 'too_late' });
  assert.deepEqual(await texting.send({ ...hello, key: 'now', sameDay: true }), { state: 'skipped', reason: 'outside_hours', hours: { opens: 9, closes: 20 } });
  await texting.send({ ...hello, key: 'short', expiresAt: '2026-12-29T14:05:00Z' });
  assert.deepEqual(await texting.flush(), { on: true, sent: 0 });
  clock.now = Date.parse('2026-12-29T14:10:00Z');
  assert.deepEqual(await texting.flush(), { on: true, sent: 1 });
  assert.equal(posts.length, 1);
  assert.equal((await outbox()).find(row => row.dedupe_key === 'short').reason, 'too_late');
  clock.now = NIGHT;
  await texting.send({ ...hello, key: 'stopped' });
  await receive('STOP');
  clock.now = Date.parse('2026-12-29T14:10:00Z');
  assert.deepEqual(await texting.flush(), { on: true, sent: 0 });
  assert.equal((await outbox()).find(row => row.dedupe_key === 'stopped').reason, 'no_permission');
}, { at: NIGHT }));

test('the owner picks the hours, and every text follows them', async () => world(async ({ db, deps, texting, posts, clock, agree }) => {
  const denied = Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 });
  const hours = createTextHoursHandler({ getDb: () => db, requireOwner: async request => { if (!request.headers.get('x-owner')) throw denied; } });
  const ask = async (body, owner = true) => { const response = await hours(new Request(`${site}/api/owner/texting-hours`, { method: body ? 'POST' : 'GET', headers: owner ? { 'x-owner': '1' } : {}, ...(body ? { body: JSON.stringify(body) } : {}) })); return [response.status, await response.json()]; };
  const terms = async () => (await createTextingTermsPage(deps)(new Request(`${site}/texting-terms/`))).text();
  assert.equal((await ask(null, false))[0], 401);
  assert.equal((await ask({ opens: 7, closes: 20 }, false))[0], 401);
  assert.deepEqual(await ask(), [200, { hours: { opens: 9, closes: 20, label: '9 AM to 8 PM', timezone: 'America/Indiana/Indianapolis' } }]);
  assert.match(await terms(), /between 9 AM and 8 PM Indiana time/);
  await agree();
  const onTheWay = { ...hello, sameDay: true };
  assert.deepEqual(await texting.send({ ...onTheWay, key: 'early' }), { state: 'skipped', reason: 'outside_hours', hours: { opens: 9, closes: 20 } });
  assert.equal((await ask({ opens: 20, closes: 7 }))[0], 400);
  assert.equal((await ask({ opens: 7, closes: 21 }))[1].hours.label, '7 AM to 9 PM');
  assert.match(await terms(), /between 7 AM and 9 PM Indiana time/);
  assert.deepEqual(await texting.send({ ...onTheWay, key: 'on-time' }), { state: 'accepted' });
  clock.now = NIGHT;
  assert.deepEqual(await texting.send({ ...hello, key: 'night' }), { state: 'queued', at: '2026-12-29T12:00:00.000Z', hours: { opens: 7, closes: 21 } });
  clock.now = Date.parse('2026-12-29T12:11:00Z');
  await ask({ opens: 8, closes: 21 });
  assert.deepEqual(await texting.flush(), { on: true, sent: 0 }, 'a later first hour holds what was already waiting');
  clock.now = Date.parse('2026-12-29T13:11:00Z');
  assert.deepEqual(await texting.flush(), { on: true, sent: 1 });
  assert.equal(posts.length, 2);
}, { at: Date.parse('2026-12-28T12:30:00Z') }));

test('a waiting text whose moment passes while others go out is dropped', async () => {
  let tick = () => {};
  await world(async ({ texting, posts, clock, agree, outbox }) => {
    await agree();
    await texting.send({ ...hello, key: 'a' });
    clock.now += 1000;
    await texting.send({ ...hello, key: 'b', expiresAt: '2026-12-29T14:03:00Z' });
    clock.now = Date.parse('2026-12-29T14:02:00Z');
    tick = () => { clock.now += 120000; };
    assert.deepEqual(await texting.flush(), { on: true, sent: 1 });
    assert.equal(posts.length, 1);
    assert.deepEqual((await outbox()).map(row => [row.dedupe_key, row.state, row.reason]), [['a', 'accepted', ''], ['b', 'skipped', 'too_late']]);
  }, { at: NIGHT, answer: (form, n) => { tick(); return Response.json({ sid: `SM${n}`, status: 'queued' }, { status: 201 }); } });
});

test('a refusal is recorded with the carrier\'s code, and a lost answer is never sent again', async () => {
  await world(async ({ texting, posts, agree, outbox, logs }) => {
    await agree();
    assert.deepEqual(await texting.send(hello), { state: 'refused', reason: 'http_422' });
    assert.deepEqual(await texting.send(hello), { state: 'already' });
    assert.equal(posts.length, 1); assert.equal((await outbox())[0].error_code, '21717');
    assert.ok(logs.some(entry => entry.code === '21717')); assert.doesNotMatch(JSON.stringify(logs), /8125550123/);
  }, { answer: () => Response.json({ code: 21717, message: `From not in a campaign for ${pat}` }, { status: 422 }) });
  await world(async ({ texting, posts, agree, outbox, clock }) => {
    await agree();
    assert.deepEqual(await texting.send(hello), { state: 'unknown', reason: 'no_answer' });
    clock.now += 3600000; await texting.flush();
    assert.equal(posts.length, 1); assert.equal((await outbox())[0].state, 'unknown');
  }, { answer: () => { throw new Error('timeout'); } });
  await world(async ({ texting, agree }) => {
    await agree(); await texting.send(hello);
    assert.equal(await texting.consentState(pat), 'withdrawn', 'the carrier holds a STOP, so we do too');
  }, { answer: () => Response.json({ code: 21610 }, { status: 400 }) });
});

test('one person gets at most six texts a day', async () => world(async ({ texting, posts, agree }) => {
  await agree();
  for (let i = 0; i < 6; i++) assert.equal((await texting.send({ ...hello, key: `n${i}` })).state, 'accepted');
  assert.deepEqual(await texting.send({ ...hello, key: 'n6' }), { state: 'skipped', reason: 'person_limit' });
  assert.equal(posts.length, 6);
}));

test('SignalWire\'s report is believed only with its signature, and never steps backwards', async () => world(async ({ texting, posts, agree, outbox, deps }) => {
  const handler = createTextingHandler(deps);
  await agree(); await texting.send(hello);
  const url = posts[0].form.get('StatusCallback');
  const report = (status, { target = url, key = on.SIGNALWIRE_SIGNING_KEY, sid = 'SM1' } = {}) => {
    const body = new URLSearchParams({ MessageSid: sid, MessageStatus: status, From: on.FRONTDESK_SMS_FROM, To: pat });
    const sorted = [...body].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => k + v).join('');
    return handler(new Request(target, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-SignalWire-Signature': createHmac('sha1', key).update(target + sorted).digest('base64') }, body }));
  };
  assert.equal((await report('delivered', { key: 'wrong' })).status, 401);
  assert.equal((await outbox())[0].message_status, 'queued');
  assert.equal((await report('delivered')).status, 200);
  assert.equal((await report('sent')).status, 200);
  assert.equal((await report('failed', { sid: 'SM-other' })).status, 200);
  assert.equal((await outbox())[0].message_status, 'delivered');
  assert.equal((await handler(new Request(`${site}/api/frontdesk/texting`))).status, 401);
  assert.deepEqual(await (await handler(new Request(`${site}/api/frontdesk/texting`, { headers: { authorization: `Bearer ${on.CRON_SECRET}` } }))).json(), { on: true, sent: 0 });
}));

async function booked(fn, options) {
  return world(async w => {
    const events = new Map();
    const provider = { configured: true, calendarId: LEGACY_BOOKING_CALENDAR_ID, busy: async () => [...events.values()].map(event => ({ start: event.start.dateTime, end: event.end.dateTime })), insert: async event => { const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; }, get: async id => events.get(id), patch: async (id, changes) => { const saved = { ...events.get(id), ...changes }; events.set(id, saved); return saved; } };
    const booking = createLiveBooking({ getDb: () => w.db, env: w.deps.env, provider, now: () => w.clock.now });
    const page = createBookingPage({ getDb: () => w.db, env: w.deps.env, now: () => w.clock.now, booking, mail: async message => { w.mails.push(message); }, log: entry => w.logs.push(entry), texting: w.texting });
    const shown = await (await page(new Request(`${site}/api/book?from=2026-12-30`))).json();
    const book = body => page(new Request(`${site}/api/book`, { method: 'POST', headers: { origin: site, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID(), slotStart: shown.slots[0].start, name: 'Pat Visitor', email: 'pat@example.test', confirmed: true, ...body }) }));
    await fn({ ...w, shown, book });
  }, options);
}

test('the booking page shows the agreement, and booking never needs it', async () => booked(async ({ shown, book, texting, posts, pg }) => {
  assert.deepEqual(shown.texting, { wording: words, version: wordingVersion(words), terms: '/texting-terms/', privacy: '/texting-terms/#privacy', started: true });
  const answer = await (await book({ phone: '812-555-0123' })).json();
  assert.equal(answer.booked, true); assert.equal('text' in answer, false);
  assert.equal(await texting.consentState(pat), 'none'); assert.equal(posts.length, 0);
  assert.equal((await pg.query('SELECT text_consent FROM legacy_book_requests')).rows[0].text_consent, false);
}));

test('a ticked box is kept word for word and brings one confirmation text', async () => booked(async ({ shown, book, posts, pg }) => {
  const request = { requestId: randomUUID(), phone: '812-555-0123', textConsent: true, textVersion: shown.texting.version };
  assert.equal((await (await book(request)).json()).text, 'now');
  assert.equal((await (await book(request)).json()).booked, true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].form.get('Body'), /^Fixture Plumbing: You're booked for Wednesday, December 30 at 8:00 AM\. To change it, call \(812\) 555-0199\. Reply STOP/);
  const kept = (await pg.query('SELECT phone,state,source,wording,wording_version FROM legacy_text_consent')).rows;
  assert.deepEqual(kept, [{ phone: pat, state: 'given', source: 'book_online', wording: words, wording_version: shown.texting.version }]);
}));

test('with sending off the agreement is still kept, and the booking says nothing about a text', async () => booked(async ({ shown, book, texting, posts }) => {
  assert.equal(shown.texting.started, false);
  const answer = await (await book({ phone: '812-555-0123', textConsent: true, textVersion: shown.texting.version })).json();
  assert.equal(answer.booked, true); assert.equal('text' in answer, false);
  assert.equal(await texting.consentState(pat), 'given'); assert.equal(posts.length, 0);
}, { env: off }));

test('words the visitor did not see, or a number that cannot be texted, record no agreement', async () => booked(async ({ shown, book, texting, posts }) => {
  assert.equal((await (await book({ phone: '812-555-0123', textConsent: true, textVersion: 'older-words' })).json()).booked, true);
  assert.equal(await texting.consentState(pat), 'none');
  assert.equal((await (await book({ slotStart: shown.slots[4].start, phone: '555-0123', textConsent: true, textVersion: shown.texting.version })).json()).booked, true);
  assert.equal(posts.length, 0);
}));

test('unticking the box on a corrected booking takes that yes back', async () => booked(async ({ shown, book, texting }) => {
  const requestId = randomUUID();
  await book({ requestId, phone: '812-555-0123', textConsent: true, textVersion: shown.texting.version });
  assert.equal(await texting.consentState(pat), 'given');
  await book({ requestId, phone: '812-555-0123' });
  assert.equal(await texting.consentState(pat), 'withdrawn');
  const ticked = { requestId, phone: '812-555-0123', textConsent: true, textVersion: shown.texting.version };
  await book(ticked);
  assert.equal(await texting.consentState(pat), 'given', 'ticked again counts again');
  await texting.takeKeyword({ phone: pat, keyword: 'stop', ref: 'stop-1' });
  await book(ticked);
  assert.equal(await texting.consentState(pat), 'withdrawn', 'the same Confirm sent twice cannot undo a STOP');
}));

test('an install with no texting number shows no texting box', async () => booked(async ({ shown }) => {
  assert.equal('texting' in shown, false);
}, { env: { ...off, FRONTDESK_SMS_FROM: '' } }));

test('marking a job en route texts a customer who agreed, and tells the technician what happened', async () => {
  const run = (check, options = {}) => world(async w => {
    const sent = [];
    const jobs = createJobHandler({ getDb: () => w.db, env: w.deps.env, now: () => w.clock.now, texting: w.texting, mail: async message => { sent.push(message); return true; } });
    if (options.agreed) await w.agree();
    await jobs(new Request(`${site}/api/frontdesk/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id: 'J1', customer_name: 'Pat', customer_phone: '(812) 555-0123', assigned_to: 'Dave', photos: false }) }));
    const token = new URL(sent[0].body.match(/https:\S+token=\S+/)[0]).searchParams.get('token');
    const html = await (await jobs(new Request(`${site}/api/frontdesk/jobs`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, action: 'advance' }) }))).text();
    assert.match(html, /Status: <b>en route<\/b>/);
    await check({ ...w, html });
  }, options);
  await run(({ posts, html }) => { assert.equal(posts.length, 1); assert.match(posts[0].form.get('Body'), /^Fixture Plumbing: Dave is on the way to you now\./); assert.match(html, /A text to the customer is on its way/); }, { agreed: true });
  await run(({ posts, html }) => { assert.equal(posts.length, 0); assert.match(html, /not texted: they have not agreed to texts/); });
  await run(({ posts, html }) => { assert.equal(posts.length, 0); assert.match(html, /only between 9 AM and 8 PM/); }, { agreed: true, at: NIGHT });
  await run(({ posts, html }) => { assert.equal(posts.length, 0); assert.match(html, /Nothing is sent to the customer by this page/); assert.doesNotMatch(html, /not texted/); }, { agreed: true, env: off });
});

test('the texting terms page is each company\'s own, reads without scripts and names no other company', async () => world(async ({ deps }) => {
  const response = await createTextingTermsPage(deps)(new Request(`${site}/texting-terms/`));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.doesNotMatch(html, /<script|Legacy|Douglas|legacyai/i);
  assert.match(html, /<h1>Fixture Plumbing<\/h1>/); assert.ok(html.includes(words)); assert.match(html, /tel:\+18125550199/);
  for (const part of [/Reply STOP/, /HELP/, /frequency varies/i, /data rates may apply/i, /do not sell or share your mobile number/i, /id="privacy"/]) assert.match(html, part);
  const missing = await createTextingTermsPage({ ...deps, env: { ...on, TENANT_SLUG: 'nobody' } })(new Request(`${site}/texting-terms/`));
  assert.equal(missing.status, 503); assert.doesNotMatch(await missing.text(), /Fixture|Legacy/);
}));

test('the page is served at /texting-terms/, the hourly run is scheduled, and the box starts empty', () => {
  const config = JSON.parse(readFileSync('vercel.json', 'utf8'));
  for (const source of ['/texting-terms', '/texting-terms/']) assert.equal(config.rewrites.find(rule => rule.source === source)?.destination, '/api/texting-terms');
  // Once an hour, because the owner picks the hours, in the mailbox check's own minute.
  assert.deepEqual(config.crons.filter(cron => cron.path === '/api/frontdesk/texting').map(cron => cron.schedule), ['11 * * * *']);
  const html = readFileSync('dist/book/index.html', 'utf8');
  const box = html.match(/<input id="text-ok"[^>]*>/)[0];
  assert.doesNotMatch(box, /checked|required/);
  assert.ok(html.indexOf('id="phone"') < html.indexOf('id="text-ok"') && html.indexOf('id="text-ok"') < html.indexOf('id="need"'), 'the box sits by the phone number');
});
