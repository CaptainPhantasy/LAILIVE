import { getStore } from '../lib/concierge/database.js';
import { createVoiceReportPdfHandler } from '../lib/voice-report-pdf.js';
import { ownSiteOnly } from '../lib/own-site-only.js';
export default { fetch: ownSiteOnly(createVoiceReportPdfHandler({ getStore })) };
