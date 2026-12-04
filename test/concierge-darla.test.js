import test from 'node:test'
import assert from 'node:assert/strict'
import { MockLanguageModelV4 } from 'ai/test'
import { createGeneration } from '../lib/concierge/generation.js'
import { serviceById } from '../lib/concierge/contracts.js'

// legacyai.space at 69cfeb1, 2026-12-04: the home page says "Meet Darla", but the website chat told a
// visitor three times that there was no Darla in the approved catalog, the last time opening with
// "Third time now:". The catalog now names Darla on the service she is, and the guide is told never
// to scold a repeated question.

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } }
const systemText = prompt => prompt.filter(message => message.role === 'system').map(message => message.content).join('\n')

test('a visitor asking what Darla does gets an answer grounded in the catalog entry that names her', async () => {
  const receptionist = serviceById.get('the-receptionist-who-never-calls-in')
  assert.match(receptionist.inUseHere, /Darla is Legacy AI's own AI receptionist/)
  assert.match(receptionist.inUseHere, /812-412-3454/)
  assert.equal(receptionist.inUseHereUrl, '/receptionist/')

  const prompts = []
  const reply = `Darla is our own AI receptionist, a working example of ${receptionist.name}. Call 812-412-3454 to hear her.`
  const chatModel = new MockLanguageModelV4({ doGenerate: async options => {
    prompts.push(options.prompt)
    return { content: [{ type: 'text', text: JSON.stringify({ reply, serviceIds: [receptionist.id], nextSteps: [] }) }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
  } })
  const generation = createGeneration({ AI_GATEWAY_API_KEY: 'test-only' }, { chatModel })
  const result = await generation.chat({ messages: [{ role: 'user', content: 'What does Darla do?' }], serviceIds: [] })
  assert.equal(result.reply, reply)
  assert.deepEqual(result.serviceIds, [receptionist.id])

  const instructions = systemText(prompts[0])
  // The catalog handed to the model names Darla on the receptionist entry.
  const catalogJson = instructions.split('APPROVED CATALOG:\n')[1].split('\nVISITOR SELECTED SERVICES:')[0]
  const shown = JSON.parse(catalogJson).services.find(service => service.id === receptionist.id)
  assert.equal(shown.inUseHere, receptionist.inUseHere)
  // The instructions tell the guide who Darla is and forbid scolding a repeated question.
  assert.match(instructions, /Darla is Legacy AI's own AI receptionist/)
  assert.match(instructions, /repeats or rephrases a question, answer it plainly again/)
  assert.match(instructions, /never count how many times, and never scold/)
})
