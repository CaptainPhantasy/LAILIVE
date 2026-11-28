import { createOwnerInvoicesHandler } from '../../lib/owner-invoices.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

// Session-authenticated invoice list and mark-paid action for the owner workspace.
export default { fetch: createOwnerInvoicesHandler({ getDb, requireOwner: createOwnerAuth() }) };
