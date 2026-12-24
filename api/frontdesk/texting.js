import { createTextingHandler } from '../../lib/texting.js';
import { getDb } from '../../lib/concierge/database.js';

// A text asked for outside the owner's texting hours waits for the first one, so Vercel Cron
// calls this once an hour, in the minute the mailbox check already has the database awake.
// SignalWire reports here what became of each text.
// While texting is switched off it answers without touching the database.
export default { fetch: createTextingHandler({ getDb }) };
