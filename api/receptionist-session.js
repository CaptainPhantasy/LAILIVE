import { createNativeReceptionistSession } from '../lib/receptionist-native.js';
import { getStore } from '../lib/concierge/database.js';
import { ownSiteOnly } from '../lib/own-site-only.js';
export default { fetch: ownSiteOnly(createNativeReceptionistSession({ getStore })) };
