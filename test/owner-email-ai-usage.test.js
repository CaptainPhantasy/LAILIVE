import { PLATFORM_VERSION } from '../lib/version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { createResearchBriefer } from '../lib/research-briefer.js';
import { createGateway, generateText } from 'ai';
import { aiUsageRecord, answeredModel, backupModelAnswered, gatewayUsageFields } from '../lib/ai-usage.js';
import { boardPolicy, boardUsageRecord } from '../lib/board-policy.js';

const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret', OWNER_EMAIL_MODEL: 'anthropic/claude-sonnet-4.6' }; // steward:allow
const OWNER = 'douglastalley1977@gmail.com';
const signed = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=20230601;\r\n spf=pass smtp.mailfrom=${from};\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: Douglas <${from}>\r\nSubject: x\r\n\r\nbody`;
function mailbox(messages) {
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source, text, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path);
    const message = messages.find(m => m.uid === Number(match?.[1]));
    if (!message) return new Response('{}', { status: 404 });
    if (match[2] === '/source') return new Response(message.source, { headers: { 'Content-Type': 'message/rfc822' } });
    if (match[2] === '/text') return Response.json({ data: { text: message.text, html: '' } });
    return Response.json({ data: message });
  };
  return { fetchImpl };
}
const hook = () => new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'message.received' }) });

const SECRET_TEXT = 'What is a 50% deposit on $4,330 for Pat Rivera at pat@rivera.test?';
const ANSWER_TEXT = 'It is $2,165, due from Pat Rivera.';

test('each AI call on an owner email writes one usage line naming the model, with no email content', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const logged = []; const calls = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'Deposit for Rivera', messageId: '<u1@g>', date: new Date().toISOString(), source: signed(OWNER), text: SECRET_TEXT }];
  // The stand-in for the AI call returns what the Gateway returns: the text,
  // plus usage and routing. The reading was answered by the backup model;
  // the answer came back with no routing record, so who answered is unknown.
  const generate = async options => {
    calls.push(options);
    if (options.output) return {
      output: { kind: 'question', research: false, title: 'Deposit math', content: SECRET_TEXT },
      text: JSON.stringify({ content: SECRET_TEXT }), finishReason: 'stop',
      usage: { inputTokens: 1200, outputTokens: 90, inputTokenDetails: { cacheReadTokens: 1000, cacheWriteTokens: 200 }, outputTokenDetails: { reasoningTokens: 0 } },
      response: { modelId: 'openai/gpt-5.4', messages: [{ role: 'assistant', content: SECRET_TEXT }] },
      providerMetadata: { gateway: { generationId: 'gen_reading_1', cost: '0.0042', routing: { finalProvider: 'openai', modelAttempts: [{ canonicalSlug: 'anthropic/claude-sonnet-4.6', success: false }, { canonicalSlug: 'openai/gpt-5.4', modelId: 'gpt-5.4-2026-03-05', success: true }] } } },
    };
    return {
      text: ANSWER_TEXT, finishReason: 'stop',
      usage: { inputTokens: 300, outputTokens: 20 },
      response: { modelId: 'anthropic/claude-sonnet-4.6' },
      providerMetadata: { gateway: { generationId: 'gen_answer_1', cost: 0.0011 } },
    };
  };
  const time = Date.parse('2026-12-04T15:00:00Z');
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages).fetchImpl, generate, log: entry => logged.push(entry), now: () => time });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['answered']);
    assert.equal(sent.at(-1).body, ANSWER_TEXT, 'the owner still gets his answer');
    assert.equal(calls.length, 2);
    const usage = logged.filter(entry => entry.event === 'owner_email_ai_usage');
    assert.equal(usage.length, 2, 'one line per AI call');
    assert.deepEqual(usage[0], {
      event: 'owner_email_ai_usage', at: '2026-12-04T15:00:00.000Z', version: PLATFORM_VERSION, feature: 'email-reading',
      requestedModel: 'anthropic/claude-sonnet-4.6', answeredModel: 'openai/gpt-5.4', backupModelAnswered: true, provider: 'openai',
      generationId: 'gen_reading_1', steps: null,
      inputTokens: 1200, outputTokens: 90, cacheReadTokens: 1000, reasoningTokens: 0, finishReason: 'stop',
      costUsd: 0.0042, costBasis: 'gateway-reported', cacheWriteTokens: 200,
    });
    assert.deepEqual(usage[1], {
      event: 'owner_email_ai_usage', at: '2026-12-04T15:00:00.000Z', version: PLATFORM_VERSION, feature: 'email-answer',
      requestedModel: 'anthropic/claude-sonnet-4.6', answeredModel: null, backupModelAnswered: null, provider: null,
      generationId: 'gen_answer_1', steps: null,
      inputTokens: 300, outputTokens: 20, cacheReadTokens: null, reasoningTokens: null, finishReason: 'stop',
      costUsd: 0.0011, costBasis: 'gateway-reported', cacheWriteTokens: null,
    });
    // Nothing he wrote, nothing Darla wrote, no address and no credential in any line.
    const lines = logged.map(entry => JSON.stringify(entry)).join('\n');
    for (const forbidden of ['Rivera', 'pat@rivera.test', '4,330', '2,165', 'deposit', OWNER, 'darla@legacyai.space', 'Deposit for Rivera', 'mail-token', 'hook-secret', 'test-session-secret', 'cron-secret']) {
      assert.ok(!lines.toLowerCase().includes(forbidden.toLowerCase()), `the log must not contain "${forbidden}"`);
    }
  } finally { await pg.close(); }
});

test('a usage line that cannot be written never stops the email being answered', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'Quick math', messageId: '<u2@g>', date: new Date().toISOString(), source: signed(OWNER), text: 'What is half of $4,330?' }];
  const generate = async options => options.output ? { output: { kind: 'question', research: false, title: 'Half', content: 'What is half of $4,330?' } } : { text: 'It is $2,165.' };
  const log = entry => { if (entry.event === 'owner_email_ai_usage') throw new Error('log drain down'); };
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages).fetchImpl, generate, log });
  try {
    assert.deepEqual((await (await intake(hook())).json()).outcomes, ['answered']);
    assert.equal(sent.at(-1).body, 'It is $2,165.');
  } finally { await pg.close(); }
});

test('what the Gateway does not report stays unknown, and free text never becomes a model name', () => {
  const bare = aiUsageRecord({ event: 'owner_email_ai_usage', feature: 'email-reading', requestedModel: 'anthropic/claude-sonnet-4.6' }, {}, 0);
  assert.equal(bare.answeredModel, null); assert.equal(bare.backupModelAnswered, null, 'unknown is not "the requested model answered"');
  assert.equal(bare.costUsd, null); assert.equal(bare.costBasis, 'unavailable'); assert.equal(bare.inputTokens, null); assert.equal(bare.generationId, null);
  const routed = attempt => ({ providerMetadata: { gateway: { routing: { modelAttempts: [attempt] } } } });
  assert.equal(answeredModel(routed({ canonicalSlug: 'Quote Pat Rivera at pat@rivera.test for $640', success: true })), null);
  assert.equal(answeredModel(routed({ modelId: 'claude-sonnet-4-6-20260115', success: true })), 'claude-sonnet-4-6-20260115');
  // A winner named only by a provider's id cannot be compared with the name asked for.
  assert.equal(backupModelAnswered(routed({ modelId: 'claude-sonnet-4-6-20260115', success: true }), 'anthropic/claude-sonnet-4.6'), null);
  // A different name with no failed model before it is not proof of a fallback.
  assert.equal(backupModelAnswered(routed({ canonicalSlug: 'anthropic/claude-sonnet-4.6', success: true }), 'anthropic/claude-sonnet-4-6'), null);
  // The model the response object names is the one asked for, filled in by the SDK: never evidence.
  assert.equal(answeredModel({ response: { modelId: 'anthropic/claude-sonnet-4.6' } }), null);
  assert.equal(aiUsageRecord({ event: 'e', feature: 'f', requestedModel: 'a/b' }, { finishReason: { text: 'pat@rivera.test' } }, 0).finishReason, null);
});

test('a research brief reports each of its AI calls, with the cost of every step added up', async () => {
  const seen = [];
  const searchStep = cost => ({ toolCalls: [{ toolName: 'web_search' }], content: [{ type: 'tool-result', output: { results: [{ url: 'https://news.test/a', title: 'News A' }] } }], providerMetadata: { gateway: { cost } } });
  const result = { steps: [searchStep(0.01), searchStep('0.02')], text: '<script>First, rates eased this week across the country.</script>\n\nSOURCES\nhttps://news.test/a', finishReason: 'stop', totalUsage: { inputTokens: 5000, outputTokens: 700 }, response: { modelId: 'anthropic/claude-sonnet-4.6' }, providerMetadata: { gateway: { generationId: 'gen_last', cost: '0.02' } } };
  const gateway = Object.assign(model => model, { tools: { perplexitySearch: () => ({}) } });
  const brief = createResearchBriefer({ env: { RESEARCH_MODEL: 'anthropic/claude-sonnet-4.6' }, generate: async () => result, gateway, log: () => {}, onUsage: (feature, model, value) => seen.push(aiUsageRecord({ event: 'owner_email_ai_usage', feature, requestedModel: model }, value, 0)) });
  await brief({ topic: 'Mortgage rates' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].feature, 'research-brief'); assert.equal(seen[0].steps, 2); assert.equal(seen[0].costUsd, 0.03); assert.equal(seen[0].inputTokens, 5000);
  // One step without a reported cost makes the whole call's cost unknown, not smaller.
  assert.equal(gatewayUsageFields({ steps: [searchStep(0.01), searchStep(undefined)] }).costUsd, null);
  // A briefing still arrives when the usage line cannot be written.
  const broken = createResearchBriefer({ env: {}, generate: async () => result, gateway, log: () => {}, onUsage: () => { throw new Error('down'); } });
  assert.equal((await broken({ topic: 'Mortgage rates' })).abstained, false);
});

test('the Board usage line keeps its shape on the shared helper', () => {
  const monday = Date.parse('2026-12-07T15:00:00Z');
  const policy = boardPolicy({}, monday);
  assert.deepEqual(boardUsageRecord({ usage: { inputTokens: 10, outputTokens: 5, inputTokenDetails: { cacheReadTokens: 4 }, outputTokenDetails: { reasoningTokens: 0 } }, finishReason: 'stop', providerMetadata: { gateway: { generationId: 'gen_b', cost: '0.004' } } }, policy, monday), {
    event: 'board_usage', at: '2026-12-07T15:00:00.000Z', requestedModel: policy.model, generationId: 'gen_b', businessHours: true,
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, reasoningTokens: 0, finishReason: 'stop', costUsd: 0.004, costBasis: 'gateway-reported', withinPennyTarget: true,
  });
});

// The tests below run the real AI SDK against a stand-in for the Gateway's
// HTTP response, so the usage line is built from what the SDK really hands back.
const MODEL = 'anthropic/claude-sonnet-4.6';
const READING = JSON.stringify({ kind: 'question', research: false, title: 'Quick math', content: 'What is half of ten?' });
function localGateway(reply) {
  const calls = [];
  const gateway = createGateway({
    apiKey: 'fixture-only', // steward:allow
    fetch: async () => {
      const { text, gateway: metadata } = reply(calls.push(1));
      return Response.json({ content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 300 }, outputTokens: { total: 20 } }, providerMetadata: { gateway: metadata } });
    },
  });
  return { gateway, calls };
}
const usageOf = result => aiUsageRecord({ event: 'owner_email_ai_usage', feature: 'email-reading', requestedModel: MODEL }, result, 0);

test('the requested model answering under its provider id is not reported as a backup', async () => {
  const routing = { finalProvider: 'anthropic', modelAttempts: [{ canonicalSlug: MODEL, modelId: 'claude-sonnet-4-6', success: true }] };
  const record = usageOf(await generateText({ model: localGateway(() => ({ text: 'ok', gateway: { routing, cost: '0.0042' } })).gateway(MODEL), prompt: 'fixture' }));
  assert.equal(record.answeredModel, MODEL, 'the Gateway\'s canonical name, not the provider\'s id');
  assert.equal(record.backupModelAnswered, false);
  assert.equal(record.provider, 'anthropic');
  // A real fallback, in the same documented shape, is still reported.
  const fallback = { modelAttempts: [{ canonicalSlug: MODEL, success: false }, { canonicalSlug: 'openai/gpt-5.4', modelId: 'gpt-5.4-2026-03-05', success: true }] };
  const backup = usageOf(await generateText({ model: localGateway(() => ({ text: 'ok', gateway: { routing: fallback } })).gateway(MODEL), prompt: 'fixture' }));
  assert.equal(backup.answeredModel, 'openai/gpt-5.4'); assert.equal(backup.backupModelAnswered, true);
});

test('a response that names no model leaves who answered unknown, even though the SDK fills in the model asked for', async () => {
  const result = await generateText({ model: localGateway(() => ({ text: 'ok', gateway: { cost: '0.0042' } })).gateway(MODEL), prompt: 'fixture' });
  assert.equal(result.response.modelId, MODEL, 'the SDK fills the response model id with the configured model');
  const record = usageOf(result);
  assert.equal(record.answeredModel, null);
  assert.equal(record.backupModelAnswered, null);
  assert.equal(record.costUsd, 0.0042, 'the cost the Gateway did report is still kept');
});

async function intakeOnRealSdk(reply, text = 'What is half of ten?') {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; const logged = [];
  const mail = async value => { sent.push(value); };
  const documents = createOwnerDocumentHandler({ getDb: () => db, env, mail });
  const messages = [{ uid: 1, from: { address: OWNER }, subject: 'Quick math', messageId: '<real-sdk@g>', date: new Date().toISOString(), source: signed(OWNER), text }];
  const { gateway, calls } = localGateway(reply);
  const generate = options => generateText({ ...options, model: gateway(MODEL) });
  const intake = createOwnerEmailIntake({ getDb: () => db, documents, mail, env, fetchImpl: mailbox(messages).fetchImpl, generate, log: entry => logged.push(entry), now: () => 0 });
  try {
    const { outcomes } = await (await intake(hook())).json();
    return { outcomes, sent, calls: calls.length, usage: logged.filter(entry => entry.event === 'owner_email_ai_usage') };
  } finally { await pg.close(); }
}

test('a reading the Gateway charged for is counted once even when its output is rejected as malformed', async () => {
  const { outcomes, usage, calls } = await intakeOnRealSdk(n => ({ text: 'invalid JSON', gateway: { cost: '0.0042', generationId: `gen_invalid_${n}` } }));
  assert.deepEqual(outcomes, ['unreadable']);
  assert.ok(calls >= 1);
  assert.equal(usage.length, calls, 'one usage line per generation the Gateway completed');
  assert.deepEqual(usage.map(line => line.generationId), usage.map((_, index) => `gen_invalid_${index + 1}`));
  for (const line of usage) {
    assert.equal(line.feature, 'email-reading'); assert.equal(line.costUsd, 0.0042); assert.equal(line.costBasis, 'gateway-reported');
    assert.equal(line.inputTokens, 300); assert.equal(line.outputTokens, 20); assert.equal(line.finishReason, 'stop');
    assert.equal(line.answeredModel, null); assert.equal(line.backupModelAnswered, null);
  }
});

test('on the real SDK a good email still writes exactly one line per AI call', async () => {
  const { outcomes, usage, calls, sent } = await intakeOnRealSdk(n => n === 1 ? { text: READING, gateway: { cost: '0.0042', generationId: 'gen_read' } } : { text: 'Five.', gateway: { cost: '0.0011', generationId: 'gen_answer' } });
  assert.deepEqual(outcomes, ['answered']);
  assert.equal(sent.at(-1).body, 'Five.');
  assert.equal(calls, 2);
  assert.deepEqual(usage.map(line => [line.feature, line.generationId, line.costUsd]), [['email-reading', 'gen_read', 0.0042], ['email-answer', 'gen_answer', 0.0011]]);
});
