import { createAdminFlipspeakHandler } from '../../lib/flipspeak-access.js';
import { createAdminAuth } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// The platform console's FlipSpeak card: issue, switch on or off each company's crew code.
export default { fetch: createAdminFlipspeakHandler({ getDb, requireAdmin: createAdminAuth() }) };
