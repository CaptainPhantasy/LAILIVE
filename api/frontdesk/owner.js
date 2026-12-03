import { createOwnerDocumentHandler } from '../../lib/owner-documents.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { createBoardGenerator } from '../../lib/board-generate.js';
// The Board writes the memo for a Board question dictated on the owner line
// (only with DARLA_LIVE_AGENT_ENABLED; lib/owner-documents.js).
export default { fetch: createOwnerDocumentHandler({ getDb, mail: createOwnerMailer(), generateBoard: createBoardGenerator() }).owner };
