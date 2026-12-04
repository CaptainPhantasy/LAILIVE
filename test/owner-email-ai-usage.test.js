import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { createResearchBriefer } from '../lib/research-briefer.js';
import { aiUsageRecord, answeredModel, gatewayUsageFields } from '../lib/ai-usage.js';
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
  // plus usage and routing. The reading was answered by the backup model.
  const generate = async options => {
    calls.push(options);
    if (options.output) return {
      output: { kind: 'question', research: false, title: 'Deposit math', content: SECRET_TEXT },
      text: JSON.stringify({ content: SECRET_TEXT }), finishReason: 'stop',
      usage: { inputTokens: 1200, outputTokens: 90, inputTokenDetails: { cacheReadTokens: 1000, cacheWriteTokens: 200 }, outputTokenDetails: { reasoningTokens: 0 } },
      response: { modelId: 'openai/gpt-5.4', messages: [{ role: 'assistant', content: SECRET_TEXT }] },
      providerMetadata: { gateway: { generationId: 'gen_reading_1', cost: '0.0042', routing: { finalProvider: 'openai', modelAttempts: [{ modelId: 'anthropic/claude-sonnet-4.6', success: false }, { modelId: 'openai/gpt-5.4', success: true }] } } },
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
      event: 'owner_email_ai_usage', at: '2026-12-04T15:00:00.000Z', feature: 'email-reading',
      requestedModel: 'anthropic/claude-sonnet-4.6', answeredModel: 'openai/gpt-5.4', backupModelAnswered: true, provider: 'openai',
      generationId: 'gen_reading_1', steps: null,
      inputTokens: 1200, outputTokens: 90, cacheReadTokens: 1000, reasoningTokens: 0, finishReason: 'stop',
      costUsd: 0.0042, costBasis: 'gateway-reported', cacheWriteTokens: 200,
    });
    assert.deepEqual(usage[1], {
      event: 'owner_email_ai_usage', at: '2026-12-04T15:00:00.000Z', feature: 'email-answer',
      requestedModel: 'anthropic/claude-sonnet-4.6', answeredModel: 'anthropic/claude-sonnet-4.6', backupModelAnswered: false, provider: null,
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
  assert.equal(answeredModel({ response: { modelId: 'Quote Pat Rivera at pat@rivera.test for $640' } }), null);
  assert.equal(answeredModel({ response: { modelId: 'claude-sonnet-4-6-20260115' } }), 'claude-sonnet-4-6-20260115');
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
