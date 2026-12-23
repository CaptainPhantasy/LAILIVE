import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createConciergeFetch } from '../lib/receptionist-concierge.js';
import { ownerModeSwml, trustedOwnerNumbers } from '../lib/darla-owner-agent.js';
import { readSummary } from '../lib/frontdesk.js';
import { createLiveBooking, createLiveBookingHandler, DEFAULT_SCHEDULE } from '../lib/booking-live.js';
import { LEGACY_BOOKING_CALENDAR_ID } from '../lib/booking-live-provider.js';
import { parseBookingHours, describeBookingHours } from '../lib/booking-hours.js';

// Darla on AgentBase: the audit bundle (P1-P5, P8, P9, P11) and the phone-side
// rigid fixes 5-11, all reached only through the code-built line
// (DARLA_LIVE_AGENT_ENABLED). Network-free: no call, text or email.

process.env.SWML_ALLOWED_HOSTS = '*';
const secret = 'w'.repeat(40);
const env = { VERCEL_ENV: 'production', DARLA_LIVE_AGENT_ENABLED: 'true', RECEPTIONIST_WEBHOOK_SECRET: secret, RECEPTIONIST_SESSION_SECRET: 's'.repeat(40) };
const auth = 'Basic ' + Buffer.from(`receptionist:${secret}`).toString('base64');
async function swmlFor(from, extraEnv = {}) {
  const fetcher = createConciergeFetch({ env: { ...env, ...extraEnv }, getStore: () => ({}), booking: { configured: false }, authDiagnostic: () => {}, callerHistory: async () => '' });
  const response = await fetcher(new Request('https://legacyai.space/api/receptionist-agent', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ call: { call_id: '11111111-1111-4111-8111-111111111111', from } }) }));
  assert.equal(response.status, 200);
  return response.json();
}
const aiOf = document => document.sections.main.find(verb => verb.ai).ai;
const fn = (ai, name) => ai.SWAIG.functions.find(item => item.function === name);

test('P1, P8, P9: platform turn timing, the greeting cannot be talked over, Indianapolis time', async () => {
  const { params, global_data: data } = aiOf(await swmlFor('+13175550100'));
  for (const key of ['end_of_speech_timeout', 'wait_for_user', 'ai_volume']) assert.equal(params[key], undefined, `${key} is left to SignalWire's default`);
  assert.equal(params.static_greeting_no_barge, true);
  assert.equal(params.local_tz, 'America/Indiana/Indianapolis');
  assert.equal(data.venue_name, undefined, 'no prefab global data');
});

test('P2: short English and Spanish fillers while each tool runs', async () => {
  const ai = aiOf(await swmlFor('+13175550100'));
  for (const name of ['check_availability', 'book_appointment', 'save_request']) {
    assert.ok(fn(ai, name).fillers['en-US'].length >= 1, name);
    assert.ok(fn(ai, name).fillers['es-US'].length >= 1, name);
  }
});

test('P3, P4: availability asks only for a date; no empty directions tool', async () => {
  const ai = aiOf(await swmlFor('+13175550100'));
  assert.deepEqual(Object.keys(fn(ai, 'check_availability').parameters.properties), ['fromDate']);
  assert.equal(fn(ai, 'get_directions'), undefined);
  assert.deepEqual(ai.SWAIG.native_functions, ['check_time']);
});

test('P11: the call report is structured, and a plain summary still reads as before', () => {
  const report = readSummary({ raw: '{"summary":"Pat called about a website.","name":"Pat","callback_number":"(317) 555-0100","email":"","need":"A new site","urgency":"soon","saved":true,"booked":false}' });
  assert.equal(report, 'Pat called about a website.\n\nName: Pat\nCallback: (317) 555-0100\nNeeds: A new site\nUrgency: soon\nSaved to the owner inbox: yes');
  assert.equal(readSummary({ parsed: [{ summary: 'Short call.', booked: true }] }), 'Short call.\n\nAppointment booked: yes');
  assert.equal(readSummary({ raw: '```json\n{"summary":"Fenced."}\n```' }), 'Fenced.');
  assert.equal(readSummary({ raw: 'Caller asked about hours.' }), 'Caller asked about hours.', 'the dashboard script\'s plain summary is unchanged');
  assert.equal(readSummary({ raw: '{"not":"a report"}' }), '{"not":"a report"}');
  const prompt = readFileSync(new URL('../tenants/legacy-ai/agent/prompts/6-call-summary.md', import.meta.url), 'utf8');
  for (const key of ['summary', 'name', 'callback_number', 'email', 'need', 'urgency', 'saved', 'booked']) assert.match(prompt, new RegExp(`"${key}"`));
});

test('the booking confirmation check accepts an email or a callback number', async () => {
  const ai = aiOf(await swmlFor('+13175550100'));
  const [gate] = fn(ai, 'book_appointment').gates;
  assert.match(gate.question, /an email or a callback number/);
  assert.match(gate.on_fail.response, /email or callback number/);
});

test('rigid 7, 8, 9: her same-day line stands, "30-minute call" is back, one-sentence notice and a call-back request counts as yes', async () => {
  const ai = aiOf(await swmlFor('+13175550100'));
  assert.doesNotMatch(ai.prompt.text, /Do not promise a reply time/);
  assert.match(ai.prompt.text, /You'll hear back from us same day/);
  assert.match(ai.prompt.text, /offer the 30-minute call with Douglas/);
  assert.match(ai.prompt.text, /30-minute call about what's broken/);
  assert.match(ai.prompt.text, /tell them, in one sentence: I'll pass your name, email and request along so Legacy AI can get back to you\./);
  assert.match(ai.prompt.text, /A caller who asked for a call back, or for Douglas to follow up, has said yes/);
  assert.match(fn(ai, 'save_request').gates[0].question, /ask for, or clearly agree to/);
});

test('rigid 6: a trusted number gets the owner keypad, still behind the PIN; nothing changes while the switch is off', async () => {
  const trusted = { OWNER_TRUSTED_NUMBERS: '+13175550177, not-a-number' };
  assert.deepEqual(trustedOwnerNumbers({ ...env, ...trusted }), ['+13175550177']);
  assert.deepEqual(trustedOwnerNumbers({ ...trusted }), [], 'off until DARLA_LIVE_AGENT_ENABLED');
  const verbs = (await swmlFor('+13175550177', trusted)).sections.main.map(verb => Object.keys(verb)[0]);
  assert.deepEqual(verbs, ['answer', 'prompt', 'switch', 'unset', 'record_call', 'ai']);
  const stranger = (await swmlFor('+13175550178', trusted)).sections.main.map(verb => Object.keys(verb)[0]);
  assert.deepEqual(stranger, ['answer', 'record_call', 'ai']);
  const source = readFileSync(new URL('../lib/owner-documents.js', import.meta.url), 'utf8');
  assert.match(source, /const ownerNumbers = \[owner\.mobile, \.\.\.trustedOwnerNumbers\(env\)\]/, 'the server PIN check accepts the same numbers');
});

test('rigid 5: owner mode takes several dictations and answers quick questions once the switch is on', () => {
  const options = { webhookUrl: 'https://legacyai.space/api/frontdesk/owner?session=x', kinds: ['field_report', 'quote', 'invoice', 'letter', 'board_request'], fieldsSchema: { type: 'object' } };
  const text = swml => JSON.stringify(swml);
  const before = ownerModeSwml({ ...options, env: {} });
  assert.match(text(before), /Call save_owner_draft once, only after he confirms/);
  assert.match(text(before), /captured for review, not answered on the call/);
  assert.equal(before.sections.main[1].record_call.max_length, 360, 'unchanged while the switch is off');
  const after = ownerModeSwml({ ...options, env: { DARLA_LIVE_AGENT_ENABLED: 'true' } });
  assert.match(text(after), /He may dictate several on one call/);
  assert.match(text(after), /answer it on the call from what you know/);
  assert.match(text(after), /writes its memo and emails it to Douglas/);
  assert.equal(after.sections.main[1].record_call.max_length, 1800);
});

test('rigid 11: stated hours become the booking schedule; anything else pauses booking', () => {
  assert.deepEqual(parseBookingHours('Monday–Friday, 8am–5pm Indiana time'), { days: [1, 2, 3, 4, 5], start: 480, end: 1020 });
  assert.deepEqual(parseBookingHours('Tue-Thu 8-5'), { days: [2, 3, 4], start: 480, end: 1020 });
  assert.deepEqual(parseBookingHours('Weekdays 9:30am–4pm'), { days: [1, 2, 3, 4, 5], start: 570, end: 960 });
  assert.deepEqual(parseBookingHours('Mon-Fri 1-5pm'), { days: [1, 2, 3, 4, 5], start: 780, end: 1020 });
  for (const text of ['By appointment', 'Mon-Fri 5pm-8am', 'Mon-Fri 9am-9:30am', '', 'Monday–Friday, 8am–5pm, closed noon–1pm', 'Monday–Friday, 8am–5pm; Friday 8am–noon']) assert.equal(parseBookingHours(text), null, text);
  for (const text of ['Monday–Friday, 8am–5pm Indiana time', 'Mon-Fri 8am-5pm ET', 'Mon-Fri 8am-5pm (Eastern time).']) assert.deepEqual(parseBookingHours(text), { days: [1, 2, 3, 4, 5], start: 480, end: 1020 }, text);
  assert.equal(describeBookingHours({ days: [1, 2, 3, 4, 5], start: 450, end: 990 }), 'Monday–Friday, 7:30am–4:30pm');
});

const time = Date.parse('2026-10-17T19:00:00Z');
function fakeProvider() {
  const events = new Map();
  const provider = { configured: true, calendarId: LEGACY_BOOKING_CALENDAR_ID, calls: [], busy: async () => [],
    insert: async event => { provider.calls.push(event); const saved = { ...event, kind: 'calendar#event', status: 'confirmed' }; events.set(event.id, saved); return saved; },
    get: async id => events.get(id) };
  return provider;
}

test('rigid 10: 8am-5pm slots, a callback number without an email books, and the shared webhook keeps its old rules', async () => {
  const pg = new PGlite(), db = drizzle(pg), provider = fakeProvider();
  const booking = createLiveBooking({ getDb: () => db, provider, now: () => time });
  try {
    const schedule = parseBookingHours('Monday–Friday, 8am–5pm Indiana time');
    const day = await booking.availability({ fromDate: '2026-10-19', days: 1 }, { schedule });
    // Indianapolis is UTC-4 on 2026-10-19: 8:00 local is 12:00Z, the last start 16:00 local is 20:00Z.
    assert.equal(day.slots[0].start, '2026-10-19T12:00:00.000Z');
    assert.equal(day.slots.at(-1).start, '2026-10-19T20:00:00.000Z');
    assert.equal(day.slots.length, 17);
    const old = await booking.availability({ fromDate: '2026-10-19', days: 1 });
    assert.deepEqual([old.slots[0].start, old.slots.at(-1).start], ['2026-10-19T16:00:00.000Z', '2026-10-19T19:00:00.000Z'], 'default window unchanged');
    assert.deepEqual(DEFAULT_SCHEDULE, { days: [1, 2, 3, 4, 5], start: 720, end: 960 });
    // Opening at 8:15 offers 8:30 first: starts stay on the hour or half hour.
    const quarter = await booking.availability({ fromDate: '2026-10-19', days: 1 }, { schedule: parseBookingHours('Mon-Fri 8:15am-5pm') });
    assert.equal(quarter.slots[0].start, '2026-10-19T12:30:00.000Z');

    const phoneOnly = { slotStart: '2026-10-19T12:00:00Z', name: 'Pat Caller', phone: '(317) 555-0100', approved: true, requestId: 'darla:call-1:a' };
    const refused = await booking.reserve(phoneOnly, { schedule });
    assert.equal(refused.booked, false, 'without allowPhoneOnly a phone number alone is not enough');
    const booked = await booking.reserve(phoneOnly, { schedule, allowPhoneOnly: true });
    assert.equal(booked.booked, true);
    assert.equal(booked.invitationRequested, false);
    assert.match(booked.response, /No email invitation was sent/);
    assert.deepEqual(provider.calls[0].attendees, []);
    assert.match(provider.calls[0].description, /Callback: \(317\) 555-0100/);
    assert.equal((await booking.reserve(phoneOnly, { schedule, allowPhoneOnly: true })).replay, true, 'a replay with no attendee verifies too');
    assert.equal((await booking.reserve({ ...phoneOnly, slotStart: '2026-10-19T12:00:00Z', requestId: 'darla:call-2:b' })).booked, false, '8am is outside the default window');

    // The webhook any other caller uses can't widen the window or drop the email through its arguments.
    const handler = createLiveBookingHandler({ booking, env: { RECEPTIONIST_WEBHOOK_SECRET: secret } });
    const response = await handler(new Request('https://legacyai.space/api/frontdesk/booking', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`frontdesk:${secret}`).toString('base64') }, body: JSON.stringify({ function: 'book_appointment', call_id: 'call-3', argument: { parsed: [{ ...phoneOnly, slotStart: '2026-10-19T13:00:00Z', schedule, allowPhoneOnly: true }] } }) }));
    assert.equal(JSON.parse((await response.json()).response).booked, false);
  } finally { await pg.close(); }
});

test('rigid 5: a Board question dictated on the owner line gets its memo by email with no second step', async () => {
  const { createOwnerDocumentHandler } = await import('../lib/owner-documents.js');
  const { scryptSync } = await import('node:crypto');
  const salt = '0123456789abcdef0123456789abcdef';
  const ownerEnv = { DARLA_LIVE_AGENT_ENABLED: 'true', RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_OWNER_PIN_HASH: `${salt}:${scryptSync('123456', salt, 32).toString('hex')}`, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }; // steward:allow
  const post = (payload, url = 'https://legacyai.space/api/frontdesk/owner', secretHeader = true) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secretHeader ? { 'x-frontdesk-secret': 'test-webhook' } : {}) }, body: JSON.stringify(payload) });
  const pg = new PGlite(), db = drizzle(pg), sent = [], pending = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env: ownerEnv, mail: async value => sent.push(value), generateBoard: async () => 'Recommendation: hire in spring.', background: work => pending.push(work) });
  try {
    const verified = await (await handlers.owner(post({ call: { call_id: 'call-board-2', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const saved = await (await handlers.owner(post({ call_id: 'call-board-2', arguments: { kind: 'board_request', title: 'Second technician', content: 'Should I hire a second technician before spring?' } }, tool.web_hook_url, false))).json();
    assert.match(saved.response, /The Board is answering it now/);
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    const memos = sent.filter(mail => mail.subject === 'Board memo: Second technician');
    assert.ok(memos.length >= 1 && memos.every(mail => /Recommendation: hire in spring/.test(mail.body)));
    // A document that isn't a Board question starts nothing in the background.
    await handlers.owner(post({ call_id: 'call-board-2', arguments: { kind: 'field_report', title: 'Report', content: 'Inspected the line. No damage observed.' } }, tool.web_hook_url, false));
    assert.equal(pending.length, 1);
  } finally { await pg.close(); }
});
