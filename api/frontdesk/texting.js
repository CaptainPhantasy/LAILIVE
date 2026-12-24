import { createTextingHandler } from '../../lib/texting.js';
import { getDb } from '../../lib/concierge/database.js';

// Every 15 minutes Vercel Cron sends the customer texts that waited for 9 AM, and SignalWire
// reports here what became of each one. Does nothing while texting is switched off.
export default { fetch: createTextingHandler({ getDb }) };
