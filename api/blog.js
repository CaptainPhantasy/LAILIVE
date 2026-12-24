import { createBlog } from '../lib/blog.js';
import { getDb } from '../lib/concierge/database.js';

// The public blog: /blog/ (index), /blog/<slug> (a post), /blog/sitemap.xml and
// /blog/feed.xml, by the rewrites in vercel.json.
export default { fetch: createBlog({ getDb }) };
