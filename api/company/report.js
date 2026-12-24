import { createOwnerValueReportHandler, createValueReport } from '../../lib/value-report.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { createOwnerAuth } from '../../lib/concierge/auth.js';
import { getDb } from '../../lib/concierge/database.js';

const report = createValueReport({ getDb, mail: createOwnerMailer() });
export default { fetch: createOwnerValueReportHandler({ report, requireOwner: createOwnerAuth() }) };
