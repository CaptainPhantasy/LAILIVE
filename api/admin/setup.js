import { createAdminSetupHandler } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// One-time platform admin password setup, authorized by the signed-in owner session.
export default { fetch: createAdminSetupHandler({ getDb }) };
