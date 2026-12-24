import { createTextingTermsPage } from '../lib/texting-terms.js';
import { getDb } from '../lib/concierge/database.js';

// /texting-terms/: this company's own texting terms, linked from its Book Online page.
export default { fetch: createTextingTermsPage({ getDb }) };
