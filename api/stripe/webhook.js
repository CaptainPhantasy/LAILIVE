import { createStripeWebhookHandler } from '../../lib/stripe-payments.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Stripe calls this when an invoice's pay link is paid. The handler checks
// Stripe's signature on the raw body before it reads anything.
export default { fetch: createStripeWebhookHandler({ getDb, mail: createOwnerMailer() }) };
