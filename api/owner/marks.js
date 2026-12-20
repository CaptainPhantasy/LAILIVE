import { createOwnerMarksHandler } from '../../lib/owner-marks.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// The owner's choices on workspace items (done, won, lost, cancelled, archived...) and Reopen.
export default { fetch: createOwnerMarksHandler({ getDb, requireOwner: createOwnerAuth() }) };
