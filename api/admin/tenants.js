import { createAdminAuth, createAdminTenantsHandler } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// Session-authenticated company records for the platform console.
export default { fetch: createAdminTenantsHandler({ getDb, requireAdmin: createAdminAuth() }) };
