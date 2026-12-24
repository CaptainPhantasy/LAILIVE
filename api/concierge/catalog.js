import { conciergeHandlers } from '../../lib/concierge/runtime.js'
import { ownSiteOnly } from '../../lib/own-site-only.js';
export default { fetch: ownSiteOnly(conciergeHandlers.catalog) };
