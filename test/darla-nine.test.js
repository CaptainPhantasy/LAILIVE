import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createConciergeFetch, createLegacyConciergeAgent, FEATURES_OFF } from '../lib/receptionist-concierge.js';
import { loadAgentProfile, buildAgentProfile, agentProfileSchema, fillTemplate, PROFILES } from '../lib/agent-profile.js';
import { lastCallSummary, spokenNumber } from '../lib/caller-history.js';
import { createAppGateway, gatewayProviderOptions, emailFallbackModels, tenantReportingHeaders, EMAIL_FALLBACK_MODELS } from '../lib/gateway.js';
import { createResearchBriefer } from '../lib/research-briefer.js';
import template from '../tenants/_template/agent/agent.config.js';

// Darla's nine upgrades (2026-12-03) and her tenant profile folder.
// Network-free: no call, text or email is made, and no model is reached.

process.env.SWML_ALLOWED_HOSTS = '*';
const secret = 'w'.repeat(40);
const env = { VERCEL_ENV: 'production', DARLA_LIVE_AGENT_ENABLED: 'true', RECEPTIONIST_WEBHOOK_SECRET: secret, RECEPTIONIST_SESSION_SECRET: 's'.repeat(40) };
const auth = 'Basic ' + Buffer.from(`receptionist:${secret}`).toString('base64');
const CALL_ID = '11111111-1111-4111-8111-111111111111';

// Render what SignalWire receives for a normal caller and for the owner mobile,
// with per-call tokens and URL credentials removed so two renders compare.
async function render(options = {}) {
  const fetcher = createConciergeFetch({ env, getStore: () => ({}), booking: { configured: false }, authDiagnostic: () => {}, ...options });
  const out = {};
  for (const [label, from] of [['caller', '+13175550100'], ['owner', '+18123405761']]) {
    const response = await fetcher(new Request('https://legacyai.space/api/receptionist-agent', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ call: { call_id: CALL_ID, from } }) }));
    assert.equal(response.status, 200);
    const text = (await response.text())
      .replace(/"meta_data_token":"[^"]+"/g, '"meta_data_token":"TOKEN"')
      .replace(/__token=[^&"]+/g, '__token=TOKEN')
      .replace(/https:\/\/[A-Za-z0-9%._~-]+:[A-Za-z0-9%._~-]+@/g, 'https://');
    out[label] = JSON.parse(text);
  }
  return out;
}
const aiOf = document => document.sections.main.find(verb => verb.ai).ai;
const fn = (ai, name) => ai.SWAIG.functions.find(item => item.function === name);
const before = JSON.parse(readFileSync(new URL('./fixtures/darla-swml-before-nine.json', import.meta.url), 'utf8'));
const legacy = loadAgentProfile('legacy-ai');
const featuresOff = { ...legacy, pronunciations: [], mishearings: [], callLimit: null, features: FEATURES_OFF };

test('with the nine upgrades off, Darla renders byte for byte what she rendered before the profile folder', async () => {
  // The fixture is the SWML from main at be549b6, rendered the same way.
  assert.deepEqual(await render({ profile: featuresOff, features: FEATURES_OFF }), before);
});

test('with the upgrades on, the only differences from before are the nine phone upgrades', async () => {
  const now = await render({ callerHistory: async () => '' });
  for (const label of ['caller', 'owner']) {
    const ai = aiOf(now[label]);
    // Remove exactly what the upgrades add; what is left must be the old SWML.
    const sections = ai.prompt.text.split('\n\n8 · THE CALLER');
    assert.equal(sections.length, 2, 'caller number and returning caller sections are appended at the end');
    ai.prompt.text = sections[0];
    for (const name of ['save_request', 'book_appointment']) delete fn(ai, name).gates;
    delete fn(ai, 'book_appointment').active;
    delete fn(ai, 'save_request').parameters.properties.phone;
    ai.hints = ai.hints.filter(hint => typeof hint === 'string');
    delete ai.pronounce;
    delete ai.params.hard_stop_time;
    delete ai.params.hard_stop_prompt;
    delete ai.global_data.caller_number;
    delete ai.global_data.last_call_summary;
  }
  assert.deepEqual(now, before);
});

test('1 confirmation check: save and book carry a yes/no gate; a no returns saved/booked false', async () => {
  const ai = aiOf((await render({ callerHistory: async () => '' })).caller);
  for (const [name, flag] of [['save_request', 'saved=false'], ['book_appointment', 'booked=false']]) {
    const [gate] = fn(ai, name).gates;
    assert.equal(gate.threshold, 0.8);
    assert.match(gate.question, /clearly say yes/);
    assert.match(gate.question, /`conversation`/);
    assert.ok(gate.on_fail.response.includes(flag), 'a blocked call never reads as a success');
    // Only the original gate keys: a platform with gates but without a later key refuses the function.
    assert.deepEqual(Object.keys(gate).sort(), ['id', 'on_fail', 'question', 'threshold']);
  }
});

test('2 caller number: caller ID is in the prompt data, confirmed, and saved with the request', async t => {
  const ai = aiOf((await render({ callerHistory: async () => '' })).caller);
  assert.equal(ai.global_data.caller_number, '(317) 555-0100');
  assert.match(ai.prompt.text, /Caller ID for this call: \$\{global_data\.caller_number\}/);
  assert.match(ai.prompt.text, /Never assume the caller ID is right/);
  assert.equal(fn(ai, 'save_request').parameters.properties.phone.type, 'string');
  assert.ok(!fn(ai, 'save_request').parameters.required.includes('phone'), 'a caller may decline to share a number');
  // A blocked number renders "unknown", never a raw placeholder.
  const fetcher = createConciergeFetch({ env, getStore: () => ({}), booking: { configured: false }, authDiagnostic: () => {}, callerHistory: async () => '' });
  const blocked = await (await fetcher(new Request('https://legacyai.space/api/receptionist-agent', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ call: { call_id: CALL_ID, from: 'anonymous' } }) }))).json();
  assert.equal(aiOf(blocked).global_data.caller_number, 'unknown');
  assert.equal(aiOf(blocked).global_data.last_call_summary, 'none');

  // The confirmed number is stored with the request in the owner inbox.
  const client = new PGlite(); t.after(() => client.close());
  await client.exec(readFileSync(new URL('../migrations/0000_legacy_crm.sql', import.meta.url), 'utf8'));
  const { createStore } = await import('../lib/concierge/store.js');
  const store = createStore(drizzle(client));
  process.env.SWML_BASIC_AUTH_USER = 'receptionist'; process.env.SWML_BASIC_AUTH_PASSWORD = secret; process.env.SIGNALWIRE_SIGNING_KEY = '';
  const agent = await createLegacyConciergeAgent({ origin: 'https://preview.example.test', webhookSecret: secret, sessionSecret: 's'.repeat(40), getStore: () => store, booking: { configured: false } });
  const callId = randomUUID();
  const url = new URL(fn(aiOf(JSON.parse(agent.renderSwml(callId))), 'save_request').web_hook_url); url.username = ''; url.password = '';
  const args = { name: 'Test caller', email: 'caller@example.test', request: 'Please call me about a new website.', phone: '(317) 555-0100', approved: true };
  const response = await agent.getApp().fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ function: 'save_request', call_id: callId, argument: { parsed: [args] } }) }));
  assert.equal(JSON.parse((await response.json()).response).saved, true);
  const [saved] = await store.listInquiries(5);
  assert.equal(saved.message, 'Please call me about a new website.\n\nCallback number (confirmed on the call): (317) 555-0100');
  // A request already at the length limit is never cut to fit the number: it is not saved.
  const longCall = randomUUID();
  const longUrl = new URL(fn(aiOf(JSON.parse(agent.renderSwml(longCall))), 'save_request').web_hook_url); longUrl.username = ''; longUrl.password = '';
  const tooLong = await agent.getApp().fetch(new Request(longUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify({ function: 'save_request', call_id: longCall, argument: { parsed: [{ ...args, request: 'x'.repeat(8000) }] } }) }));
  assert.equal(JSON.parse((await tooLong.json()).response).saved, false);
  assert.equal((await store.listInquiries(5)).length, 1);
});

test('3 returning callers: the last summary for this number reaches Darla, without personal details read back', async () => {
  const asked = [];
  const ai = aiOf((await render({ getDb: () => ({}), callerHistory: async ({ number }) => { asked.push(number); return 'Asked about a website refresh for a plumbing shop.'; } })).caller);
  assert.ok(asked.includes('+13175550100'));
  assert.equal(ai.global_data.last_call_summary, 'Asked about a website refresh for a plumbing shop.');
  assert.match(ai.prompt.text, /Summary of this number's last call: \$\{global_data\.last_call_summary\}/);
  assert.match(ai.prompt.text, /Never read back names, emails, numbers/);
  // A slow or failing lookup never holds up or breaks the call.
  const failing = aiOf((await render({ getDb: () => ({}), callerHistory: async () => { throw new Error('db down'); } })).caller);
  assert.equal(failing.global_data.last_call_summary, 'none');
});

test('3 returning callers: the lookup reads the stored call reports for that number only, newest first, bounded', async t => {
  const client = new PGlite(); t.after(() => client.close());
  await client.exec(readFileSync(new URL('../migrations/0003_assistant_events.sql', import.meta.url), 'utf8'));
  const db = drizzle(client);
  const insert = (contact, summary, when, channel = 'phone') => client.query(`INSERT INTO legacy_assistant_events(id,kind,channel,contact,summary,created_at) VALUES ($1,'contact_request',$2,$3,$4,$5)`, [randomUUID(), channel, contact, summary, when]);
  await insert('+13175550100', 'Older call about SEO.', '2026-11-01T10:00:00Z');
  await insert('+13175550100', 'Newest call about a website refresh.', '2026-12-01T10:00:00Z');
  await insert('+13175550199', 'Someone else entirely.', '2026-12-02T10:00:00Z');
  await insert('+13175550100', 'A web chat, not a call.', '2026-12-02T11:00:00Z', 'web');
  await insert('+13175550100', 'Two years ago.', '2024-01-01T10:00:00Z');
  const now = new Date('2026-12-03T00:00:00Z');
  assert.equal(await lastCallSummary({ getDb: () => db, number: '+13175550100', now }), 'Newest call about a website refresh.');
  assert.equal(await lastCallSummary({ getDb: () => db, number: '+13175550142', now }), '');
  assert.equal(await lastCallSummary({ getDb: () => db, number: 'anonymous', now }), '');
  await insert('+13175550177', `${'A long summary sentence about the caller and the website. '.repeat(30)}`, '2026-12-02T10:00:00Z');
  const long = await lastCallSummary({ getDb: () => db, number: '+13175550177', now });
  assert.ok(long.length <= 600 && long.endsWith('.'));
  const slow = await lastCallSummary({ getDb: () => ({ execute: () => new Promise(() => {}) }), number: '+13175550100', now, timeoutMs: 20 });
  assert.equal(slow, '');
  assert.equal(spokenNumber('+18124123454'), '(812) 412-3454');
  assert.equal(spokenNumber('+447700900123'), '+447700900123');
});

test('4 and 5 pronunciation and mishearings: legacyai.space, Talley, LAILIVE said right; "legacy eye" heard as Legacy AI', async () => {
  const ai = aiOf((await render({ callerHistory: async () => '' })).caller);
  assert.deepEqual(ai.pronounce.map(rule => [rule.replace, rule.with, rule.ignore_case]), [
    ['legacyai.space', 'Legacy A I dot space', true], ['Talley', 'Tally', true], ['LAILIVE', 'Legacy A I Live', true],
  ]);
  const [hint] = ai.hints.filter(item => typeof item === 'object');
  assert.equal(hint.replace, 'Legacy AI');
  const pattern = new RegExp(hint.pattern, 'gi');
  assert.equal('I called legacy eye about legacy aye.'.replace(pattern, hint.replace), 'I called Legacy AI about Legacy AI.');
  assert.equal('A legacy eyewear shop'.replace(pattern, hint.replace), 'A legacy eyewear shop', 'whole words only');
});

test('6 call limit: a 20-minute ceiling with a polite wrap-up that starts nothing new', async () => {
  const { params } = aiOf((await render({ callerHistory: async () => '' })).caller);
  assert.equal(params.hard_stop_time, '20m');
  assert.match(params.hard_stop_prompt, /thank the caller/);
  assert.match(params.hard_stop_prompt, /Do not start anything new/);
});

test('7 calendar first: book_appointment starts off and only real open slots switch it on', async () => {
  const ai = aiOf((await render({ callerHistory: async () => '' })).caller);
  assert.equal(fn(ai, 'book_appointment').active, false);
  const make = availability => createLegacyConciergeAgent({ origin: 'https://preview.example.test', webhookSecret: secret, sessionSecret: 's'.repeat(40), getStore: () => ({}), booking: { configured: true, availability } });
  const actions = async result => JSON.parse(JSON.stringify((await (await make(async () => result)).checkAvailability({}))));
  const open = await actions({ available: true, slots: [{ start: '2026-12-08T17:00:00.000Z' }] });
  assert.deepEqual(open.action, [{ toggle_functions: [{ function: 'book_appointment', active: true }] }]);
  for (const result of [{ available: true, slots: [] }, { available: false, slots: [] }, { available: null }]) assert.equal((await actions(result)).action, undefined);
  // A calendar that cannot be read leaves booking off.
  const broken = JSON.parse(JSON.stringify(await (await make(async () => { throw new Error('down'); })).checkAvailability({})));
  assert.equal(broken.action, undefined);
});

test('8 email backup model: email reading, answers and briefs name backups; the Board is unchanged', () => {
  assert.deepEqual(EMAIL_FALLBACK_MODELS, ['openai/gpt-5.4', 'google/gemini-3.1-pro-preview']);
  assert.deepEqual(emailFallbackModels({}, 'anthropic/claude-sonnet-4.6'), ['openai/gpt-5.4', 'google/gemini-3.1-pro-preview']);
  assert.deepEqual(emailFallbackModels({}, 'openai/gpt-5.4'), ['google/gemini-3.1-pro-preview'], 'never the primary twice');
  assert.deepEqual(emailFallbackModels({ OWNER_EMAIL_FALLBACK_MODELS: 'none' }), []);
  assert.deepEqual(emailFallbackModels({ OWNER_EMAIL_FALLBACK_MODELS: 'xai/grok-5, bad value, openai/gpt-5.4' }), ['xai/grok-5', 'openai/gpt-5.4']);
  const source = name => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8');
  assert.equal((source('owner-email-intake.js').match(/models: emailFallbackModels\(env, model\)/g) || []).length, 2);
  assert.equal((source('research-briefer.js').match(/models: emailFallbackModels\(env, model\)/g) || []).length, 2);
  assert.doesNotMatch(source('board-policy.js'), /emailFallbackModels/);
});

test('8 email backup model: a research brief sends the backups to the Gateway', async () => {
  const sent = [];
  const brief = createResearchBriefer({ env: { RESEARCH_MODEL: 'anthropic/claude-sonnet-4.6' }, gateway: Object.assign(model => model, { tools: { perplexitySearch: () => ({}) } }), generate: async options => { sent.push(options); return { text: '', steps: [], finishReason: 'stop' }; }, log: () => {} });
  await brief({ topic: 'Kokoro text to speech' });
  assert.deepEqual(sent[0].providerOptions.gateway, { caching: 'auto', tags: ['feature:research-brief'], models: ['openai/gpt-5.4', 'google/gemini-3.1-pro-preview'] });
});

test('9 spend per tenant: every Gateway request carries the tenant as reporting user and tag', async t => {
  assert.deepEqual(tenantReportingHeaders({}), { 'ai-reporting-user': 'legacy-ai', 'ai-reporting-tags': 'tenant:legacy-ai' });
  assert.deepEqual(tenantReportingHeaders({ TENANT_SLUG: 'acme-plumbing' }), { 'ai-reporting-user': 'acme-plumbing', 'ai-reporting-tags': 'tenant:acme-plumbing' });
  assert.deepEqual(tenantReportingHeaders({ TENANT_SLUG: 'Bad Slug!' })['ai-reporting-user'], 'legacy-ai');
  assert.deepEqual(tenantReportingHeaders({ AI_GATEWAY_REPORTING: 'off' }), {});
  assert.deepEqual(gatewayProviderOptions({ feature: 'email-answer' }), { gateway: { caching: 'auto', tags: ['feature:email-answer'] } });
  assert.deepEqual(gatewayProviderOptions(), { gateway: { caching: 'auto' } }, 'unchanged for every other call site');
  // The headers really go out on a request (captured; nothing leaves the machine).
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let headers;
  globalThis.fetch = async (url, init) => { headers = new Headers(init.headers); return Response.json({ error: { message: 'stopped', type: 'authentication_error' } }, { status: 401 }); };
  const { generateText } = await import('ai');
  const gateway = createAppGateway({ AI_GATEWAY_API_KEY: 'fixture-gateway-key', TENANT_SLUG: 'acme-plumbing' });
  await assert.rejects(generateText({ model: gateway('openai/gpt-5.4'), prompt: 'hi', maxRetries: 0 }));
  assert.equal(headers.get('ai-reporting-user'), 'acme-plumbing');
  assert.equal(headers.get('ai-reporting-tags'), 'tenant:acme-plumbing');
});

test('the profile folder: Darla is valid, mistakes are caught with the field named, placeholders are strict', () => {
  assert.equal(legacy.slug, 'legacy-ai');
  // Every registered tenant folder must load: a new tenant's typo or missing file fails here, not on a call.
  for (const slug of Object.keys(PROFILES)) assert.equal(buildAgentProfile(PROFILES[slug], new URL(`../tenants/${slug}/agent/`, import.meta.url), slug).slug, slug);
  assert.ok(agentProfileSchema.safeParse({ ...PROFILES['legacy-ai'], callLimit: null }).success, 'callLimit: null turns the limit off');
  assert.ok(agentProfileSchema.safeParse(PROFILES['legacy-ai']).success);
  const broken = { ...PROFILES['legacy-ai'], callLimit: { minutes: 0, wrapUp: '7-call-limit-wrap-up.md' } };
  assert.throws(() => buildAgentProfile(broken, new URL('../tenants/legacy-ai/agent/', import.meta.url), 'legacy-ai'), /callLimit\.minutes/);
  const changed = { ...PROFILES['legacy-ai'], knowledge: { ...PROFILES['legacy-ai'].knowledge, sha256: '0'.repeat(64) } };
  assert.throws(() => buildAgentProfile(changed, new URL('../tenants/legacy-ai/agent/', import.meta.url), 'legacy-ai'), /set knowledge\.sha256 to 41e7bfde/);
  assert.throws(() => fillTemplate('Hi {{nobody}}', {}), /Unknown prompt placeholder \{\{nobody\}\}/);
  assert.equal(fillTemplate('Hi ${global_data.caller_number} {{name}}', { name: 'Riley' }), 'Hi ${global_data.caller_number} Riley');
  // An unknown TENANT_SLUG keeps Darla's profile, as before profiles existed.
  assert.equal(loadAgentProfile('no-such-tenant').slug, 'legacy-ai');
});

test('the template folder is valid and renders a complete receptionist under its own name', async () => {
  const profile = buildAgentProfile(template, new URL('../tenants/_template/agent/', import.meta.url), 'example-company');
  const agent = await createLegacyConciergeAgent({ origin: 'https://preview.example.test', webhookSecret: secret, sessionSecret: 's'.repeat(40), getStore: () => ({}), booking: { configured: false }, profile, record: { receptionist: { name: 'Riley' }, company: { name: 'Example Company' } } });
  const ai = aiOf(JSON.parse(agent.renderSwml(randomUUID())));
  assert.match(ai.prompt.text, /^SYSTEM PROMPT — Riley · Front Desk, Example Company LLC/);
  assert.match(ai.prompt.text, /4 · SAVING A MESSAGE FOR Alex/);
  assert.doesNotMatch(ai.prompt.text, /\{\{|Darla|Douglas|Legacy/);
  assert.equal(ai.params.static_greeting, "Thank you for calling Example Company. I'm Riley, the AI receptionist. How can I help?");
  assert.ok(fn(ai, 'search_knowledge'));
  assert.equal(ai.params.hard_stop_time, '20m');
  // Another tenant's receptionist never gives Legacy AI's facts or sends reports to Legacy AI's owner.
  assert.equal(ai.global_data.venue_name, 'Example Company');
  assert.deepEqual(ai.global_data.services, []);
  assert.match(agent.getDirections().response, /Example Company.*\(555\) 010-0100/);
  assert.match(ai.prompt.text, /booking is paused/, 'hours the calendar cannot offer pause live booking');
  const reporting = await createLegacyConciergeAgent({ origin: 'https://preview.example.test', webhookSecret: secret, sessionSecret: 's'.repeat(40), getStore: () => ({}), booking: { configured: false }, profile, callReportUrl: 'https://legacyai.space/api/frontdesk/message' });
  assert.equal(aiOf(JSON.parse(reporting.renderSwml(randomUUID()))).post_prompt_url, undefined);
});
