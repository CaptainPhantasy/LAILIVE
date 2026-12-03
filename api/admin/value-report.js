import { createAdminValueReportHandler, createValueReport } from '../../lib/value-report.js';
import { createOwnerMailer } from '../../lib/assistant.js';
import { createAdminAuth } from '../../lib/platform-admin.js';
import { getDb } from '../../lib/concierge/database.js';

// Console: preview this deployment's monthly client report, or send a test copy to the
// platform owner. The cron route (api/owner/value-report.js) still sends the real one.
const report = createValueReport({ getDb, mail: createOwnerMailer() });
export default { fetch: createAdminValueReportHandler({ report, requireAdmin: createAdminAuth() }) };
