import { createDispatcher, createOwnerDispatchHandler } from '../../lib/dispatch.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Session-authenticated dispatch board: the crew, the jobs that need someone, and the owner's choice.
export default { fetch: createOwnerDispatchHandler({ dispatcher: createDispatcher({ getDb, mail: createOwnerMailer() }), requireOwner: createOwnerAuth() }) };
