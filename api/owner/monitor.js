import { createMonitor } from '../../lib/monitoring.js';
import { createOwnerMailer, secretMatches } from '../../lib/assistant.js';
import { getDb } from '../../lib/concierge/database.js';

// Called hourly by Vercel Cron with CRON_SECRET. It checks the live site, TLS and
// the outside services clients depend on (email, phone line, AI credit, intake), writes
// alerts owners about new failures (retrying pending mail), verifies the bounded
// application export's integrity, and emails the receipt on the 1st.
const monitor = createMonitor({ getDb, mail: createOwnerMailer() });
const DAILY_HOUR_UTC = 11;

export default {
  async fetch(request) {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    if (!secretMatches(token, process.env.CRON_SECRET)) return Response.json({ error: 'Not authorized.' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
    try {
      // Runs every hour at :41. Service and page checks alert each hour; the
      // export runs once a day at 11:41 UTC and the receipt on the 1st at that hour.
      const at = new Date();
      const full = at.getUTCHours() === DAILY_HOUR_UTC;
      const daily = await monitor.daily({ full });
      const monthly = full && at.getUTCDate() === 1 ? await monitor.emailReceipt() : null;
      return Response.json({ daily, monthly: Boolean(monthly), monthly_email_accepted: Boolean(monthly) }, { status: daily.alerts.pending ? 502 : 200, headers: { 'Cache-Control': 'no-store' } });
    } catch {
      return Response.json({ error: 'The monitoring run could not be completed.' }, { status: 500, headers: { 'Cache-Control': 'no-store' } });
    }
  },
};
