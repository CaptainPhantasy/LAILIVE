import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerJobsHandler } from '../lib/owner-jobs.js';
import { createOwnerStatusHandler } from '../lib/owner-status.js';
import { createOwnerActivityHandler } from '../lib/owner-activity.js';

const jobId = '11111111-2222-4333-8444-555555555555';
async function setup(pg) {
  await pg.query('CREATE TABLE legacy_jobs (id uuid PRIMARY KEY, job_id text NOT NULL UNIQUE, customer_name text NOT NULL, service text NOT NULL DEFAULT \'\', status text NOT NULL, assigned_to text NOT NULL DEFAULT \'\', source text NOT NULL DEFAULT \'\', created_at timestamptz NOT NULL DEFAULT now())');
  await pg.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,service,status,assigned_to,source) VALUES
    ($1::uuid,'JOB-1','Pat Customer','Repair','done','Alex','Google Ads'),
    ('22222222-3333-4444-8555-666666666666','JOB-2','Sam Customer','Install','scheduled','','Referral')`, [jobId]);
}
const request = (method = 'GET') => new Request('https://legacyai.space/api/owner/jobs', { method });

test('the owner session is required before any job is read', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await setup(pg);
    const denied = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; } });
    const response = await denied(request());
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /Sign in/);
    const wrongMethod = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => ({}) });
    assert.equal((await wrongMethod(request('POST'))).status, 405);
  } finally { await pg.close(); }
});

test('an authorized owner gets the job list without signed links', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await setup(pg);
    let calls = 0;
    const handler = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => { calls++; return { email: 'owner@example.com' }; } });
    const response = await handler(request());
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
    const body = await response.json();
    assert.equal(body.jobs.length, 2);
    assert.deepEqual(body.jobs.map(job => job.jobId).sort(), ['JOB-1', 'JOB-2']);
    const first = body.jobs.find(job => job.jobId === 'JOB-1');
    assert.equal(first.status, 'done');
    assert.equal(first.technician, 'Alex');
    assert.equal(first.source, 'Google Ads');
    // A database whose jobs table has no contact columns yet lists its jobs all the same.
    assert.deepEqual([first.phone, first.email, first.address], ['', '', '']);
    await pg.query(`ALTER TABLE legacy_jobs ADD COLUMN IF NOT EXISTS customer_phone text, ADD COLUMN IF NOT EXISTS customer_email text, ADD COLUMN IF NOT EXISTS address text`);
    await pg.query(`UPDATE legacy_jobs SET customer_phone='812-555-0100', customer_email='pat@example.test', address='1 Main St' WHERE job_id='JOB-1'`);
    const again = (await (await handler(request())).json()).jobs.find(job => job.jobId === 'JOB-1');
    assert.deepEqual([again.phone, again.email, again.address], ['812-555-0100', 'pat@example.test', '1 Main St']);
    assert.equal(JSON.stringify(body).includes('token='), false);
  } finally { await pg.close(); }
});

test('a store failure returns a safe error instead of leaking detail', async () => {
  const handler = createOwnerJobsHandler({ getDb: () => ({ execute: async () => { throw new Error('relation "legacy_jobs" does not exist'); } }), requireOwner: async () => ({}) });
  const response = await handler(request());
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, 'The job list could not be loaded.');
});

test('the owner status surfaces the digest schedule and the assistant connection', async () => {
  // The workspace is named for its own company, never for another one.
  const who = async (getDb, env) => (await (await createOwnerStatusHandler({ getDb, requireOwner: async () => ({}), env })(new Request('https://legacyai.space/api/owner/status'))).json()).company;
  const table = row => () => ({ execute: async () => ({ rows: row ? [row] : [] }) });
  assert.deepEqual(await who(table({ platform: { company: { name: 'Simple Man' }, receptionist: { name: 'June' } } }), { TENANT_SLUG: 'simple-man' }), { name: 'Simple Man', receptionist: 'June' });
  assert.deepEqual(await who(table(null), { TENANT_SLUG: 'simple-man' }), { name: '', receptionist: '' }, 'no record yet');
  assert.deepEqual(await who(() => { throw new Error('down'); }, { TENANT_SLUG: 'simple-man' }), { name: '', receptionist: '' }, 'the record could not be read');
  const handler = createOwnerStatusHandler({ requireOwner: async () => ({}), env: { ElevenLabs_API_Key: 'legacy-key', ELEVENLABS_AGENT_ID: 'agent-1', ASSISTANT_MODEL: 'deepseek/test' } });
  const body = await (await handler(new Request('https://legacyai.space/api/owner/status'))).json();
  assert.deepEqual(body.digest.times, ['12:00', '18:00']);
  assert.equal(body.assistant.conversationsConnected, true);
  assert.equal(body.assistant.keyName, 'ElevenLabs_API_Key');
  assert.equal(body.assistant.model, 'deepseek/test');
  const missing = createOwnerStatusHandler({ requireOwner: async () => ({}), env: {} });
  const missingBody = await (await missing(new Request('https://legacyai.space/api/owner/status'))).json();
  assert.equal(missingBody.assistant.conversationsConnected, false);
  assert.ok(!('website' in missingBody) && !('practiceMailTo' in missingBody), 'Legacy AI\'s own workspace is as it was');
  // A client's workspace knows its own website, and says when no customer is being written to.
  const client = await (await createOwnerStatusHandler({ getDb: table({ platform: { company: { name: 'Simple Man', domain: 'simple.example.com' } } }), requireOwner: async () => ({}), env: { TENANT_SLUG: 'simple-man', TEST_MAIL_TO: 'me@example.test' } })(new Request('https://x.example/api/owner/status'))).json();
  assert.deepEqual([client.website, client.practiceMailTo], ['https://simple.example.com/', 'me@example.test']);
});

test('the owner activity lists calls, bookings, reviews, and follow-ups and survives a fresh database', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const request = () => new Request('https://legacyai.space/api/owner/activity');
  try {
    const handler = createOwnerActivityHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }) });
    const empty = await (await handler(request())).json();
    assert.deepEqual(empty, { calls: [], bookings: [], reviews: [], followups: [] });
    await pg.query(`CREATE TABLE legacy_assistant_events (id uuid PRIMARY KEY, kind text, channel text, visitor_name text, contact text, question text, summary text, created_at timestamptz DEFAULT now())`);
    await pg.query(`CREATE TABLE legacy_live_bookings (request_id text PRIMARY KEY, starts_at timestamptz, ends_at timestamptz, status text)`);
    await pg.query(`CREATE TABLE legacy_review_requests (id uuid PRIMARY KEY, job_id text, customer_name text, status text, rating integer, feedback text, created_at timestamptz DEFAULT now())`);
    await pg.query(`CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text, email text)`);
    await pg.query(`CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid)`);
    await pg.query(`CREATE TABLE legacy_followup_steps (id uuid PRIMARY KEY, inquiry_id uuid, step integer, subject text, status text, due_at timestamptz)`);
    await pg.query(`INSERT INTO legacy_assistant_events(id,kind,channel,visitor_name,contact,question,summary) VALUES ('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee','contact_request','phone','Ann','555-0100','Quote?','Asked for a quote')`);
    await pg.query(`INSERT INTO legacy_live_bookings(request_id,starts_at,ends_at,status) VALUES ('req-1', now(), now() + interval '1 hour', 'pending')`);
    await pg.query(`INSERT INTO legacy_review_requests(id,job_id,customer_name,status,rating,feedback) VALUES ('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff','JOB-1','Cy','sent',5,'Great')`);
    await pg.query(`INSERT INTO legacy_contacts(id,name,email) VALUES ('cccccccc-dddd-4eee-8fff-000000000000','Dee','dee@example.test')`);
    await pg.query(`INSERT INTO legacy_inquiries(id,contact_id) VALUES ('dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb','cccccccc-dddd-4eee-8fff-000000000000')`);
    await pg.query(`INSERT INTO legacy_followup_steps(id,inquiry_id,step,subject,status,due_at) VALUES ('eeeeeeee-ffff-4aaa-8bbb-cccccccccccc','dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb',1,'Check in','draft', now())`);
    const body = await (await handler(request())).json();
    assert.equal(body.calls.length, 1); assert.equal(body.calls[0].visitor_name, 'Ann');
    assert.equal(body.bookings.length, 1); assert.equal(body.bookings[0].status, 'pending');
    assert.equal(body.reviews.length, 1); assert.equal(body.reviews[0].rating, 5);
    assert.equal(body.followups.length, 1); assert.equal(body.followups[0].name, 'Dee'); assert.equal(body.followups[0].subject, 'Check in');
    assert.equal(body.bookings[0].name, undefined, 'a booking with no request on file is listed with its time alone');
    await pg.query(`CREATE TABLE legacy_book_requests (request_id text PRIMARY KEY, name text, email text, phone text, need text)`);
    await pg.query(`INSERT INTO legacy_book_requests VALUES ('req-1','Eve','eve@example.test','812-555-0101','Estimate')`);
    const [named] = (await (await handler(request())).json()).bookings;
    assert.deepEqual([named.name, named.phone, named.need, named.status], ['Eve', '812-555-0101', 'Estimate', 'pending']);
    // A booking from the website is kept by the engine as "web:" and the page's own id.
    await pg.query(`UPDATE legacy_live_bookings SET request_id='web:req-1'`);
    const [web] = (await (await handler(request())).json()).bookings;
    assert.deepEqual([web.request_id, web.name], ['web:req-1', 'Eve'], 'the booking keeps its own id');
    const denied = createOwnerActivityHandler({ getDb: () => db, requireOwner: async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; } });
    assert.equal((await denied(request())).status, 401);
  } finally { await pg.close(); }
});

test('a fresh deployment with no tables shows an empty list instead of failing', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handler = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => ({}) });
    const response = await handler(request());
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { jobs: [] });
  } finally { await pg.close(); }
});
