import { getStore } from '../lib/concierge/database.js';
import { createVoiceReportHandler } from '../lib/voice-report.js';
import { createVoiceReportGeneration } from '../lib/voice-report-generation.js';
import { ownSiteOnly } from '../lib/own-site-only.js';

export default { fetch: ownSiteOnly(createVoiceReportHandler({ getStore, generate: createVoiceReportGeneration() })) };
