import { createAdminLoginHandler } from '../../lib/platform-admin.js';

// Separate platform-console sign-in. It never grants the tenant owner workspace.
export default { fetch: createAdminLoginHandler() };
