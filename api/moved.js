import { createMovedLinks } from '../lib/moved-links.js';

// Old links that are answered somewhere else now (vercel.json sends them here).
export default { fetch: createMovedLinks() };
