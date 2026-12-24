import { createVisitsHandler } from '../../lib/administrator-door.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// Every time the administrator opened this install, for the owner to read.
export default { fetch: createVisitsHandler({ getDb, requireOwner: createOwnerAuth() }) };
