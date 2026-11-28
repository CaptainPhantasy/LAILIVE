import { createOwnerActivityHandler } from '../../lib/owner-activity.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// Session-authenticated recent activity for the owner workspace.
export default { fetch: createOwnerActivityHandler({ getDb, requireOwner: createOwnerAuth() }) };
