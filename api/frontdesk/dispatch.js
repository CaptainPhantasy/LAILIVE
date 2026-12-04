import { createDispatcher, createDispatchLinkHandler } from '../../lib/dispatch.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Signed pages: the owner's confirm step from Darla's email, and each technician's own job list.
export default { fetch: createDispatchLinkHandler({ dispatcher: createDispatcher({ getDb, mail: createOwnerMailer() }), getDb }) };
