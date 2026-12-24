import { randomUUID } from 'node:crypto';
import { textingCompany } from './texting.js';
import { TEXTS, hourLabel, textLine } from './texting-rules.js';
import { ownerRecipients, mailOwners } from './company-record.js';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { secretMatches } from './assistant.js';
import { signOwnerToken, readOwnerToken } from './owner-documents-core.js';
import { readLink } from './administrator-visits.js';
import { ensureJobPhotoSchema, listJobPhotos, photoCounts, saveJobPhoto, jobPhotoResponse, jobChecklist, photoHold, photoSection, PHOTO_STYLES, MAX_UPLOAD_BYTES } from './job-photos.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const bounded = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The request body as bytes, refusing anything over the limit while it is still arriving.
const readBytes = async (request, limit) => {
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value?.byteLength || 0;
    if (size > limit) { try { await reader.cancel(); } catch { /* already gone */ } return null; }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
};
export const JOB_STATUSES = ['scheduled', 'en_route', 'on_site', 'working', 'done'];
// A job the owner cancelled has no next step (it is not in JOB_STATUSES, and must not wrap to the first one).
const nextStatus = status => JOB_STATUSES.includes(status) ? JOB_STATUSES[JOB_STATUSES.indexOf(status) + 1] || null : null;
const page = (html, status = 200) => new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Job</title><style>body{font:18px system-ui;max-width:640px;margin:24px auto;padding:16px}h1{font-size:1.4em}ol{padding-left:1.2em}button,a.button{display:block;width:100%;box-sizing:border-box;padding:16px;margin:10px 0;font:18px system-ui;border-radius:8px;border:1px solid #ccc;background:#fff}button:hover{background:#f2f2f2}p{overflow-wrap:anywhere}p.notes{white-space:pre-wrap;padding:12px 14px;border-left:3px solid #ccc;background:#f7f7f7}${PHOTO_STYLES}</style>${html}</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' blob:; script-src 'self'; form-action 'self'; frame-ancestors 'none'" } });

// The signed technician link for one job. The owner workspace asks for a fresh one when the
// signed-in owner opens a job, so no signed link is ever stored or listed.
// jobPath is the same page as a path, for a redirect inside the app: it stays on the deployment
// the owner is signed in to (a preview stays on the preview). jobLink is the full address for email.
export const jobPath = (id, { env = process.env, now = Date.now, visit = {} } = {}) => `/api/frontdesk/jobs?token=${signOwnerToken({ id, scope: 'job', ...visit, exp: now() + 7 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET)}`;
export const jobLink = (id, { env = process.env, now = Date.now } = {}) => `${new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin}${jobPath(id, { env, now })}`;
// When the job is, as the owner and the technician say it: Indiana time, no machine format.
// The zone letters (EST or EDT) keep the two 1:30 AM hours apart on the night the clocks go back.
export const jobTime = value => {
  const time = value ? new Date(value) : null;
  if (!time || Number.isNaN(time.getTime())) return '';
  const part = options => time.toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', ...options });
  return `${part({ weekday: 'long', month: 'long', day: 'numeric' })} at ${part({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })} (Indiana time)`;
};

const NOT_TEXTED = { no_phone: 'there is no phone number we can text on this job', no_permission: 'they have not agreed to texts', person_limit: 'they already had several texts today', daily_limit: 'today\'s limit on texts was reached' };

// A technician opens one signed link per job. Each tap advances exactly one step
// and writes a receipt; completion emails the owners once.
// The job tables are created lazily. The owner job list reads the same tables, so
// it calls this before its first query: a fresh deployment has no tables yet, and a
// missing-table error would take down the whole owner workspace.
export async function ensureJobsSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_jobs (id uuid PRIMARY KEY, job_id text NOT NULL UNIQUE, customer_name text NOT NULL, customer_phone text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '', service text NOT NULL DEFAULT '', assigned_to text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', status text NOT NULL, scheduled_at timestamptz, done_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw(`ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT ''`));
  await db.execute(sql.raw(`ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT ''`));
  await db.execute(sql.raw('ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS scheduled_at timestamptz'));
  // Before and after photos are part of a job made from now on. A job that already existed
  // keeps the flow it started with: it can take photos, but is never held up for them.
  await db.execute(sql.raw('ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS photo_checklist boolean NOT NULL DEFAULT false'));
  // The customer the job is for. Photos are shown to a customer only on a document addressed to this same address.
  await db.execute(sql.raw(`ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS customer_email text NOT NULL DEFAULT ''`));
  await ensureJobPhotoSchema(db);
  // What links a job back to the lead that started it (lib/lead-source.js): the inquiry it
  // came from when that is known, or the customer's email, which finds their inquiry.
  await db.execute(sql.raw(`ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS inquiry_id text NOT NULL DEFAULT ''`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_job_events (id bigserial PRIMARY KEY, job uuid NOT NULL, status text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now())`));
  for (const table of ['legacy_jobs', 'legacy_job_events']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}

// Extra work found on a job that came from an accepted quote, as the technician page lists it.
async function extrasOnJob(db, jobId) {
  try {
    if (!(await db.execute(sql`SELECT to_regclass('public.legacy_job_extras') IS NOT NULL AS present`)).rows[0]?.present) return null;
    const linked = (await db.execute(sql`SELECT 1 FROM legacy_quote_links WHERE kind='job' AND target=${jobId}::uuid`)).rows.length > 0;
    if (!linked) return null;
    return (await db.execute(sql`SELECT description, qty, unit_price, status FROM legacy_job_extras WHERE job=${jobId}::uuid ORDER BY created_at`)).rows;
  } catch { return null; }
}

export function createJobHandler({ getDb, mail, env = process.env, now = Date.now, quoteWork = null, texting = null } = {}) {
  const owners = ownerRecipients({ getDb, env, now });
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= ensureJobsSchema(db()).catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const link = id => jobLink(id, { env, now });
  const getRow = async id => (await db().execute(sql`SELECT * FROM legacy_jobs WHERE id=${id}::uuid`)).rows[0];
  const getByJobId = async jobId => (await db().execute(sql`SELECT * FROM legacy_jobs WHERE job_id=${jobId}`)).rows[0];
  const listLink = () => `${origin()}/api/frontdesk/jobs?list=${signOwnerToken({ scope: 'jobs-list', exp: now() + 7 * 86400000 }, env.RECEPTIONIST_SESSION_SECRET)}`;
  const listView = rows => page(`<h1>Jobs</h1>${rows.length ? `<ol>${rows.map(row => `<li><b>${esc(row.customer_name)}</b> · ${esc(row.status.replace('_', ' '))}${row.assigned_to ? ` · ${esc(row.assigned_to)}` : ''}<br><small>${esc(row.job_id)} · ${esc(row.service || 'service not supplied')} · ${esc(jobTime(row.scheduled_at) || 'time not set')}</small><br><a class="button" href="${esc(link(row.id))}">Open job</a></li>`).join('')}</ol>` : '<p>No jobs yet.</p>'}<p><small>This link is owner-only and expires in seven days. Nothing is emailed to a customer.</small></p>`);

  // The job page: who and where, the checklist, the photos kept with the job, and the one next step.
  // A step that needs a photo says so instead of offering the button.
  const view = async (row, tokenValue, message = '', status = 200) => {
    const next = nextStatus(row.status);
    const photos = await listJobPhotos(db(), row.id), counts = photoCounts(photos), required = row.photo_checklist === true;
    const hold = photoHold(row.status, counts, required);
    const steps = jobChecklist(row.status, counts, required).map(step => `<li class="${step.done ? 'done' : step.detail === 'needed' ? 'need' : ''}"><span>${esc(step.label)}</span><span class="state">${step.done ? (step.detail ? esc(step.detail) : 'Done') : esc(step.detail || 'To do')}</span></li>`).join('');
    return page(`<h1>${esc(row.customer_name)}</h1>${message ? `<p role="status"><b>${esc(message)}</b></p>` : ''}
      <p>${esc(row.service || 'Service not supplied')}<br>${esc(row.address || 'Address not supplied')}<br>${esc(row.customer_phone || '')}</p>
      <p>When: <b>${esc(jobTime(row.scheduled_at) || 'Time not set')}</b></p>
      ${row.notes ? `<p class="notes">Notes: ${esc(row.notes)}</p>` : ''}
      <p>Status: <b>${esc(row.status.replace('_', ' '))}</b>${row.assigned_to ? ` · ${esc(row.assigned_to)}` : ''}</p>
      <ol class="steps" aria-label="Job checklist">${steps}</ol>
      ${next ? (hold ? `<p class="hold">${esc(hold)}</p>` : `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><button name="action" value="advance">Mark ${esc(next.replace('_', ' '))}</button></form>`) : row.status === 'cancelled' ? '<p><b>The owner cancelled this job.</b> Do not go out for it. If that is a mistake, call the office.</p>' : row.status === 'draft' ? '<p><b>This job is not on the schedule yet.</b> The owner schedules it first.</p>' : '<p>This job is complete.</p>'}
      ${photoSection({ status: row.status, counts, photos, required, tokenValue, canAdd: row.status !== 'cancelled' })}
      ${await extrasSection(row, tokenValue)}
      <p><small>Every step is recorded. ${texting?.on ? 'Marking en route texts the customer, if they agreed to texts.' : 'Nothing is sent to the customer by this page.'}</small></p><script src="/job-photos.js" defer></script>`, status);
  };

  // On a job from an accepted quote, the technician can add extra work found on site. On a
  // fixed price it waits for the owner's approval before it is billed.
  async function extrasSection(row, tokenValue) {
    if (!quoteWork || ['cancelled', 'draft'].includes(row.status)) return '';
    const extras = await extrasOnJob(db(), row.id);
    if (extras === null) return '';
    const said = { pending: 'waiting for the owner', approved: 'approved', declined: 'declined by the owner' };
    const list = extras.length ? `<ul>${extras.map(extra => `<li>${esc(extra.qty)} x ${esc(extra.description)} at $${esc(extra.unit_price)} each: ${esc(said[extra.status] || extra.status)}</li>`).join('')}</ul>` : '';
    return `<h2>Extra work found</h2>${list}${row.status === 'done' ? '' : `<form method="post"><input type="hidden" name="token" value="${esc(tokenValue)}"><input type="hidden" name="action" value="extra"><label>What was it<input name="description" maxlength="200" required style="display:block;width:100%;box-sizing:border-box;padding:10px;font:18px system-ui"></label><label>How many<input name="qty" inputmode="decimal" value="1" required style="display:block;width:100%;box-sizing:border-box;padding:10px;font:18px system-ui"></label><label>Price for each, in dollars<input name="unit_price" inputmode="decimal" required style="display:block;width:100%;box-sizing:border-box;padding:10px;font:18px system-ui"></label><button>Add extra work</button></form><p><small>On a fixed-price job the owner approves extra work before it is billed. Nothing is sent to the customer from here.</small></p>`}`;
  }

  async function advance(row, tokenValue) {
    const next = nextStatus(row.status);
    if (!next) return view(row, tokenValue, row.status === 'cancelled' ? 'The owner cancelled this job, so it cannot move forward.' : 'This job is already complete.', row.status === 'cancelled' ? 409 : 200);
    // The photo steps are part of the job: the server holds the step, not only the page.
    const held = photoHold(row.status, photoCounts(await listJobPhotos(db(), row.id)), row.photo_checklist === true);
    if (held) return view(row, tokenValue, held, 409);
    const updated = await db().execute(sql`UPDATE legacy_jobs SET status=${next},updated_at=now(),done_at=${next === 'done' ? sql`now()` : sql`done_at`} WHERE id=${row.id}::uuid AND status=${row.status} RETURNING *`);
    if (!updated.rows.length) return view(await getRow(row.id), tokenValue, 'Another update landed first; this page was refreshed.');
    const fresh = updated.rows[0];
    try { await db().execute(sql`INSERT INTO legacy_job_events(job,status) VALUES (${row.id}::uuid,${next})`); } catch { /* the status is authoritative */ }
    // On the way: one text, only to a customer who agreed to texts, and the technician is told
    // plainly whether it went.
    let told = '';
    if (next === 'en_route' && texting?.on) {
      const company = await textingCompany({ getDb, env }).catch(() => ({ name: '' }));
      const result = company.name ? await texting.send({ key: `job:${row.id}:en_route`, kind: 'on_the_way', phone: fresh.customer_phone, body: TEXTS.onTheWay(company.name, textLine(fresh.assigned_to, 40), company.phone), sameDay: true }) : { state: 'failed' };
      const why = result.hours ? `texts go out only between ${hourLabel(result.hours.opens)} and ${hourLabel(result.hours.closes)}` : NOT_TEXTED[result.reason] || 'the text could not be sent';
      told = result.state === 'accepted' ? ' A text to the customer is on its way.' : ` The customer was not texted: ${why}. Call if they need to know.`;
    }
    if (next === 'done') {
      const kept = photoCounts(await listJobPhotos(db(), row.id).catch(() => []));
      const photoLine = kept.before + kept.after ? `Photos kept with the job: ${kept.before} before, ${kept.after} after. See them on the job page:` : 'No photos were taken for this job. The job page:';
      try { await Promise.all((await owners()).map(to => mail({ to, subject: `Job complete: ${fresh.customer_name}`, body: `Job ${fresh.job_id} is marked complete.\n\n${fresh.customer_name}\n${fresh.service}\n${fresh.address}\n${fresh.assigned_to ? `Technician: ${fresh.assigned_to}` : ''}\n\n${photoLine}\n${link(fresh.id)}\n\nThis is a status record, not a customer invoice.` }))); } catch { /* completion stands even when mail fails */ }
      // A job from an accepted quote may send its invoice now, if the owner's billing setting says so.
      if (quoteWork) { try { await quoteWork.jobDone(row.id); } catch { /* the job is done either way; the invoice waits in the workspace */ } }
    }
    return view(fresh, tokenValue, next === 'done' ? 'Job marked complete.' : `Marked ${next.replace('_', ' ')}.${told}`);
  }

  return async request => {
    try {
      await ensure();
      const url = new URL(request.url);
      if (request.method === 'GET') {
        if (url.searchParams.has('list')) {
          const access = readOwnerToken(url.searchParams.get('list'), env.RECEPTIONIST_SESSION_SECRET, now());
          if (!access || access.scope !== 'jobs-list') return page('<h1>This link is not valid</h1>', 401);
          const rows = (await db().execute(sql`SELECT * FROM legacy_jobs ORDER BY created_at DESC LIMIT 100`)).rows;
          return listView(rows);
        }
        const access = await readLink(url.searchParams.get('token'), { getDb, env, now });
        if (!access || access.scope !== 'job' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
        const row = await getRow(access.id);
        if (!row) return page('<h1>Job not found</h1>', 404);
        if (url.searchParams.has('photo')) return (await jobPhotoResponse(db(), { jobId: row.id, photoId: url.searchParams.get('photo') })) || page('<h1>Photo not found</h1>', 404);
        const kept = { before: 'Before photo kept with this job.', after: 'After photo kept with this job.', 'extra-pending': 'Extra work added. It is a fixed-price job, so the owner approves it before it is billed.', 'extra-billed': 'Extra work added. It goes on the job\'s invoice.' }[url.searchParams.get('kept')] || '';
        return view(row, url.searchParams.get('token'), kept);
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      // A photo upload is a multipart form and may be a few megabytes; everything else stays small.
      const upload = (request.headers.get('content-type') || '').includes('multipart/form-data');
      if (Number(request.headers.get('content-length') || 0) > (upload ? MAX_UPLOAD_BYTES : 16000)) return upload ? page('<h1>That photo is too large</h1><p>Go back and take it again with the camera button; the page shrinks it before sending.</p>', 413) : json({ error: 'Too large.' }, 413);
      if (request.headers.get('content-type')?.includes('application/json')) {
        if (!env.JOBS_SECRET && !env.RECEPTIONIST_WEBHOOK_SECRET) return json({ error: 'Not authorized.' }, 401);
        if (!frontdeskSecret(request).some(value => secretMatches(value, env.JOBS_SECRET || env.RECEPTIONIST_WEBHOOK_SECRET))) return json({ error: 'Not authorized.' }, 401);
        const raw = await request.text();
        if (Buffer.byteLength(raw) > 16000) return json({ error: 'Too large.' }, 413);
        const input = JSON.parse(raw);
        if (input.action === 'list') {
          const listUrl = listLink();
          const notified = await mailOwners(owners, mail, { subject: 'Job list link', body: `Owner-only job list, valid for seven days:\n${listUrl}\n\nNothing was sent to a customer.` });
          return json({ ok: true, url: listUrl, notified });
        }
        if (input.action === 'assign') {
          const jobId = bounded(input.job_id, 64), technician = bounded(input.technician, 120);
          if (!technician) return json({ error: 'A technician name is required.' }, 400);
          const job = await getByJobId(jobId);
          if (!job) return json({ error: 'No job matches that job id.' }, 404);
          await db().execute(sql`UPDATE legacy_jobs SET assigned_to=${technician},updated_at=now() WHERE id=${job.id}::uuid`);
          try { await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${job.id}::uuid,'assigned',${technician})`); } catch { /* the assignment is authoritative */ }
          try { await Promise.all((await owners()).map(to => mail({ to, subject: `Job assigned: ${job.customer_name}`, body: `Job ${job.job_id} is assigned to ${technician}.\n\n${job.customer_name} · ${job.service || 'service not supplied'}\n${job.address || ''}\n\nThe technician link is unchanged and was sent when the job was created. Nothing was sent to the customer.` }))); } catch { /* the assignment stands when mail fails */ }
          return json({ ok: true, job_id: job.job_id, technician });
        }
        if (input.action && input.action !== 'create') return json({ error: 'Unknown action.' }, 400);
        const jobId = bounded(input.job_id, 64), name = bounded(input.customer_name, 120);
        if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(jobId) || !name) return json({ error: 'A job id and customer name are required.' }, 400);
        if (await getByJobId(jobId)) return json({ error: 'A job with that id already exists.' }, 409);
        const inquiryId = bounded(input.inquiry_id, 36), customerEmail = bounded(input.customer_email, 254).toLowerCase();
        if (inquiryId && !/^[a-f0-9-]{36}$/.test(inquiryId)) return json({ error: 'The inquiry id is not valid.' }, 400);
        if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) return json({ error: 'The customer email is not valid.' }, 400);
        const id = randomUUID();
        await db().execute(sql`INSERT INTO legacy_jobs(id,job_id,customer_name,customer_email,customer_phone,address,service,assigned_to,notes,source,inquiry_id,photo_checklist,status,scheduled_at) VALUES (${id}::uuid,${jobId},${name},${customerEmail},${bounded(input.customer_phone, 40)},${bounded(input.address, 200)},${bounded(input.service, 120)},${bounded(input.assigned_to, 120)},${bounded(input.notes, 1000)},${bounded(input.source, 120)},${inquiryId},${input.photos !== false},'scheduled',${input.scheduled_at ? String(input.scheduled_at) : null}::timestamptz)`);
        try { await db().execute(sql`INSERT INTO legacy_job_events(job,status) VALUES (${id}::uuid,'scheduled')`); } catch { /* the job row is authoritative */ }
        const jobLink = link(id);
        const notified = await mailOwners(owners, mail, { subject: `Job created: ${name}`, body: `A job was created and the technician link is ready.\n\n${jobId}\n${name}\n${bounded(input.service, 120)}\n${bounded(input.address, 200)}\n\nTechnician page:\n${jobLink}\n\nNothing was sent to the customer.` });
        return json({ ok: true, id, job_id: jobId, status: 'scheduled', notified });
      }
      // The body is read with a hard limit, so an oversized upload is cut off instead of buffered.
      const raw = await readBytes(request, upload ? MAX_UPLOAD_BYTES : 16000);
      if (raw === null) return page('<h1>That photo is too large</h1><p>Go back and take it again with the camera button; the page shrinks it before sending.</p>', 413);
      const form = await new Response(raw, { headers: { 'content-type': request.headers.get('content-type') || '' } }).formData();
      const access = await readLink(form.get('token'), { getDb, env, now });
      if (!access || access.scope !== 'job' || !/^[a-f0-9-]{36}$/.test(access.id || '')) return page('<h1>This link is not valid</h1>', 401);
      const row = await getRow(access.id);
      if (!row) return page('<h1>Job not found</h1>', 404);
      if (form.get('action') === 'photo') {
        const file = form.get('photo'), slot = String(form.get('slot') || '');
        if (row.status === 'cancelled') return view(row, form.get('token'), 'The owner cancelled this job; no photos are needed.', 409);
        if (slot === 'after' && !['working', 'done'].includes(row.status)) return view(row, form.get('token'), 'After photos are taken once the work is under way.', 409);
        if (slot === 'before' && row.status === 'done') return view(row, form.get('token'), 'This job is complete; before photos can no longer be added.', 409);
        const bytes = file && typeof file.arrayBuffer === 'function' ? Buffer.from(await file.arrayBuffer()) : null;
        const saved = await saveJobPhoto(db(), { jobId: row.id, slot, bytes, uploadId: String(form.get('upload_id') || '') });
        if (saved.ok && !saved.replayed) { try { await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${row.id}::uuid,${`${slot}_photo`},${saved.id})`); } catch { /* the photo is kept even when the receipt is not */ } }
        // A kept photo answers with a redirect to the job page, so refreshing that page or going back
        // does not send the photo again. A refused one shows why on the page it was sent from.
        // A technician's link names whose it is (`as`); the redirect keeps it, so the dispatch gate
        // still checks the next page and its buttons once the job is given to someone else.
        if (saved.ok) return new Response(null, { status: 303, headers: { Location: `/api/frontdesk/jobs?token=${encodeURIComponent(form.get('token'))}${url.searchParams.has('as') ? `&as=${encodeURIComponent(url.searchParams.get('as'))}` : ''}&kept=${slot}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
        return view(row, form.get('token'), saved.error, saved.status);
      }
      if (form.get('action') === 'extra' && quoteWork) {
        if (['cancelled', 'draft', 'done'].includes(row.status)) return view(row, form.get('token'), 'Extra work can be added only while the job is on the schedule.', 409);
        const added = await quoteWork.addExtra(row.id, { description: String(form.get('description') || ''), qty: String(form.get('qty') || '1'), unitPrice: String(form.get('unit_price') || ''), by: 'technician' });
        // Kept extra work answers with a redirect, like a kept photo, so refreshing the page
        // does not add the same work twice. The job page then says what happens to it.
        if (added.ok) return new Response(null, { status: 303, headers: { Location: `/api/frontdesk/jobs?token=${encodeURIComponent(form.get('token'))}${url.searchParams.has('as') ? `&as=${encodeURIComponent(url.searchParams.get('as'))}` : ''}&kept=${added.status === 'pending' ? 'extra-pending' : 'extra-billed'}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
        return view(row, form.get('token'), added.error, added.status);
      }
      if (form.get('action') !== 'advance') return page('<h1>Unknown action</h1>', 400);
      return advance(row, form.get('token'));
    } catch { return json({ error: 'The job action could not be completed.' }, 500); }
  };
}
