import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { AgentBase, ConciergeAgent } from '@signalwire/sdk';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createStore } from '../lib/concierge/store.js';
import { createLegacyConciergeAgent, createConciergeFetch, knowledgeDocuments, KNOWLEDGE_SHA256, AGENT_ROUTE } from '../lib/receptionist-concierge.js';

const origin = 'https://preview.example.test';
const env = { VERCEL_ENV: 'preview', RECEPTIONIST_SIGNALWIRE_ENABLED: 'true', RECEPTIONIST_PREVIEW_ORIGIN: origin, RECEPTIONIST_WEBHOOK_SECRET: 'w'.repeat(40), RECEPTIONIST_SESSION_SECRET: 's'.repeat(40) };
process.env.SWML_ALLOWED_HOSTS = '*';
process.env.SWML_BASIC_AUTH_USER = 'receptionist';
process.env.SWML_BASIC_AUTH_PASSWORD = env.RECEPTIONIST_WEBHOOK_SECRET;
process.env.SIGNALWIRE_SIGNING_KEY = '';
const authorization = `Basic ${Buffer.from(`receptionist:${env.RECEPTIONIST_WEBHOOK_SECRET}`).toString('base64')}`;
const options = getStore => ({ origin, webhookSecret: env.RECEPTIONIST_WEBHOOK_SECRET, sessionSecret: env.RECEPTIONIST_SESSION_SECRET, getStore });
const request = (url, body, authorized = true) => new Request(url, { method: body ? 'POST' : 'GET', headers: { ...(authorized ? { authorization } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const aiOf = swml => swml.sections.main.find(verb => verb.ai).ai;
const toolUrl = (ai, name) => {
  const url = new URL(ai.SWAIG.functions.find(fn => fn.function === name).web_hook_url || ai.SWAIG.defaults.web_hook_url);
  url.username = ''; url.password = '';
  return url.href;
};
const toolCall = (name, callId, args) => ({ function: name, call_id: callId, argument: { parsed: [args] } });

test('Darla on AgentBase keeps all knowledge and Alloy; no summary callback without the live line', async () => {
  const agent = await createLegacyConciergeAgent(options(() => assert.fail('No database access expected')));
  assert.ok(agent instanceof AgentBase);
  assert.ok(!(agent instanceof ConciergeAgent), 'off the deprecated prefab (audit P5)');
  const source = knowledgeDocuments.map(doc => doc.text).join('');
  assert.equal(Buffer.byteLength(source), 49473);
  assert.equal(createHash('sha256').update(source).digest('hex'), KNOWLEDGE_SHA256);
  const swml = JSON.parse(agent.renderSwml(randomUUID()));
  const ai = aiOf(swml);
  assert.equal(ai.params.static_greeting, "Thank you for calling Legacy AI. I'm Darla, the AI receptionist. How can I help?");
  assert.match(ai.prompt.text, /^SYSTEM PROMPT — Darla · Front Desk, Legacy AI Solutions/, 'the unprovisioned prompt keeps its exact wording');
  assert.match(ai.prompt.text, /Appointments are one hour, Monday–Friday, 8am–5pm Indiana time/, 'booking follows her stated hours (rigid fix 10)');
  assert.equal(agent.customHours, false);
  assert.equal(swml.sections.main.find(verb => verb.answer).answer.max_duration, undefined, 'leave the provider maximum in place');
  assert.equal(ai.languages.length, 2);
  assert.ok(ai.languages.every(language => language.voice === 'openai.alloy'));
  assert.equal(ai.post_prompt_url, undefined);
  assert.equal(ai.post_prompt, undefined);
});

test('the company record drives the receptionist name, greeting, hours and consent', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const record = {
    company: { name: 'Precision Sewer Inspection', domain: 'psi.example' },
    owner: { signInEmail: 'owner@psi.example', notificationEmails: [], mobile: '' },
    receptionist: { name: 'Ava', enabled: true, greeting: 'Thank you for calling Precision Sewer Inspection.', hours: 'By appointment, most weekdays' },
  };
  const tenantEnv = { ...env, TENANT_SLUG: 'psi' };
  try {
    await pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz DEFAULT now(), platform jsonb)`);
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ('psi','{}'::jsonb,'ready',$1::jsonb)`, [JSON.stringify(record)]);
    const agent = await createLegacyConciergeAgent({ ...options(() => assert.fail('No database access expected')), getDb: () => db, env: tenantEnv });
    const ai = aiOf(JSON.parse(agent.renderSwml(randomUUID())));
    assert.equal(ai.params.static_greeting, 'Thank you for calling Precision Sewer Inspection.');
    assert.match(ai.prompt.text, /^SYSTEM PROMPT — Ava · Front Desk, Precision Sewer Inspection/);
    assert.doesNotMatch(ai.prompt.text, /Darla/);
    assert.doesNotMatch(ai.prompt.text, /Legacy AI/);
    assert.match(ai.prompt.text, /works By appointment, most weekdays/);
    assert.match(ai.prompt.text, /I'll pass your name, email and request along so Precision Sewer Inspection can get back to you\./);
    assert.equal(agent.customHours, true);
    assert.doesNotMatch(ai.prompt.text, /Appointments are one hour/, 'hours that are not a schedule never claim a booking window');
    assert.match(ai.prompt.text, /live calendar booking is paused/);
    const availability = JSON.parse((await agent.checkAvailability()).response);
    assert.equal(availability.available, false);
    assert.match(availability.reason, /could not be read as a booking schedule/);
    const calls = [];
    const savingAgent = await createLegacyConciergeAgent({ ...options(() => ({ saveInquiry: async (...args) => { calls.push(args); return { id: randomUUID() }; } })), getDb: () => db, env: tenantEnv });
    const saved = await savingAgent.saveRequest({ name: 'Casey Caller', email: 'caller@example.test', request: 'Please call me about a quote.', approved: true }, { call_id: randomUUID() });
    assert.equal(JSON.parse(saved.response).saved, true);
    assert.equal(calls[0][2].replyNoticeText, "I'll pass your name, email and request along so Precision Sewer Inspection can get back to you.", 'the stored consent matches the one-sentence notice the caller heard (rigid fix 9)');
    // The live handler answers with the record and rebuilds after a console edit.
    const handler = createConciergeFetch({ env: tenantEnv, getStore: () => ({}), getDb: () => db, authDiagnostic: () => {} });
    const body = async () => (await handler(request(`${origin}${AGENT_ROUTE}`))).text();
    assert.match(await body(), /Thank you for calling Precision Sewer Inspection\./);
    await pg.query(`UPDATE legacy_tenants SET platform=jsonb_set(platform,'{receptionist,greeting}','"Calling PSI."') WHERE slug='psi'`);
    assert.match(await body(), /Calling PSI\./);
  } finally { await pg.close(); }
});

test('HTTP agent enforces existing authentication and rejects Production', async () => {
  const handler = createConciergeFetch({ env, getStore: () => assert.fail('No database access expected') });
  assert.equal((await handler(request(`${origin}${AGENT_ROUTE}`, null, false))).status, 401);
  assert.equal((await handler(request(`${origin}${AGENT_ROUTE}`))).status, 200);
  const production = createConciergeFetch({ env: { ...env, VERCEL_ENV: 'production' } });
  assert.equal((await production(request(`${origin}${AGENT_ROUTE}`))).status, 503);
});

test('punctuation in the webhook password survives signed tool URL construction', async () => {
  const password = 'synthetic:@/%&+?= #punctuation-characters';
  const agent = await createLegacyConciergeAgent({ ...options(() => assert.fail('No database access expected')), webhookSecret: password });
  const callId = randomUUID(), ai = aiOf(JSON.parse(agent.renderSwml(callId)));
  const url = new URL(ai.SWAIG.functions.find(fn => fn.function === 'search_legacy_ai_knowledge').web_hook_url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, `${AGENT_ROUTE}/swaig`);
  assert.equal(decodeURIComponent(url.username), 'receptionist');
  assert.equal(decodeURIComponent(url.password), password);
  const auth = `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`;
  url.username = ''; url.password = '';
  const response = await agent.getApp().fetch(new Request(url.href, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(toolCall('search_legacy_ai_knowledge', callId, { query: 'Legacy AI', count: 1 })) }));
  assert.equal(response.status, 200);
  assert.match((await response.json()).response, /Legacy AI/);
});

test('knowledge and truthful availability run through signed SDK HTTP tools across instances', async () => {
  const callId = randomUUID();
  const issuer = await createLegacyConciergeAgent(options(() => assert.fail('No database access expected')));
  const receiver = await createLegacyConciergeAgent(options(() => assert.fail('No database access expected')));
  const ai = aiOf(JSON.parse(issuer.renderSwml(callId)));
  const search = await receiver.getApp().fetch(request(toolUrl(ai, 'search_legacy_ai_knowledge'), toolCall('search_legacy_ai_knowledge', callId, { query: 'Custom websites cost $3,500 own site outright after handoff', count: 3 })));
  assert.equal(search.status, 200);
  assert.match((await search.json()).response, /3,500/);
  const availability = await receiver.getApp().fetch(request(toolUrl(ai, 'check_availability'), toolCall('check_availability', callId, { service: 'The Live Booking Calendar', date: '2026-10-06', time: '10:00' })));
  const result = JSON.parse((await availability.json()).response);
  assert.equal(result.available, null);
  assert.equal(result.booked, false);
  const invalid = new URL(toolUrl(ai, 'search_legacy_ai_knowledge')); invalid.searchParams.delete('__token');
  const refused = await receiver.getApp().fetch(request(invalid.href, toolCall('search_legacy_ai_knowledge', callId, { query: 'Legacy AI' })));
  assert.match((await refused.json()).response, /token.*invalid|invalid.*token/i);
});

test('approved request persists once in existing owner-inbox tables; declined approval saves nothing', async t => {
  const client = new PGlite(); t.after(() => client.close());
  await client.exec(await readFile(new URL('../migrations/0000_legacy_crm.sql', import.meta.url), 'utf8'));
  const store = createStore(drizzle(client));
  const agent = await createLegacyConciergeAgent(options(() => store));
  const callId = randomUUID(), ai = aiOf(JSON.parse(agent.renderSwml(callId))), url = toolUrl(ai, 'save_request');
  const args = { name: 'Test caller', email: 'caller@example.test', company: '', request: 'Please discuss a new website and a Tuesday appointment.', approved: false };
  const send = value => agent.getApp().fetch(request(url, toolCall('save_request', callId, value)));
  assert.equal(JSON.parse((await (await send(args)).json()).response).saved, false);
  assert.equal((await store.listInquiries(10)).length, 0);
  const first = JSON.parse((await (await send({ ...args, approved: true })).json()).response);
  const repeat = JSON.parse((await (await send({ ...args, approved: true })).json()).response);
  assert.equal(first.saved, true); assert.equal(first.booked, false); assert.equal(first.emailSent, false);
  assert.equal(first.receipt, repeat.receipt);
  const stored = await store.listInquiries(10);
  assert.equal(stored.length, 1); assert.equal(stored[0].message, args.request);
  assert.equal(stored[0].consent.find(event => event.purpose === 'marketing').choice, 'declined');
});
