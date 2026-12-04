import { sql } from 'drizzle-orm';
import { ensureJobsSchema } from './jobs.js';
import { photoCountsFor } from './job-photos.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// The owner-session view of the job list. It returns status only; technician
// links stay in email so a signed URL is never stored in the portal.
export function createOwnerJobsHandler({ getDb, requireOwner } = {}) {
  let ready;
  const ensure = () => ready ||= ensureJobsSchema(getDb()).catch(error => { ready = null; throw error; });
  return async request => {
    try {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      await requireOwner(request);
      await ensure();
      const rows = (await getDb().execute(sql`SELECT id, job_id, customer_name, service, status, assigned_to, source, photo_checklist, created_at FROM legacy_jobs ORDER BY created_at DESC LIMIT 100`)).rows;
      // How many before and after photos are kept with each job; the pictures themselves stay behind the job's signed link.
      const photos = await photoCountsFor(getDb(), rows.map(row => row.id));
      return json({ jobs: rows.map(row => ({ jobId: row.job_id, customer: row.customer_name, service: row.service || '', status: row.status, technician: row.assigned_to || '', source: row.source || '', photos: { required: row.photo_checklist === true, before: photos.get(row.id)?.before || 0, after: photos.get(row.id)?.after || 0 }, createdAt: row.created_at })) });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The job list could not be loaded.' }, status);
    }
  };
}
