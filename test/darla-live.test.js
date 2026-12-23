import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConciergeFetch, urgentTransfer, e164 } from '../lib/receptionist-concierge.js';
import { darlaModel, DARLA_DEFAULT_MODEL } from '../lib/darla-owner-agent.js';

const secret = 'w'.repeat(40);
const env = { VERCEL_ENV: 'production', DARLA_LIVE_AGENT_ENABLED: 'true', RECEPTIONIST_WEBHOOK_SECRET: secret, RECEPTIONIST_SESSION_SECRET: 's'.repeat(40) };
const auth = 'Basic ' + Buffer.from(`receptionist:${secret}`).toString('base64');
const call = (fetcher, from, id = '11111111-1111-4111-8111-111111111111', origin = 'https://legacyai.space') => fetcher(new Request(`${origin}/api/receptionist-agent`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: auth },
  body: JSON.stringify({ call: { call_id: id, from } }),
}));
const build = (overrides = {}) => createConciergeFetch({ env: { ...env, ...overrides }, getStore: () => ({}), booking: { configured: false }, authDiagnostic: () => {} });

test('the SignalWire SDK is pinned at 3.18.2', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(pkg.dependencies['@signalwire/sdk'], '3.18.2');
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));
  assert.equal(lock.packages['node_modules/@signalwire/sdk'].version, '3.18.2');
});

test('the live line stays off in production until DARLA_LIVE_AGENT_ENABLED is true', async () => {
  for (const flag of [undefined, 'false', 'TRUE']) {
    const response = await call(build({ DARLA_LIVE_AGENT_ENABLED: flag }), '+13175550100');
    assert.equal(response.status, 503);
  }
  // A preview never answers as legacyai.space, and production answers only on its own origin.
  assert.equal((await call(build({ VERCEL_ENV: 'preview', RECEPTIONIST_SIGNALWIRE_ENABLED: 'true', RECEPTIONIST_PREVIEW_ORIGIN: 'https://legacyai.space' }), '+13175550100')).status, 503);
  assert.equal((await call(build(), '+13175550100', undefined, 'https://evil.example')).status, 503);
});

test('a caller gets Darla on a named model that does not retire on 2026-12-11, with the call report wired', async () => {
  const response = await call(build(), '+13175550100');
  assert.equal(response.status, 200);
  const document = await response.json();
  const verbs = document.sections.main.map(verb => Object.keys(verb)[0]);
  assert.deepEqual(verbs, ['answer', 'record_call', 'ai'], 'every caller is recorded, as the live script does; no owner prompt for other callers');
  const ai = document.sections.main.find(verb => verb.ai).ai;
  assert.equal(ai.params.ai_model, DARLA_DEFAULT_MODEL);
  assert.doesNotMatch(ai.params.ai_model, /^gpt-5-(mini|nano)/);
  assert.match(ai.params.static_greeting, /Darla/);
  assert.deepEqual(ai.SWAIG.functions.map(f => f.function).sort(), ['book_appointment', 'check_availability', 'emergency_transfer', 'save_request', 'search_legacy_ai_knowledge'], 'the empty directions tool is gone (audit P4); the urgent transfer matches the live script');
  const save = ai.SWAIG.functions.find(f => f.function === 'save_request');
  assert.deepEqual(save.parameters.required, ['name', 'email', 'request', 'approved']);
  const report = new URL(ai.post_prompt_url);
  assert.equal(report.origin, 'https://legacyai.space');
  assert.equal(report.pathname, '/api/frontdesk/message');
  assert.equal(decodeURIComponent(report.password), secret);
  assert.ok(ai.post_prompt);
});

test('the owner mobile gets a keypad-only PIN step that hands digits to the server PIN check', async () => {
  const document = await (await call(build(), '+18123405761', '11111111-1111-4111-8111-111111111113')).json();
  const verbs = document.sections.main.map(verb => Object.keys(verb)[0]);
  assert.deepEqual(verbs, ['answer', 'prompt', 'switch', 'unset', 'record_call', 'ai']);
  const prompt = document.sections.main.find(verb => verb.prompt).prompt;
  for (const key of Object.keys(prompt)) assert.doesNotMatch(key, /^speech/, 'no speech settings, so keypad digits are never transcribed');
  assert.equal(prompt.max_digits, 12);
  const step = document.sections.main.find(verb => verb.switch).switch;
  // Only a PIN ended with # is submitted; * (even after partial digits), a timeout or silence goes to the receptionist.
  assert.equal(step.variable, 'prompt_digit_terminator');
  assert.deepEqual(Object.keys(step.case), ['#']);
  assert.equal(step.default, undefined);
  assert.equal(prompt.terminators, '#*');
  const dest = new URL(step.case['#'][0].transfer.dest);
  assert.equal(dest.origin, 'https://legacyai.space');
  assert.equal(dest.pathname, '/api/frontdesk/owner');
  assert.equal(decodeURIComponent(dest.password), secret);
  // The model never sees the digits: they are cleared before the receptionist starts.
  assert.deepEqual(document.sections.main.find(verb => verb.unset).unset, ['prompt_value', 'prompt_value_raw']);
});

test('DARLA_AI_MODEL may name another model; anything malformed keeps the default', () => {
  assert.equal(darlaModel({}), 'gpt-5.4-mini', 'no shutdown announced, unlike gpt-4o-mini (2027-01-14)');
  assert.equal(darlaModel({ DARLA_AI_MODEL: 'gpt-6-luna' }), 'gpt-6-luna');
  assert.equal(darlaModel({ DARLA_AI_MODEL: 'gpt-6-luna@azure-openai' }), 'gpt-6-luna@azure-openai');
  assert.equal(darlaModel({ DARLA_AI_MODEL: 'x"; drop' }), 'gpt-5.4-mini');
});

test('a changed owner mobile in the company record moves the keypad door on a warm instance', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const pg = new PGlite(); const db = drizzle(pg);
  const record = { company: { name: 'Legacy AI' }, owner: { signInEmail: 'owner@legacyai.space', notificationEmails: [], mobile: '+18125550101' }, receptionist: { enabled: true } };
  try {
    await pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz DEFAULT now(), platform jsonb)`);
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ('legacy','{}'::jsonb,'ready',$1::jsonb)`, [JSON.stringify(record)]);
    const fetcher = createConciergeFetch({ env: { ...env, TENANT_SLUG: 'legacy' }, getStore: () => ({}), getDb: () => db, booking: { configured: false }, authDiagnostic: () => {} });
    const verbs = async (from, id) => (await (await call(fetcher, from, id)).json()).sections.main.map(verb => Object.keys(verb)[0]);
    assert.ok((await verbs('+18125550101', '11111111-1111-4111-8111-111111111121')).includes('prompt'));
    await pg.query(`UPDATE legacy_tenants SET platform=jsonb_set(platform,'{owner,mobile}','"+18125550202"') WHERE slug='legacy'`);
    assert.ok((await verbs('+18125550202', '11111111-1111-4111-8111-111111111122')).includes('prompt'), 'the new mobile hears the PIN step');
    assert.ok(!(await verbs('+18125550101', '11111111-1111-4111-8111-111111111123')).includes('prompt'), 'the old mobile no longer does');
  } finally { await pg.close(); }
});

test('an urgent caller can be put through to the owner mobile, and comes back to Darla if he does not pick up', async () => {
  assert.equal(e164('(812) 412-3454'), '+18124123454');
  assert.equal(e164('18124123454'), '+18124123454');
  assert.equal(e164('412-3454'), '');
  const result = urgentTransfer('+18123405761', '+18124123454', 'Douglas').toDict();
  assert.match(result.response, /connect you to Douglas/);
  assert.match(result.response, /urgent message/);
  const action = result.action[0];
  assert.equal(action.transfer, 'false', 'a missed connect returns the caller to Darla rather than ending the call');
  const connect = action.SWML.sections.main[0].connect;
  assert.equal(connect.to, '+18123405761');
  assert.equal(connect.from, '+18124123454');
  assert.equal(connect.timeout, 15);
  const document = await (await call(build(), '+13175550100', '11111111-1111-4111-8111-111111111119')).json();
  const ai = document.sections.main.find(verb => verb.ai).ai;
  const fn = ai.SWAIG.functions.find(f => f.function === 'emergency_transfer');
  assert.deepEqual(fn.parameters.required, ['summary']);
  assert.match(fn.description, /after they agree/);
  assert.match(JSON.stringify(ai.prompt), /Never use it for routine calls/);
  // What the live dashboard script told her, carried over (read 2026-12-20).
  for (const line of [/Never end the call yourself\. The caller hangs up, not you\./, /Legacy AI LLC/, /business consultations do not require a street address/, /Do not issue invoices, charge, promise a warranty/, /never ask for, repeat, or accept a spoken PIN/, /do not promise a resolution deadline/, /do not try the transfer again on this call/]) assert.match(ai.prompt.text, line);
  const record = document.sections.main.find(verb => verb.record_call).record_call;
  assert.deepEqual(record, { format: 'mp3', stereo: true, beep: true, max_length: 1200 }, 'recorded with a beep, up to the 20-minute call limit');
});

test('SignalWire reaches her with a percent-encoded password, as it sends one from a webhook URL', async () => {
  // The live secret holds % and ?, so its webhook URL carries %25 and %3F, and
  // SignalWire puts that encoded text into the Basic header unchanged (2026-12-22).
  const tricky = 'Ab%cD?ef'.repeat(5);
  const fetcher = build({ RECEPTIONIST_WEBHOOK_SECRET: tricky });
  const header = value => 'Basic ' + Buffer.from(`receptionist:${value}`).toString('base64');
  const post = (path, authorization, body) => fetcher(new Request(`https://legacyai.space${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: JSON.stringify(body) }));
  const answered = await post('/api/receptionist-agent', header(encodeURIComponent(tricky)), { call: { call_id: '22222222-2222-4222-8222-222222222222', from: '+13175550100' } });
  assert.equal(answered.status, 200);
  assert.ok((await answered.json()).sections.main.some(verb => verb.ai));
  assert.equal((await post('/api/receptionist-agent', header(tricky), { call: { call_id: '33333333-3333-4333-8333-333333333333', from: '+13175550100' } })).status, 200);
  assert.equal((await post('/api/receptionist-agent', header(encodeURIComponent(tricky + 'x')), { call: { call_id: '44444444-4444-4444-8444-444444444444' } })).status, 401);
  // Her tool calls go through the same check.
  assert.notEqual((await post('/api/receptionist-agent/swaig', header(encodeURIComponent(tricky)), { function: 'check_time', call_id: '22222222-2222-4222-8222-222222222222', argument: { parsed: [{}] } })).status, 401);
});
