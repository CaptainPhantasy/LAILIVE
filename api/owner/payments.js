import { createPaymentSettingsHandler } from '../../lib/payment-settings.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { ownerSession } from '../../lib/owner-login.js';
import { getDb } from '../../lib/concierge/database.js';

// The owner adds, tests and switches on their own Stripe key here. A change made during an
// administrator's visit is written down as the administrator's, never as the owner's.
const handlerFor = actor => createPaymentSettingsHandler({ getDb, requireAuth: createOwnerAuth(), actor });
const owner = handlerFor('owner'), administrator = handlerFor('administrator');
export default { fetch: request => (ownerSession(request, process.env.RECEPTIONIST_SESSION_SECRET)?.subject === 'administrator' ? administrator : owner)(request) };
