import { createPaymentSettingsHandler } from '../../lib/payment-settings.js';
import { createAdminAuth } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// The platform admin can do the same for this deployment's company.
export default { fetch: createPaymentSettingsHandler({ getDb, requireAuth: createAdminAuth(), actor: 'admin' }) };
