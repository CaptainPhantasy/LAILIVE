import { createOwnerStatusHandler } from '../../lib/owner-status.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';

// Session-authenticated schedule and assistant status for the owner workspace.
export default { fetch: createOwnerStatusHandler({ requireOwner: createOwnerAuth() }) };
