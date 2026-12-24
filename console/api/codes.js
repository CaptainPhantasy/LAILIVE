import { createAdminFlipspeakHandler } from '../../lib/flipspeak-access.js';
import { fromConsolePage } from '../lib/http.js';
import { getDb, requireAdministrator } from '../lib/wire.js';

// Each company's FlipSpeak crew code: issue it, switch it on or off.
export default { fetch: createAdminFlipspeakHandler({ getDb, requireAdmin: async request => { fromConsolePage(request); return requireAdministrator(request); } }) };
