import { createAdminLoginHandler } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// Separate platform-console sign-in. It never grants the tenant owner workspace.
export default { fetch: createAdminLoginHandler({ getDb }) };
