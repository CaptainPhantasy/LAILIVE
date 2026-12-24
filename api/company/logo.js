import { createCompanyLogoHandler } from '../../lib/company-logo.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

export default { fetch: createCompanyLogoHandler({ getDb, requireOwner: createOwnerAuth() }) };
