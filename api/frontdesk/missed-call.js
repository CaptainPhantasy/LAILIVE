import { createMissedCallLiveHandler } from '../../lib/missed-call-live.js';
import { getDb } from '../../lib/concierge/database.js';
import { ownSiteOnly } from '../../lib/own-site-only.js';

export default { fetch: ownSiteOnly(createMissedCallLiveHandler({ getDb })) };
