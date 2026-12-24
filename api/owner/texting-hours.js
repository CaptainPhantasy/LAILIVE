import { createTextHoursHandler } from '../../lib/texting.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

export default { fetch: createTextHoursHandler({ getDb, requireOwner: createOwnerAuth() }) };
