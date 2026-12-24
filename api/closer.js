import { createSilentCloser } from '../lib/silent-closer.js';
import { createSiteMailer } from '../lib/site-mail.js';
import { getDb } from '../lib/concierge/database.js';
import { isPractice, practiceChat } from '../lib/practice.js';

// The website chat. It answers from the site's own facts and books onto the real calendar.
export default { fetch: createSilentCloser({ getDb, mail: createSiteMailer(), ...(isPractice() ? { respond: practiceChat } : {}) }) };
