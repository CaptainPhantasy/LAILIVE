import { createSilentCloser } from '../lib/silent-closer.js';
import { createOwnerMailer } from '../lib/assistant.js';
import { getDb } from '../lib/concierge/database.js';
import { ownSiteOnly } from '../lib/own-site-only.js';

// The website chat a client embeds with one line. It answers from the client's
// own facts and books onto the client's real calendar.
export default { fetch: ownSiteOnly(createSilentCloser({ getDb, mail: createOwnerMailer() })) };
