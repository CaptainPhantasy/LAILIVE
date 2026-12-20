import { quoteWorkFor } from '../../lib/quote-work-runtime.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Owner session only: accepted quotes, their drafts, and the billing setting.
export default { fetch: quoteWorkFor({ getDb, mail: createOwnerMailer() }).handler({ requireOwner: createOwnerAuth() }) };
