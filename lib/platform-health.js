import { versionInfo } from './version.js';
import { sql } from 'drizzle-orm';
import { submittedByVisitor } from './concierge/store.js';

// The platform console's health card: the newest result of every scheduled
// check (site, certificate, and the outside services clients depend on), the
// incidents still open, and what this deployment's company did in 30 days.
// Read-only. A table that does not exist yet reads as "no data", not as zero.
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const missing = error => ['42P01', '42703'].includes(error?.code || error?.cause?.code);
async function rows(db, query) { try { return (await db.execute(query)).rows; } catch (error) { if (missing(error)) return null; throw error; } }
async function count(db, query) { const result = await rows(db, query); return result ? Number(result[0]?.n ?? 0) : null; }

// The newest result of each check and the incidents still open. Nothing here counts or
// names a customer, so it is also what the platform console may be told about an install.
export async function readInstallChecks(db, now = Date.now()) {
  const since = new Date(now - 3 * 86400000).toISOString();
  const [checks, incidents] = await Promise.all([
    rows(db, sql`SELECT DISTINCT ON (kind, target) kind, target, ok, detail, created_at FROM legacy_monitor_checks WHERE created_at > ${since}::timestamptz ORDER BY kind, target, created_at DESC`),
    rows(db, sql`SELECT kind, target, detail, opened_at FROM legacy_monitor_incidents WHERE recovered_at IS NULL ORDER BY opened_at DESC LIMIT 20`),
  ]);
  // Failing checks first, so a problem never sits under a dozen passing rows.
  const latest = (checks || []).map(row => ({ kind: row.kind, target: row.target, ok: Boolean(row.ok), detail: row.detail, at: new Date(row.created_at).toISOString() }))
    .sort((a, b) => Number(a.ok) - Number(b.ok));
  const lastRun = latest.reduce((max, row) => (row.at > max ? row.at : max), '');
  return {
    checks: latest,
    failing: latest.filter(row => !row.ok).length,
    incidents: (incidents || []).map(row => ({ kind: row.kind, target: row.target, detail: row.detail, since: new Date(row.opened_at).toISOString() })),
    lastRun: lastRun || null,
  };
}

export async function readPlatformHealth(db, now = Date.now()) {
  const month = new Date(now - 30 * 86400000).toISOString();
  const [health, calls, documents, paidCents, inquiries] = await Promise.all([
    readInstallChecks(db, now),
    // One call can write several events (a report plus a request), so calls are
    // counted by their call id; an event without one counts once on its own.
    count(db, sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND created_at > ${month}::timestamptz`),
    count(db, sql`SELECT count(*)::int AS n FROM legacy_owner_documents WHERE status IN ('sent','signed') AND delivered_at > ${month}::timestamptz`),
    count(db, sql`SELECT coalesce(sum(amount_cents),0)::bigint AS n FROM legacy_invoices WHERE status='paid' AND paid_at > ${month}::timestamptz`),
    count(db, sql`SELECT count(*)::int AS n FROM legacy_inquiries i WHERE ${submittedByVisitor} AND i.created_at > ${month}::timestamptz`),
  ]);
  return { ...health, activity30d: { calls, documentsSent: documents, paidCents, inquiries } };
}

export function createAdminHealthHandler({ getDb, requireAdmin, now = Date.now } = {}) {
  return async request => {
    try {
      await requireAdmin(request);
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      return json({ ...(await readPlatformHealth(getDb(), now())), running: versionInfo() });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'Platform health could not be read.' }, status);
    }
  };
}
