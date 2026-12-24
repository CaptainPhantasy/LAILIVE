import { sql } from 'drizzle-orm';
import { ensureJobsSchema, jobPath } from './jobs.js';
import { photoCountsFor } from './job-photos.js';
import { inVisit } from './administrator-visits.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// The owner-session view of the job list. The list itself carries no signed
// link, so none is stored or shown in the portal. To open a job, the signed-in
// owner follows ?open=<job id>: the session is checked, a fresh technician link
// is signed for that one job, and the browser is sent to it on this same deployment.
export function createOwnerJobsHandler({ getDb, requireOwner, env = process.env, now = Date.now } = {}) {
  let ready;
  const ensure = () => ready ||= ensureJobsSchema(getDb()).catch(error => { ready = null; throw error; });
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      const who = await requireOwner(request);
      await ensure();
      const open = new URL(request.url).searchParams.get('open');
      if (open !== null) {
        const found = /^[A-Za-z0-9_.:-]{1,64}$/.test(open) ? (await getDb().execute(sql`SELECT id FROM legacy_jobs WHERE job_id=${open}`)).rows[0] : null;
        if (!found) return json({ error: 'No job matches that job id.' }, 404);
        return new Response(null, { status: 303, headers: { Location: jobPath(found.id, { env, now, visit: inVisit(who) }), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
      }
      const rows = (await getDb().execute(sql`SELECT id, job_id, customer_name, service, status, assigned_to, source, photo_checklist, notes, scheduled_at, created_at, to_jsonb(legacy_jobs)->>'customer_phone' AS customer_phone, to_jsonb(legacy_jobs)->>'customer_email' AS customer_email, to_jsonb(legacy_jobs)->>'address' AS address FROM legacy_jobs ORDER BY created_at DESC LIMIT 100`)).rows;
      // How many before and after photos are kept with each job; the pictures themselves stay behind the job's signed link.
      const photos = await photoCountsFor(getDb(), rows.map(row => row.id));
      return json({ jobs: rows.map(row => ({ jobId: row.job_id, customer: row.customer_name, phone: row.customer_phone || '', email: row.customer_email || '', address: row.address || '', service: row.service || '', status: row.status, technician: row.assigned_to || '', source: row.source || '', scheduledAt: row.scheduled_at || null, notes: row.notes || '', photos: { required: row.photo_checklist === true, before: photos.get(row.id)?.before || 0, after: photos.get(row.id)?.after || 0 }, createdAt: row.created_at })) });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The job list could not be loaded.' }, status);
    }
  };
}
