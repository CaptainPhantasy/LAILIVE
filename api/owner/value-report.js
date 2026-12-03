import { createValueReport, createValueReportHandler } from '../../lib/value-report.js';
import { createOwnerMailer, secretMatches } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Monthly client value report: Vercel Cron on the 1st (CRON_SECRET). Counts what the
// platform recorded last month and emails it to the company's own owner addresses.
const report = createValueReport({ getDb, mail: createOwnerMailer() });

export default { fetch: createValueReportHandler({ report, secretMatches }) };
