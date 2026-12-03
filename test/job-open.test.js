import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createJobHandler } from '../lib/jobs.js';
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
    assert.match(location, /^https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=[A-Za-z0-9._-]+$/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const page = await w.jobs(new Request(location));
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
    const pageFor = async id => (await w.jobs(new Request((await w.owner(new Request(`https://legacyai.space/api/owner/jobs?open=${id}`))).headers.get('location')))).text();
    const first = await pageFor('JOB-1001');
    assert.match(first, /Saturday, December 5 at 6:30 PM \(Indiana time\)/);
    assert.match(first, /Walk through the phone menu &amp; after-hours rules\. &lt;b&gt;Gate code 4411&lt;\/b&gt;/);
    assert.doesNotMatch(first, /<b>Gate code/, 'notes are shown as text, never as markup');
    const second = await pageFor('JOB-1002');
    assert.match(second, /Time not set/);
    assert.doesNotMatch(second, /Notes/);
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
