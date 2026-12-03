import { createAdminStatusHandler } from '../../lib/platform-admin.js';

// Tells the console page whether this browser's /owner sign-in may open it. The platform
// console has no password of its own.
export default { fetch: createAdminStatusHandler() };
