import { PLATFORM_VERSION } from './version.js';
import { AgentBase } from '@signalwire/sdk';
import { sayFor } from './brand.js';

// The model Darla's calls run on. SignalWire runs the conversation on its own
// models, chosen with the AI verb's `ai_model` param; there is no slot for a
// customer endpoint or key (a name off its supported list runs as gpt-4o-mini).
// Its supported list (signalwire.com/docs/swml/reference/ai/prompt, read
// 2026-12-02) gives gpt-4o-mini a 2027-01-14 shutdown and gpt-5-mini/nano
// 2026-12-11; gpt-5.4-mini has none announced, so Darla runs on it.
// DARLA_AI_MODEL may name another supported model, optionally model@provider.
export const DARLA_DEFAULT_MODEL = 'gpt-5.4-mini';
export const darlaModel = (env = process.env, fallback = DARLA_DEFAULT_MODEL) => {
  const value = String(env.DARLA_AI_MODEL || '').trim();
  return /^[a-z0-9][a-z0-9.\-]{1,60}(@[a-z0-9\-]{2,30})?$/i.test(value) ? value : fallback;
};

// The owner-line changes Douglas asked for on 2026-12-02 (rigid fixes 5 and 6)
// take effect with the code-built phone agent: while DARLA_LIVE_AGENT_ENABLED is
// not "true", owner mode behaves exactly as before.
export const darlaNextGen = (env = process.env) => env.DARLA_LIVE_AGENT_ENABLED === 'true';

// Numbers besides the owner mobile that may reach the owner keypad (the PIN is
// still required): OWNER_TRUSTED_NUMBERS, E.164, comma separated. Kept in the
// environment, not the public repository.
export const trustedOwnerNumbers = (env = process.env) => darlaNextGen(env)
  ? [...new Set(String(env.OWNER_TRUSTED_NUMBERS || '').split(',').map(value => value.trim()).filter(value => /^\+[1-9][0-9]{7,14}$/.test(value)))]
  : [];

const OWNER_KIND_HELP_NEXT = {
  board_request: 'Board request: a business question for The Board; save it as a draft, and The Board writes its memo and emails it to Douglas a few minutes after the save.',
};

const OWNER_KIND_HELP = {
  field_report: 'Field report: what was found and done on a job, in Douglas\'s words.',
  quote: 'Quote: work offered to a customer, with line items only as Douglas prices them.',
  invoice: 'Invoice: a MANUAL draft only, Net 7, no service tax unless Douglas states a tax amount.',
  letter: 'Letter: a letter to a customer, with greeting and sign-off only as he says them.',
  board_request: 'Board request: a business question for The Board; it is captured for review, not answered on the call.',
};

/**
 * Darla's owner mode, built with the SignalWire SDK instead of hand-written SWML.
 * The platform calls this only after the native keypad PIN step has passed, so it
 * renders a document without an answer verb (the call is already up).
 *
 * The one tool, save_owner_draft, posts to the call-bound session URL that the
 * PIN step minted, with its full JSON Schema: kind, wording, recipient, items and
 * every kit field. The SDK checks each argument against that schema.
 */
export function buildOwnerAgent({ webhookUrl, kinds, fieldsSchema, services = [], env = process.env }) {
  if (!/^https:\/\//.test(String(webhookUrl || ''))) throw new Error('Owner tool URL must be https.');
  const next = darlaNextGen(env);
  const agent = new AgentBase({ name: 'darla-owner', route: '/api/frontdesk/owner', usePom: true, suppressLogs: true, recordCall: false });
  agent.promptAddSection('Role', { body: next
    ? 'You are Darla, speaking with the verified owner, Douglas Talley of Legacy AI. He has already passed the keypad PIN check. Help him dictate as many documents or questions for The Board as he wants on this call, saving each as a draft for his review, and answer his quick questions directly.'
    : 'You are Darla, speaking with the verified owner, Douglas Talley of Legacy AI. He has already passed the keypad PIN check. Help him dictate one document or one question for The Board, and save it as a draft for his review.' });
  agent.promptAddSection('What he can dictate', { bullets: kinds.map(kind => (next && kind === 'board_request' ? OWNER_KIND_HELP_NEXT.board_request : OWNER_KIND_HELP[kind]) || kind) });
  if (services.length) agent.promptAddSection('What else he can ask for', { body: 'Besides documents, he can ask you to do any of these. Use request_service for them.', bullets: services.map(service => `${service.id}: ${service.when}`) });
  agent.promptAddSection('Rules', { bullets: [
    'Use only what Douglas says. Never add facts, prices, quantities, dates, names or addresses.',
    'Put the customer name, company, address, subject, terms, next step, tax, payment received, credit, how to pay, quote valid-through date and letter greeting in the tool fields only when he says them.',
    'For a quote or an invoice, list line items exactly as he states them: description, quantity and unit price, plus a unit or one-sentence detail only if he says one. Never invent a price.',
    'Before saving, read back the kind, the title, the customer email if any, and a short summary of the wording and the line items. Ask him to confirm.',
    next
      ? 'Call save_owner_draft once for each document, only after he confirms that one. He may dictate several on one call; after each save, ask whether there is another. Report each result exactly as the tool returns it. A saved draft is emailed to Douglas for review; nothing is sent to the customer from this call.'
      : 'Call save_owner_draft once, only after he confirms. Report the result exactly as the tool returns it. A saved draft is emailed to Douglas for review; nothing is sent to the customer from this call.',
    ...(next ? ['When he asks a quick question that is not a document or a Board question, answer it on the call from what you know, in a sentence or two, and say plainly when you are not sure or when it depends on current facts. Offer to save it as a Board request if he wants a written answer.'] : []),
    'If the tool fails, say the draft was not confirmed saved, and offer to try once more.',
    ...(services.length ? ['For a service, repeat back what you will do, with every name, email address, web address, price and job number exactly as he said it, and ask him to confirm. Then call request_service with the service name and his request written out in full, including those details. Report the result exactly as the tool returns it. Spell out any email address he gives, letter by letter, before you confirm it.'] : []),
  ] });
  agent.setLanguages([{ name: 'English', code: 'en-US', voice: 'openai.alloy' }]);
  agent.setParams({ ai_model: darlaModel(env), static_greeting: 'Owner access confirmed. What would you like to dictate?' });
  agent.defineTool({
    name: 'save_owner_draft',
    description: 'Save Douglas\'s confirmed dictation as a draft and email him the review link. Does not send anything to the customer.',
    webhookUrl,
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: kinds, description: 'Which document this is.' },
        title: { type: 'string', description: 'Short title Douglas confirmed.' },
        content: { type: 'string', description: 'The dictated wording, as he confirmed it.' },
        recipient: { type: 'string', description: 'Customer email, only if he gave one.' },
        items: { type: 'array', minItems: 1, maxItems: 50, description: 'Quote or invoice lines exactly as he priced them.', items: { type: 'object', properties: {
          description: { type: 'string' },
          detail: { type: 'string', description: 'One sentence on what the line covers, if Douglas said it.' },
          qty: { type: 'number' },
          unit: { type: 'string', description: 'Unit such as hr, if Douglas said it.' },
          unit_price: { type: 'number' },
        }, required: ['description', 'qty', 'unit_price'] } },
        fields: fieldsSchema,
      },
      required: ['kind', 'title', 'content'],
    },
    handler: () => ({ response: 'This tool runs at its webhook.' }),
  });
  if (services.length) agent.defineTool({
    name: 'request_service',
    description: 'Start one of the business services for Douglas after he confirms. The service saves a draft and emails him its approval link; nothing reaches a customer from this call.',
    webhookUrl,
    parameters: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: services.map(service => service.id), description: 'Which service.' },
        request: { type: 'string', description: 'His confirmed request in full sentences, with every name, email address, web address, price, job number, date and rating exactly as he said them. Write a price as dollars with a dollar sign, for example $149 or $85.50.' },
      },
      required: ['service', 'request'],
    },
    handler: () => ({ response: 'This tool runs at its webhook.' }),
  });
  // Which Easy Street version served this call.
  agent.updateGlobalData({ platform_version: PLATFORM_VERSION });
  return agent;
}

/**
 * The SWML the PIN step returns: clear the keypad digits from call variables,
 * record the dictation, then run the SDK-rendered owner AI.
 */
export function ownerModeSwml(options) {
  const { env = process.env, company, owner } = options;
  const rendered = JSON.parse(buildOwnerAgent(options).renderSwml(), (key, value) => typeof value === 'string' && !/^https?:/.test(value) ? sayFor(value, { env, company, owner }) : value);
  const ai = (rendered.sections?.main || []).find(verb => verb && verb.ai);
  if (!ai) throw new Error('The owner agent rendered no AI verb.');
  // The agent is not served here, so drop the SDK's default tool URL (its own
  // route with generated credentials). The one tool carries the session URL.
  if (ai.ai.SWAIG) delete ai.ai.SWAIG.defaults;
  delete ai.ai.post_prompt_url;
  if (/localhost|darla-owner:/.test(JSON.stringify(ai))) throw new Error('The owner agent rendered an internal URL.');
  return { version: '1.0.0', sections: { main: [
    { unset: ['prompt_value', 'prompt_value_raw'] },
    // Several dictations fit on one call once the owner-line changes are on.
    { record_call: { format: 'mp3', stereo: true, beep: true, max_length: darlaNextGen(options.env) ? 1800 : 360 } },
    ai,
  ] } };
}
