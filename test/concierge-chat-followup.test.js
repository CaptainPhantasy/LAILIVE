import test from 'node:test'
import assert from 'node:assert/strict'
import { MockLanguageModelV4 } from 'ai/test'
import { createGeneration, fitReply } from '../lib/concierge/generation.js'
import { createHandlers } from '../lib/concierge/handlers.js'

// Production, 2026-12-03: every second message in the website chat returned 503
// (AI_NoObjectGeneratedError caused by AI_JSONParseError). The earlier answer went back to the
// model as plain prose, the model answered in prose too, and the JSON parser rejected it.

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } }
const answer = (text, finish = 'stop') => ({ content: [{ type: 'text', text }], finishReason: { unified: finish, raw: finish }, usage, warnings: [] })
function guide(replies, finish) {
  const prompts = []
  const chatModel = new MockLanguageModelV4({ doGenerate: async options => { prompts.push(options.prompt); return answer(replies[Math.min(prompts.length, replies.length) - 1], finish) } })
  return { generation: createGeneration({ AI_GATEWAY_API_KEY: 'test-only' }, { chatModel }), prompts }
}
const firstAnswer = 'The Receptionist Who Never Calls In is the strongest fit. How many calls do you miss in a week?'
const followUp = [
  { role: 'user', content: 'I run a plumbing shop and keep missing calls. What do you have?' },
  { role: 'assistant', content: firstAnswer },
  { role: 'user', content: 'About fifteen a week. Is there a booking page?' },
]

test('a follow-up shows the model its earlier answer in the same JSON shape it must reply in', async () => {
  const { generation, prompts } = guide([JSON.stringify({ reply: 'Thanks. That volume suits live answering.', serviceIds: ['the-receptionist-who-never-calls-in'], nextSteps: ['Send the inquiry form.'] })])
  const result = await generation.chat({ messages: followUp, serviceIds: [] })
  assert.equal(result.reply, 'Thanks. That volume suits live answering.')
  assert.deepEqual(result.serviceIds, ['the-receptionist-who-never-calls-in'])
  const earlier = prompts[0].find(message => message.role === 'assistant')
  const shown = JSON.parse(earlier.content.map(part => part.text).join(''))
  assert.deepEqual(shown, { reply: firstAnswer, serviceIds: [], nextSteps: [] })
  // The visitor's own words are passed through untouched.
  assert.equal(prompts[0].filter(message => message.role === 'user').at(-1).content[0].text, followUp[2].content)
})

test('a prose answer to a follow-up is shown to the visitor instead of failing the chat', async () => {
  const prose = 'There is no booking page I can point you to. **Douglas** arranges a time after you send the inquiry form.'
  const { generation } = guide([prose])
  const result = await generation.chat({ messages: followUp, serviceIds: [] })
  assert.deepEqual(result, { reply: 'There is no booking page I can point you to. Douglas arranges a time after you send the inquiry form.', serviceIds: [], nextSteps: [] })
})

test('JSON wrapped in a code fence or led by a sentence is still read', async () => {
  const body = { reply: 'Website Rescue is the lighter route.', serviceIds: ['website-rescue'], nextSteps: [] }
  for (const text of ['```json\n' + JSON.stringify(body) + '\n```', 'Here is the answer:\n' + JSON.stringify(body)]) {
    const { generation } = guide([text])
    assert.deepEqual(await generation.chat({ messages: followUp, serviceIds: [] }), body)
  }
})

test('an answer that breaks the limits keeps its reply and drops only what is not allowed', async () => {
  const { generation } = guide([JSON.stringify({ reply: 'Four could fit.', serviceIds: ['website-rescue', 'not-a-service', 'the-review-harvester', 'the-missed-call-recovery', 'the-receptionist-who-never-calls-in'], nextSteps: ['One', 7, '', 'Two'] })])
  assert.deepEqual(await generation.chat({ messages: followUp, serviceIds: [] }), { reply: 'Four could fit.', serviceIds: ['website-rescue', 'the-review-harvester', 'the-missed-call-recovery'], nextSteps: ['One', 'Two'] })
})

test('an empty or cut-off answer still fails, so no blank or broken reply is shown', async () => {
  for (const text of ['', '   ', '{"reply": "This was cut o']) {
    const { generation } = guide([text])
    await assert.rejects(generation.chat({ messages: followUp, serviceIds: [] }), error => error?.name === 'AI_NoObjectGeneratedError' || error?.name === 'AI_NoOutputGeneratedError')
  }
})

// Review round 1 on PR #58 (2026-12-03).

test('a prose answer containing a {placeholder} is shown, since a brace in a sentence is not JSON', async () => {
  const prose = 'Use a note like: Please preserve the pages at {current site URL}.'
  const { generation } = guide([prose])
  assert.deepEqual(await generation.chat({ messages: followUp, serviceIds: [] }), { reply: prose, serviceIds: [], nextSteps: [] })
})

test('unreadable JSON is still withheld when a sentence leads it or a code fence wraps it', async () => {
  for (const text of ['Here is the answer:\n{"reply": "This was cut o', '```json\n{"reply": "This was cut o\n```', 'Here you go:\n```\nnot json\n```', '["wrong", "shape"]']) {
    const { generation } = guide([text])
    await assert.rejects(generation.chat({ messages: followUp, serviceIds: [] }), error => error?.name === 'AI_NoObjectGeneratedError', text)
  }
})

test('a prose answer the model did not finish still fails instead of being shown as complete', async () => {
  for (const finish of ['length', 'content-filter']) {
    const { generation } = guide(['There is no booking page I can point you to. Douglas arranges a time after you send the inquiry'], finish)
    await assert.rejects(generation.chat({ messages: followUp, serviceIds: [] }), error => error?.name === 'AI_NoOutputGeneratedError', finish)
  }
})

test('a long reply is cut to one chat message on a whole sentence', () => {
  const sentence = 'Douglas arranges a time after you send the inquiry form. '
  const fitted = fitReply(sentence.repeat(80))
  assert.ok(fitted.length <= 4000 && fitted.length > 3900)
  assert.ok(fitted.endsWith('inquiry form.'))
  assert.equal(fitReply('x'.repeat(4399)).length, 4000)
  assert.equal(fitReply('Short answer.'), 'Short answer.')
})

test('after a 4,399-character answer, the next message is accepted instead of refused with 400', async () => {
  const sentence = 'Douglas arranges a time after you send the inquiry form. '
  const long = sentence.repeat(78).slice(0, 4399)
  assert.equal(long.length, 4399)
  for (const first of [long, JSON.stringify({ reply: long, serviceIds: [], nextSteps: [] })]) {
    const { generation } = guide([first, 'Glad to help further.'])
    const handlers = createHandlers({ getStore: () => ({ consumeLimits: async () => {} }), generation, env: {} })
    const send = messages => handlers.chat(new Request('https://legacyai.space/api/concierge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages, serviceIds: [] }) }))
    const one = await send([followUp[0]])
    assert.equal(one.status, 200)
    const { reply } = await one.json()
    assert.ok(reply.length <= 4000 && reply.endsWith('.'))
    // The browser sends the reply back exactly as it received it.
    const two = await send([followUp[0], { role: 'assistant', content: reply }, { role: 'user', content: 'Thanks. What happens next?' }])
    assert.equal(two.status, 200)
    assert.equal((await two.json()).reply, 'Glad to help further.')
  }
})
