import { versionInfo } from '../../lib/version.js';
export default { fetch: () => Response.json({ ...versionInfo(), part: 'console' }, { headers: { 'Cache-Control': 'no-store' } }) };
