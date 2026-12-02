import { createOwnerDocumentHandler } from '../../lib/owner-documents.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// The owner workspace's form for typing a document at a desk; it saves the same
// draft the phone dictation does and opens its review page.
export default { fetch: createOwnerDocumentHandler({ getDb, mail: createOwnerMailer(), requireOwner: createOwnerAuth() }).create };
