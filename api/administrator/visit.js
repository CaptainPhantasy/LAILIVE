import { createConsoleVerifier, createVisitHandler } from '../../lib/administrator-door.js';
import { getDb } from '../../lib/concierge/database.js';

// Asked only by the platform console's own server. Closed unless this install names its console.
export default { fetch: createVisitHandler({ getDb, verifyConsole: createConsoleVerifier() }) };
