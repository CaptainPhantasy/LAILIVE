import { createJobHandler } from '../../lib/jobs.js';
import { createDispatcher, withDispatch } from '../../lib/dispatch.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';
import { createTexting } from '../../lib/texting.js';
import { quoteWorkFor } from '../../lib/quote-work-runtime.js';

// The technician opens one signed link per job. Each tap advances one step and
// writes a receipt; completion emails the owners once.
// A newly created job also goes to the Dispatcher, which works out who to send
// and asks the owner (lib/dispatch.js). The job handler itself is unchanged.
// A job from an accepted quote also takes extra work found on site, and its completion
// may send the quote's invoice when the owner's billing setting says so (lib/quote-work.js).
const mail = createOwnerMailer();
export default { fetch: withDispatch(createJobHandler({ getDb, mail, quoteWork: quoteWorkFor({ getDb, mail }), texting: createTexting({ getDb }) }), createDispatcher({ getDb, mail })) };
