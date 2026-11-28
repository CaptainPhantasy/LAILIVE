import { createOwnerDocumentsListHandler } from '../../lib/owner-documents-list.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// Session-authenticated document list for the owner workspace.
export default { fetch: createOwnerDocumentsListHandler({ getDb, requireOwner: createOwnerAuth() }) };
