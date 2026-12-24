import { createCompanyDetailsHandler } from '../../lib/company-details.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

export default { fetch: createCompanyDetailsHandler({ getDb, requireOwner: createOwnerAuth() }) };
