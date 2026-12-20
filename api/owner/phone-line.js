import { createPhoneLineHandler } from '../../lib/phone-line-report.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { createOwnerMailer } from '../../lib/assistant.js';

// Read-only look at the live SignalWire phone line, shown in the workspace and, on request, emailed to the owner.
export default { fetch: createPhoneLineHandler({ requireOwner: createOwnerAuth(), mail: createOwnerMailer() }) };
