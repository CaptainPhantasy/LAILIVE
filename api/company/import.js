import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { createSiteImportHandler } from '../../lib/site-import.js';

// Reads the company's own website, on the signed-in owner's word, and answers with what it says.
export default { fetch: createSiteImportHandler({ requireOwner: createOwnerAuth() }) };
