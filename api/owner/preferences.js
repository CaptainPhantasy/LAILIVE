import { createOwnerPreferencesHandler } from '../../lib/owner-preferences.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

const requireOwner = createOwnerAuth();
export default { fetch: createOwnerPreferencesHandler({ getDb, requireOwner }) };
