import { createSignoffHandler } from '../../lib/signoffs.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { quoteWorkFor } from '../../lib/quote-work-runtime.js';

// The customer types their name on a delivered document. The signature is a
// stored receipt and a signed PDF; no third-party signing service is involved.
// Signing a quote also accepts it, which drafts the owner's job and invoice.
const mail = createOwnerMailer();
export default { fetch: createSignoffHandler({ getDb, mail, quoteWork: quoteWorkFor({ getDb, mail }) }) };
