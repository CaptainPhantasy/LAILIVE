import { createAdminAuth } from '../../lib/platform-admin.js';
import { createAdminHealthHandler } from '../../lib/platform-health.js';
import { getDb } from '../../lib/concierge/database.js';

// The platform console's health card: latest checks, open incidents, 30-day activity.
export default { fetch: createAdminHealthHandler({ getDb, requireAdmin: createAdminAuth() }) };
