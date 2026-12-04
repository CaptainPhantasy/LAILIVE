import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createJobHandler, jobTime } from '../lib/jobs.js';
import { createOwnerJobsHandler } from '../lib/owner-jobs.js';

// Owner lane ISSUE-010 (2026-12-03): the workspace listed jobs as text with no way to open one,
// and the technician page left out the scheduled time and the notes saved with the job.

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' }; // steward:allow
const create = body => new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify(body) });
const signedOut = async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; };

async function world() {
  const pg = new PGlite(); const db = drizzle(pg);
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env });
  // 2026-12-05 23:30 UTC is Saturday, December 5 at 6:30 PM in Indianapolis.
  assert.equal((await jobs(create({ job_id: 'JOB-1001', customer_name: 'Marian Okafor', service: 'Receptionist setup call', address: '412 Walnut St', customer_phone: '+18125550111', scheduled_at: '2026-12-05T23:30:00Z', notes: 'Walk through the phone menu & after-hours rules. <b>Gate code 4411</b>' }))).status, 200);
  assert.equal((await jobs(create({ job_id: 'JOB-1002', customer_name: 'Priya Raman', service: 'Online booking setup' }))).status, 200);
  const owner = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }), env });
  return { pg, db, jobs, owner, close: () => pg.close() };
}

test('the workspace job list carries the time and notes, and still no signed link', async () => {
  const w = await world();
  try {
    const body = await (await w.owner(new Request('https://legacyai.space/api/owner/jobs'))).json();
    const first = body.jobs.find(job => job.jobId === 'JOB-1001'), second = body.jobs.find(job => job.jobId === 'JOB-1002');
    assert.equal(new Date(first.scheduledAt).toISOString(), '2026-12-05T23:30:00.000Z');
    assert.match(first.notes, /^Walk through the phone menu/);
    assert.equal(second.scheduledAt, null);
    assert.equal(second.notes, '');
    assert.equal(JSON.stringify(body).includes('token='), false);
  } finally { await w.close(); }
});

test('the signed-in owner opens a job from the workspace; nobody else can', async () => {
  const w = await world();
  try {
    const open = id => new Request(`https://legacyai.space/api/owner/jobs?open=${encodeURIComponent(id)}`);
    const response = await w.owner(open('JOB-1001'));
    assert.equal(response.status, 303);
    const location = response.headers.get('location');
    // A path, not an address: the job opens on the deployment the owner is signed in to (a preview stays on the preview).
    assert.match(location, /^\/api\/frontdesk\/jobs\?token=[A-Za-z0-9._-]+$/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const page = await w.jobs(new Request(new URL(location, 'https://preview.example.test')));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<h1>Marian Okafor<\/h1>/);
    assert.equal((await w.owner(open('JOB-NOPE'))).status, 404);
    assert.equal((await w.owner(open('../etc'))).status, 404);
    const denied = createOwnerJobsHandler({ getDb: () => w.db, requireOwner: signedOut, env });
    const refused = await denied(open('JOB-1001'));
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('location'), null);
  } finally { await w.close(); }
});

test('the technician page shows when the job is and the notes saved with it', async () => {
  const w = await world();
  try {
    const pageFor = async id => (await w.jobs(new Request(new URL((await w.owner(new Request(`https://legacyai.space/api/owner/jobs?open=${id}`))).headers.get('location'), 'https://legacyai.space')))).text();
    const first = await pageFor('JOB-1001');
    assert.match(first, /Saturday, December 5 at 6:30 PM EST \(Indiana time\)/);
    assert.match(first, /Walk through the phone menu &amp; after-hours rules\. &lt;b&gt;Gate code 4411&lt;\/b&gt;/);
    assert.doesNotMatch(first, /<b>Gate code/, 'notes are shown as text, never as markup');
    const second = await pageFor('JOB-1002');
    assert.match(second, /Time not set/);
    assert.doesNotMatch(second, /Notes/);
  } finally { await w.close(); }
});

test('the two 1:30 AM hours on the night the clocks go back can be told apart', async () => {
  const w = await world();
  try {
    assert.equal(jobTime('2026-11-01T05:30:00Z'), 'Sunday, November 1 at 1:30 AM EDT (Indiana time)');
    assert.equal(jobTime('2026-11-01T06:30:00Z'), 'Sunday, November 1 at 1:30 AM EST (Indiana time)');
    assert.equal(jobTime(null), ''); assert.equal(jobTime('not a date'), '');
    assert.equal((await w.jobs(create({ job_id: 'JOB-A', customer_name: 'First Hour', scheduled_at: '2026-11-01T05:30:00Z' }))).status, 200);
    assert.equal((await w.jobs(create({ job_id: 'JOB-B', customer_name: 'Second Hour', scheduled_at: '2026-11-01T06:30:00Z' }))).status, 200);
    const pageFor = async id => (await w.jobs(new Request(new URL((await w.owner(new Request(`https://legacyai.space/api/owner/jobs?open=${id}`))).headers.get('location'), 'https://legacyai.space')))).text();
    assert.match(await pageFor('JOB-A'), /1:30 AM EDT \(Indiana time\)/);
    assert.match(await pageFor('JOB-B'), /1:30 AM EST \(Indiana time\)/);
    // The workspace formats the same way.
    assert.match(readFileSync('src/owner/app.js', 'utf8'), /time\(\{hour:'numeric',minute:'2-digit',timeZoneName:'short'\}\)/);
  } finally { await w.close(); }
});

test('the workspace page draws the time, the notes and an Open job link for each job', () => {
  const app = readFileSync('src/owner/app.js', 'utf8');
  assert.match(app, /\/api\/owner\/jobs\?open=\$\{encodeURIComponent\(job\.jobId\)\}/);
  assert.match(app, /'Open job'/);
  assert.match(app, /job\.scheduledAt/);
  assert.match(app, /job\.notes/);
  const html = readFileSync('dist/owner/index.html', 'utf8');
  assert.doesNotMatch(html, /Technician links are sent by email, so no signed link is stored here/);
  assert.match(html, /Open job takes you to the page the technician uses/);
});
