import { createVoiceMemoBlog } from '../../lib/voice-memo.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// The owner's review page for a blog post written from his voice memo:
// edit, approve (publishes it), reject, or take a live post down.
export default { fetch: createVoiceMemoBlog({ getDb, mail: createOwnerMailer() }).review };
