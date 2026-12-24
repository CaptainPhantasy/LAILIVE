import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isPractice } from '../lib/practice.js';
import { createAppGateway } from '../lib/gateway.js';
import { createBookingCalendarProvider } from '../lib/booking-live-provider.js';
import { catalog, consent } from '../lib/concierge/contracts.js';
import { noticeVersion } from '../lib/concierge/identifiers.js';

// The practice copy, run whole, given every live key it could be given by mistake. The
// "live records" are a trap on this computer that counts who knocks.
async function copy(t) {
  const knocks = [], trap = net.createServer(socket => { knocks.push(socket.remotePort); socket.destroy(); });
  await new Promise(resolve => trap.listen(0, '127.0.0.1', resolve));
  const live = `postgres://live:live@127.0.0.1:${trap.address().port}/live`;
  const child = spawn(process.execPath, ['scripts/practice-copy.mjs'], { env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', DATABASE_URL: live, POSTGRES_URL: live, RESEND_API_KEY: 're_live', OWNER_NOTIFY_WEBHOOK_URL: 'https://hooks.example/live', AI_GATEWAY_API_KEY: 'live', VERCEL_OIDC_TOKEN: 'live', STRIPE_SECRET_KEY: 'sk_live_x', SIGNALWIRE_API_TOKEN: 'live', SIGNALWIRE_PROJECT_ID: '2f9ce47f-c556-4cf2-803c-2b1525b35b34', SIGNALWIRE_SPACE_HOST: 'legacyai.signalwire.com', SIGNALWIRE_RECEPTIONIST_ADDRESS_ID: 'ff610195-c5b4-44f8-ae1e-9cf4e0d77e54', RECEPTIONIST_SIGNALWIRE_ENABLED: 'true', FRONTDESK_SMS_FROM: '+18124123454', FRONTDESK_CUSTOMER_SMS_ENABLED: 'true', TEXTING_REGISTRATION_APPROVED: 'true', BOOKING_ZAPIER_MCP_URL: 'https://mcp.zapier.com/api/mcp/live', BOOKING_ZAPIER_GET_TOOL: 'google_get', BOOKING_ZAPIER_WRITE_TOOL: 'google_write', BOOKING_CALENDAR_ID: 'live@example.test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { child.kill(); await new Promise(resolve => trap.close(resolve)); });
  let said = '';
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`did not start: ${said}`)), 60000);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { said += chunk; const found = said.match(/Practice copy: (http:\S+)/); if (found) { clearTimeout(timer); resolve(found[1]); } });
    child.on('exit', code => reject(new Error(`stopped with ${code}: ${said}`)));
  });
  const post = (path, body, headers = {}) => fetch(`${address}${path}`, { method: 'POST', headers: { origin: address, 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { address, knocks, post, get: path => fetch(`${address}${path}`, { redirect: 'manual' }), said: () => said };
}
const ok = async (response, status = 200) => { const text = await response.text(); assert.equal(response.status, status, text.slice(0, 400)); try { return JSON.parse(text); } catch { return text; } };

test('every page opens and every form sends on the practice copy, and nothing reaches the live records, mail, phone, calendar, payments or AI', { timeout: 180000 }, async t => {
  const { address, knocks, post, get, said } = await copy(t);
  for (const page of ['/', '/intake/', '/solutions/', '/board/', '/deal/', '/book/', '/areas/', '/reviews/', '/receptionist/', '/voice-report/', '/contact-health/', '/missed-call/', '/privacy/', '/blog/', '/texting-terms/', '/robots.txt', '/sitemap.xml']) await ok(await get(page));

  // The inquiry forms (Intake, the Board's contact step and every "send this" dialog).
  const shown = await ok(await get('/api/concierge/catalog'));
  assert.deepEqual(shown.capabilities, { chat: true, inquiries: true });
  const inquiry = { name: 'Practice Person', email: 'practice@example.com', company: 'Practice Co', message: 'A made-up inquiry from the practice copy.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } }, key = randomUUID();
  const sent = await ok(await post('/api/inquiries', inquiry, { 'idempotency-key': key }), 201);
  assert.equal((await ok(await post('/api/inquiries', inquiry, { 'idempotency-key': key }))).id, sent.id);
  await ok(await post('/api/inquiries', { ...inquiry, approval: undefined }, { 'idempotency-key': randomUUID() }), 400);

  const visitor = { visitorId: randomUUID(), page: '/intake/', fieldName: 'cg-email', value: 'practice@example.com', noticeVersion, signals: { collection: 'notice-shown', inquiryReply: false, marketing: false } };
  assert.deepEqual(await ok(await post('/api/visitor', visitor)), { saved: true });
  assert.match((await ok(await post('/api/concierge', { messages: [{ role: 'user', content: 'What do you do?' }], serviceIds: [] }))).reply, /practice copy/);

  // The website chat: a question, a visit, a message.
  const chat = async content => (await ok(await post('/api/closer', { session: 'practice-0001', messages: [{ role: 'user', content }] }))).reply;
  assert.equal((await ok(await get('/api/closer'))).bookingOn, true);
  assert.match(await chat('Can someone visit?'), /Made-up open times: /);
  assert.match(await chat('Please write to practice@example.com about a new website'), /Nobody was emailed/);

  // Book Online: the times, the texting box, the booking, the same Confirm twice, a taken time.
  const times = await ok(await get('/api/book'));
  assert.equal(times.bookingOn, true); assert.match(times.texting.wording, /I agree to receive appointment and service texts from Legacy AI/);
  const booking = { requestId: randomUUID(), slotStart: times.slots[0].start, name: 'Practice Person', email: 'practice@example.com', phone: '812-555-0123', need: 'A made-up visit', textConsent: true, textVersion: times.texting.version, confirmed: true };
  assert.equal((await ok(await post('/api/book', booking))).booked, true);
  assert.equal((await ok(await post('/api/book', booking))).booked, true);
  await ok(await post('/api/book', { ...booking, requestId: randomUUID(), email: 'other@example.com' }), 409);

  // The Board needs an inquiry; one made on another server is stood in for.
  assert.match(await ok(await post('/api/board', { question: 'Should I hire a helper?' }, { 'x-legacy-inquiry': sent.id })), /You asked: Should I hire a helper\?/);
  assert.match(await ok(await post('/api/board', { question: 'Should I raise my prices?' }, { 'x-legacy-inquiry': randomUUID() })), /practice copy/);
  await ok(await post('/api/board', { question: 'Should I hire a helper?' }), 403);

  // The voice report and its PDF.
  const note = 'We replaced the kitchen drain line today and tested it twice with no leaks.';
  const { report } = await ok(await post('/api/voice-report', { transcript: note }));
  assert.equal(report.sections[0].content, note);
  const pdf = await post('/api/voice-report-pdf', { title: 'Practice report', customer: '', location: '', jobDate: '', preparedBy: '', sections: [{ kind: 'summary', content: note }] });
  assert.equal(pdf.status, 200); assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

  await ok(await get('/api/receptionist-session'), 404);
  assert.match(await ok(await get('/api/frontdesk/document?token=x'), 410), /This link has ended/);
  assert.equal((await ok(await get('/api/version'))).platform, 'Legacy AI website');
  assert.match(await ok(await get('/owner'), 503), /This page has moved/);
  await ok(await get('/not-a-page'), 404);

  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(await ok(await get('/__practice/outside')), [], 'nothing even tried to leave');
  assert.equal(knocks.length, 0, 'the live records were never knocked on');
  assert.doesNotMatch(said(), /\[practice\]/, said());
  assert.ok(address.startsWith('http://127.0.0.1:'));
});

test('it is practice when asked for, and on every deployment that is not the live one', () => {
  assert.equal(isPractice({}), false);
  assert.equal(isPractice({ VERCEL_ENV: 'production' }), false);
  assert.equal(isPractice({ VERCEL_ENV: 'preview', DATABASE_URL: 'postgres://live' }), true);
  assert.equal(isPractice({ VERCEL_ENV: 'development' }), true);
  assert.equal(isPractice({ VERCEL_ENV: 'production', SITE_PRACTICE: 'true' }), true);
});

test('in practice no model and no real calendar can be reached, and the records\' address is never read', async () => {
  const env = { SITE_PRACTICE: 'true', AI_GATEWAY_API_KEY: 'live', BOOKING_ZAPIER_MCP_URL: 'https://mcp.zapier.com/api/mcp/live' };
  assert.throws(() => createAppGateway(env)('any/model'), /made-up answers/);
  const calendar = createBookingCalendarProvider({ env, fetcher: () => assert.fail('the real calendar was called') });
  assert.deepEqual(await calendar.busy('2026-12-30T12:00:00Z', '2026-12-30T20:00:00Z'), []);
  const source = readFileSync('lib/concierge/database.js', 'utf8');
  assert.ok(source.indexOf('if (practice) return practice.practiceStore') < source.indexOf('process.env.DATABASE_URL'), 'the practice answer comes before the address is looked at');
});
