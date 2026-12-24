import { sql } from 'drizzle-orm';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// Recent owner-facing activity. Each source is read independently; a table that
// has not been created yet yields an empty section instead of failing the page.
export function createOwnerActivityHandler({ getDb, requireOwner } = {}) {
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      const db = getDb();
      const attempt = async query => { try { return (await db.execute(query)).rows; } catch { return []; } };
      const [calls, bookings, reviews, followups] = await Promise.all([
        attempt(sql`SELECT id, kind, channel, visitor_name, contact, question, summary, created_at FROM legacy_assistant_events ORDER BY created_at DESC LIMIT 30`),
        attempt(sql`SELECT request_id, starts_at, ends_at, status FROM legacy_live_bookings ORDER BY starts_at DESC LIMIT 25`),
        attempt(sql`SELECT id, job_id, customer_name, status, rating, feedback, created_at FROM legacy_review_requests ORDER BY created_at DESC LIMIT 25`),
        attempt(sql`SELECT s.id, s.step, s.subject, s.status, s.due_at, to_jsonb(s)->>'stop_reason' AS stop_reason, c.name, c.email FROM legacy_followup_steps s JOIN legacy_inquiries i ON i.id=s.inquiry_id JOIN legacy_contacts c ON c.id=i.contact_id ORDER BY s.due_at DESC LIMIT 25`),
      ]);
      return json({ calls, bookings, reviews, followups });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The activity list could not be loaded.' }, status);
    }
  };
}
