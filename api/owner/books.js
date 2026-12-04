import { createBooks } from '../../lib/books.js';
import { createOwnerMailer, secretMatches } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Books That Balance Themselves: Vercel Cron on the 1st (CRON_SECRET) emails last month's
// ledger, totals by category and receipt files to the company's own owner addresses, once.
export default { fetch: createBooks({ getDb, mail: createOwnerMailer() }).handler({ secretMatches }) };
