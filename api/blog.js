import { createVoiceMemoBlog } from '../lib/voice-memo.js';
import { getDb } from '../lib/concierge/database.js';

// The company's public blog: /blog/ (index), /blog/<slug> (a post),
// /blog/sitemap.xml and /blog/feed.xml, by the rewrites in vercel.json.
// Only posts the owner approved are ever shown.
export default { fetch: createVoiceMemoBlog({ getDb, mail: async () => {} }).site };
