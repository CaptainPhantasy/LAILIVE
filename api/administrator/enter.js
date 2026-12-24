import { createEnterHandler } from '../../lib/administrator-door.js';
import { getDb } from '../../lib/concierge/database.js';

// The administrator's browser hands over its one-time pass here.
export default { fetch: createEnterHandler({ getDb }) };
