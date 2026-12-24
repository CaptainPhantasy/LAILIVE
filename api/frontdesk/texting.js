import { createTextingHandler } from '../../lib/texting.js';
import { getDb } from '../../lib/concierge/database.js';

// Texts wait only for 9 AM Indiana time, so Vercel Cron calls this just after 9 (the two times
// in vercel.json cover winter and summer). SignalWire reports here what became of each text.
// While texting is switched off it answers without touching the database.
export default { fetch: createTextingHandler({ getDb }) };
