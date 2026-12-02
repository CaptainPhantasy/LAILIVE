import { createPaymentSettingsHandler } from '../../lib/payment-settings.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// The owner adds, tests and switches on their own Stripe key here.
export default { fetch: createPaymentSettingsHandler({ getDb, requireAuth: createOwnerAuth(), actor: 'owner' }) };
