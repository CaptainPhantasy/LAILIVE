import { streamText } from 'ai';
import { createBoardHandler } from '../lib/board-handler.js';
import { withBoardLead } from '../lib/board-lead.js';
import { getStore } from '../lib/concierge/database.js';
import { createAppGateway } from '../lib/gateway.js';
import { isPractice, practiceBoard } from '../lib/practice.js';
const gateway = createAppGateway();
const handler = withBoardLead(createBoardHandler(isPractice()
  ? { env: { AI_GATEWAY_API_KEY: 'practice copy, not a key' }, streamText: practiceBoard }
  : { streamText: options => streamText({ ...options, model: gateway(options.model) }) }), getStore);
export default { fetch: handler };
