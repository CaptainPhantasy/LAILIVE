import { createJobHandler } from '../../lib/jobs.js';
import { createDispatcher, withDispatch } from '../../lib/dispatch.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// The technician opens one signed link per job. Each tap advances one step and
// writes a receipt; completion emails the owners once.
// A newly created job also goes to the Dispatcher, which works out who to send
// and asks the owner (lib/dispatch.js). The job handler itself is unchanged.
const mail = createOwnerMailer();
export default { fetch: withDispatch(createJobHandler({ getDb, mail }), createDispatcher({ getDb, mail })) };
