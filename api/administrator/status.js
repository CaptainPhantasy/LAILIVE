import { createConsoleVerifier, createInstallStatusHandler } from '../../lib/administrator-door.js';
import { getDb } from '../../lib/concierge/database.js';

// Version and checks for the platform console. Nothing about customers.
export default { fetch: createInstallStatusHandler({ getDb, verifyConsole: createConsoleVerifier() }) };
