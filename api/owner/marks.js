import { createOwnerMarksHandler } from '../../lib/owner-marks.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { quoteWorkFor } from '../../lib/quote-work-runtime.js';

// The owner's choices on workspace items (done, won, lost, cancelled, archived...) and Reopen.
// A job from an accepted quote marked completed may send its invoice (lib/quote-work.js).
const work = quoteWorkFor({ getDb, mail: createOwnerMailer() });
export default { fetch: createOwnerMarksHandler({ getDb, requireOwner: createOwnerAuth(), onJobDone: id => work.jobDone(id) }) };
