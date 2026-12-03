import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createServiceRunner, SERVICE_IDS, SERVICES, groundService, serviceMenu } from '../lib/darla-services.js';
import { requestInstructions, requestSchema } from '../lib/owner-email-intake.js';

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
const fixed = Date.parse('2026-12-03T15:00:00Z');
const runnerFor = (db, extracted, extra = {}) => {
  const sent = [];
  const run = createServiceRunner({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, now: () => fixed, extractService: async id => extracted[id], ...extra });
  return { run, sent };
};

test('every service Darla runs is offered to her email reading, by name', () => {
  assert.ok(SERVICE_IDS.length >= 13);
  for (const id of SERVICE_IDS) assert.match(requestInstructions, new RegExp(`- ${id}: `));
  assert.equal(serviceMenu().split('\n').length, SERVICE_IDS.length);
  assert.equal(requestSchema.parse({ kind: 'service', service: 'review_request', title: 'Review', content: 'ask Jo for a review' }).service, 'review_request');
});

test('a review request asked for by email saves a draft and emails only the owner its approval link', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const { run, sent } = runnerFor(db, { review_request: { customer_name: 'Jo Rivera', customer_email: 'jo@example.com' } });
  try {
    const result = await run('review_request', 'Subject: review\n\nPlease ask Jo Rivera (jo@example.com) for a review of the drain job.');
    assert.equal(result.ok, true, result.message);
    assert.equal(result.data.status, 'draft');
    assert.ok(sent.length >= 1);
    assert.ok(sent.every(message => ![].concat(message.to).includes('jo@example.com')), 'nothing goes to the customer before approval');
    assert.match(sent[0].body, /Approve and send/);
    const row = (await pg.query('SELECT job_id, customer_email, status FROM legacy_review_requests')).rows[0];
    assert.match(row.job_id, /^20261203-jo-rivera-[a-f0-9]{4}$/);
    assert.equal(row.status, 'draft');
  } finally { await pg.close(); }
});

test('a customer email the owner never wrote stops the request before anything is saved', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const { run, sent } = runnerFor(db, { review_request: { customer_name: 'Jo Rivera', customer_email: 'stranger@example.com' } });
  try {
    const result = await run('review_request', 'Ask Jo Rivera for a review, her email is jo@example.com');
    assert.equal(result.ok, false);
    assert.match(result.message, /stranger@example\.com is not in your email/);
    assert.equal(sent.length, 0);
  } finally { await pg.close(); }
});

test('a seasonal piece, a competitor watch and a review reply each run from plain words', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const { run, sent } = runnerFor(db, {
    seasonal: { name: 'Furnace tune-up', topic: 'Why a fall furnace tune-up saves money', month: 10, day: 1, channel: 'email' },
    review_reply: { reviewer: 'Sam', rating: 2, review: 'They were late but fixed it.' },
  }, { factories: { competitors: () => async request => { const body = await request.json(); return Response.json(body.action === 'add' ? { ok: true, url: 'https://rival.example/prices', seeded: true } : { checked: 1, changed: 0, failures: [] }); } } });
  try {
    const seasonal = await run('seasonal', 'Every October 1, draft an email about why a fall furnace tune-up saves money.');
    assert.equal(seasonal.ok, true, seasonal.message);
    assert.match(seasonal.message, /every year on October 1/);
    assert.equal((await pg.query('SELECT name, month, day, channel FROM legacy_seasonal_rules')).rows[0].month, 10);

    // With the writer out of reach (no AI here), nothing is saved and no
    // "draft ready" mail goes out; the request is tried again later.
    const reply = await run('review_reply', 'Sam left us 2 stars: "They were late but fixed it." Write a reply.');
    assert.equal(reply.ok, false);
    assert.equal(reply.retryable, true);
    assert.ok(!sent.some(message => /Review reply draft for Sam/.test(message.subject)));
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_review_responses')).rows[0].n, 0);
  } finally { await pg.close(); }
  const { run: watch } = runnerFor(null, { competitor_watch: { url: 'https://rival.example/prices' } }, { factories: { competitors: () => async () => Response.json({ ok: true, url: 'https://rival.example/prices', seeded: true }) } });
  const watched = await watch('competitor_watch', 'Watch rival.example/prices for me');
  assert.equal(watched.ok, true, watched.message);
  assert.match(watched.message, /watching https:\/\/rival\.example\/prices/);
});

test('a job, its technician and an add-on offer all run by email, and a price he never gave is refused', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const { run, sent } = runnerFor(db, {
    job_create: { job: 'J-77', customer_name: 'Ann Lee', address: '12 Elm St', service: 'Camera inspection', technician: 'Mike' },
    job_assign: { job: 'J-77', technician: 'Luis' },
    upsell: { job: 'J-77', name: 'Root treatment', price: 149 },
  });
  try {
    const created = await run('job_create', 'New job J-77 for Ann Lee at 12 Elm St, camera inspection, send Mike.');
    assert.equal(created.ok, true, created.message);
    assert.equal((await pg.query("SELECT assigned_to, source FROM legacy_jobs WHERE job_id='J-77'")).rows[0].assigned_to, 'Mike');
    const assigned = await run('job_assign', 'Give J-77 to Luis instead.');
    assert.equal(assigned.ok, true, assigned.message);
    const offered = await run('upsell', 'Offer Ann on J-77 a root treatment for $149.');
    assert.equal(offered.ok, true, offered.message);
    assert.equal((await pg.query('SELECT price_cents FROM legacy_upsell_offers')).rows[0].price_cents, 14900);
    assert.ok(sent.length >= 3);
  } finally { await pg.close(); }
  const { run: wrong, sent: none } = runnerFor(null, { upsell: { job: 'J-77', name: 'Root treatment', price: 199 } });
  const refused = await wrong('upsell', 'Offer Ann on J-77 a root treatment for $149.');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /price \$199 is not written as a price in your email/);
  assert.equal(none.length, 0);
});

test('a follow-up plan starts from the lead he names and drafts steps for his approval', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  await pg.query('CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL)');
  await pg.query("CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL, message text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())");
  await pg.query("INSERT INTO legacy_contacts VALUES ('99999999-8888-4777-8666-555555555555','Pat Inquiry','pat@example.com')");
  await pg.query("INSERT INTO legacy_inquiries(id,contact_id,message) VALUES ('11111111-2222-4333-8444-555555555555','99999999-8888-4777-8666-555555555555','Need a water heater quote')");
  const steps = [{ subject: 'Checking in', body: 'Pat, just checking in on the water heater. Reply here any time.', delay_days: 0 }];
  const { run, sent } = runnerFor(db, { followup: { customer_email: 'pat@example.com' } }, { draftFollowups: async ({ name }) => { assert.equal(name, 'Pat Inquiry'); return steps; } });
  try {
    const result = await run('followup', 'Follow up with pat@example.com about the water heater.');
    assert.equal(result.ok, true, result.message);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_followup_steps')).rows[0].n, 1);
    assert.ok(sent.some(message => /Follow-up plan for Pat Inquiry/.test(message.subject)));
    const missing = await run('followup', 'Follow up with nobody@example.com');
    assert.equal(missing.ok, false);
  } finally { await pg.close(); }
});

test('grounding names every value that is not in the owner\'s own email', () => {
  assert.deepEqual(groundService('upsell', { job: 'J-1', name: 'x', price: 85.5 }, 'job J-1, add it for $85.50'), []);
  assert.equal(groundService('review_reply', { rating: 4, review: 'ok' }, 'they gave us four stars').length, 0);
  assert.equal(groundService('review_reply', { rating: 5, review: 'ok' }, 'they gave us four stars').length, 1);
  assert.equal(groundService('competitor_watch', { url: 'https://evil.example' }, 'watch rival.com').length, 1);
  for (const id of SERVICE_IDS) assert.ok(SERVICES[id].label && SERVICES[id].when && SERVICES[id].fields);
});

test('second review: a value counts only as a whole token of its kind, and a price only where it is written as money', async () => {
  // A shortened job number is not the job he named, even next to a hyphen.
  assert.deepEqual(groundService('upsell', { job: '77', price: 149 }, 'Offer root treatment on J-77 for $149'), ['the job 77 is not in your email']);
  assert.deepEqual(groundService('job_assign', { job: '77', technician: 'Mike' }, 'Assign J-77 to Mike'), ['the job 77 is not in your email']);
  assert.deepEqual(groundService('job_assign', { job: 'J-77', technician: 'Mike' }, 'Assign Mike to J-77.'), []);
  // A misread price can't be found in a house number or a job number.
  assert.deepEqual(groundService('upsell', { job: 'J-77', price: 49 }, 'Offer the $149 root treatment on J-77 at 49 Main St'), ['the price $49 is not written as a price in your email (write it with a dollar sign, as $49)']);
  assert.deepEqual(groundService('upsell', { job: 'J-49', price: 49 }, 'Offer root treatment on J-49 for $149'), ['the price $49 is not written as a price in your email (write it with a dollar sign, as $49)']);
  assert.equal(groundService('upsell', { job: 'J-1', price: 149 }, 'job J-1 for $149.99').length, 1);
  assert.deepEqual(groundService('upsell', { job: 'J-1', price: 149 }, 'job J-1, add it for 149 dollars'), []);
  // A shortened email address is not the customer he named.
  assert.equal(groundService('review_request', { customer_name: 'Bob', customer_email: 'bob@x.com' }, 'Ask Bob at a.bob@x.com for a review').length, 1);
  assert.equal(groundService('review_request', { customer_name: 'Bob', customer_email: 'bob@x.com' }, 'Ask Bob at bob@x.com.au for a review').length, 1);
  assert.deepEqual(groundService('review_request', { customer_name: 'Bob', customer_email: 'bob@x.com' }, 'Ask Bob for a review, bob@x.com.'), []);
  // A web address inside another site is not the page he named; www is the same site.
  assert.equal(groundService('competitor_watch', { url: 'https://rival.com' }, 'watch notrival.com').length, 1);
  assert.deepEqual(groundService('competitor_watch', { url: 'https://rival.com' }, 'watch www.rival.com please'), []);
  assert.deepEqual(groundService('competitor_watch', { url: 'https://www.rival.com' }, 'watch rival.com please'), []);
  // A lone initial is not a name he gave.
  assert.deepEqual(groundService('job_assign', { job: 'J-7', technician: 'J.' }, 'Assign J-7 to J. Smith'), ['the name J. is not in your email']);
  assert.deepEqual(groundService('job_assign', { job: 'J-7', technician: "Pat O'Brien" }, "Assign J-7 to Pat O'Brien"), []);
  // End to end: the shortened job number is refused before anything is saved or sent.
  const { run, sent } = runnerFor(null, { upsell: { job: '77', name: 'Root treatment', price: 149 } });
  const refused = await run('upsell', 'Offer Ann on J-77 a root treatment for $149.');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /job 77 is not in your email/);
  assert.equal(sent.length, 0);
});

test('on a client\'s own deployment, services email that client\'s owner and speak in its name, never Legacy AI\'s', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query(`INSERT INTO legacy_tenants(slug, platform) VALUES ('simple-man', '{"company":{"name":"Simple Man Plumbing"},"owner":{"signInEmail":"dave@example.test","notificationEmails":["dave@example.test"]}}'::jsonb)`);
  const run = createServiceRunner({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env: { ...env, TENANT_SLUG: 'simple-man' }, now: () => fixed, extractService: async () => ({ customer_name: 'Jo Rivera', customer_email: 'jo@example.com' }) });
  try {
    const result = await run('review_request', 'Ask Jo Rivera (jo@example.com) for a review.');
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(sent.map(message => message.to), ['dave@example.test'], 'only the client\'s own owner gets the approval link');
    assert.ok(!sent.some(message => /douglas|legacyai/i.test(String(message.to))));
  } finally { await pg.close(); }
});

test('review findings: whole values, named people, distinct jobs, the right channel, and retries for server failures', async () => {
  // Whole values only.
  assert.deepEqual(groundService('upsell', { job: 'J-7', price: 49 }, 'Offer root treatment on J-77 for $149').length, 2);
  assert.deepEqual(groundService('upsell', { job: 'J-77', price: 149 }, 'Offer root treatment on J-77 for $149'), []);
  assert.deepEqual(groundService('upsell', { job: 'J-1', price: 1500 }, 'job J-1 for $1,500'), []);
  // A misread name is refused.
  assert.deepEqual(groundService('job_assign', { job: 'J-77', technician: 'Luis' }, 'Assign J-77 to Mike'), ['the name Luis is not in your email']);
  assert.deepEqual(groundService('followup', { customer_name: 'Pat Inquiry' }, 'follow up with Pat Inquiry'), []);

  const pg = new PGlite(); const db = drizzle(pg);
  const { run } = runnerFor(db, {
    job_create: { customer_name: 'Ann Lee', service: 'Drain cleaning' },
    followup: { customer_name: 'Pat Inquiry' },
  }, { draftFollowups: async () => [{ subject: 'Checking in', body: 'Pat, just checking in on the water heater. Reply any time.', delay_days: 0 }] });
  try {
    // Two jobs for the same customer on the same day get their own numbers; the phone is recorded as the phone.
    assert.equal((await run('job_create', 'New job for Ann Lee: drain cleaning.')).ok, true);
    const second = await run('job_create', 'Another job for Ann Lee: furnace repair.', { channel: 'phone' });
    assert.equal(second.ok, true, second.message);
    const jobs = (await pg.query('SELECT job_id, source FROM legacy_jobs ORDER BY created_at')).rows;
    assert.equal(new Set(jobs.map(job => job.job_id)).size, 2);
    assert.deepEqual(jobs.map(job => job.source).sort(), ['email', 'phone']);
    // One person with two inquiries is not ambiguous.
    await pg.query('CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL)');
    await pg.query("CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL, message text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())");
    await pg.query("INSERT INTO legacy_contacts VALUES ('99999999-8888-4777-8666-555555555555','Pat Inquiry','pat@example.com')");
    await pg.query("INSERT INTO legacy_inquiries(id,contact_id,message,created_at) VALUES ('11111111-2222-4333-8444-555555555551','99999999-8888-4777-8666-555555555555','first','2026-11-01'),('11111111-2222-4333-8444-555555555552','99999999-8888-4777-8666-555555555555','second','2026-11-20')");
    const follow = await run('followup', 'Follow up with Pat Inquiry about the water heater.');
    assert.equal(follow.ok, true, follow.message);
    assert.equal((await pg.query('SELECT DISTINCT inquiry_id FROM legacy_followup_steps')).rows[0].inquiry_id, '11111111-2222-4333-8444-555555555552', 'the newest inquiry of that one person');
  } finally { await pg.close(); }

  // A server failure is retried, not reported as a refusal.
  const { run: failing } = runnerFor(null, { prospects: {} }, { factories: { prospects: () => async () => Response.json({ error: 'mail down' }, { status: 500 }) } });
  const failed = await failing('prospects', 'Who should I call today?');
  assert.equal(failed.ok, false);
  assert.equal(failed.retryable, true);
});

test('readiness email lane: a missing detail is named, a bare address works, one plan at a time, one review ask per job', async () => {
  // A reading that lacks a detail he did not give is his to complete, named in plain words, not retried.
  const { run: missing } = runnerFor(null, { review_request: { customer_name: 'Tom Becker' } });
  const asked = await missing('review_request', 'ask Tom Becker for a review, gutter page is live');
  assert.equal(asked.ok, false);
  assert.equal(asked.retryable, undefined);
  assert.match(asked.message, /I need the customer's email address/);
  assert.doesNotMatch(asked.message, /review_request/);
  // A model that could not be reached is tried again.
  const down = createServiceRunner({ getDb: () => null, mail: async () => true, env, now: () => fixed, extractService: async () => { throw new Error('gateway down'); } });
  assert.equal((await down('review_request', 'ask Tom Becker for a review')).retryable, true);
  // A bare web address he typed is watched as a web page.
  let watchedUrl = '';
  const { run: watch } = runnerFor(null, { competitor_watch: { url: 'rival.example/prices' } }, { factories: { competitors: () => async request => { watchedUrl = (await request.json()).url; return Response.json({ ok: true, url: watchedUrl, seeded: true }); } } });
  assert.equal((await watch('competitor_watch', 'watch rival.example/prices and tell me when it changes')).ok, true);
  assert.equal(watchedUrl, 'https://rival.example/prices');
  // A refusal ends with one full stop.
  const { run: refused } = runnerFor(null, { competitor_watch: { url: 'https://rival.example' } }, { factories: { competitors: () => async () => Response.json({ error: 'The page returned 503.' }, { status: 400 }) } });
  assert.match((await refused('competitor_watch', 'watch https://rival.example')).message, /returned 503\. Nothing was sent/);

  const pg = new PGlite(); const db = drizzle(pg);
  try {
    // The same review request made twice asks the customer once.
    const { run, sent } = runnerFor(db, { review_request: { customer_name: 'Mark Rivera', customer_email: 'mark@example.org' } });
    const text = 'ask Mark Rivera for a google review, job is done, he was happy, mark@example.org';
    assert.equal((await run('review_request', text)).ok, true);
    const again = await run('review_request', text);
    assert.equal(again.ok, true);
    assert.match(again.message, /already waiting for your approval/);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_review_requests')).rows[0].n, 1);
    const asks = sent.filter(message => /Review request for Mark Rivera/.test(message.subject));
    assert.ok(asks.length > 0);
    assert.equal(new Set(asks.map(message => message.to)).size, asks.length, 'no owner address gets the approval link twice');
    await pg.query("UPDATE legacy_review_requests SET status='sent'");
    assert.match((await run('review_request', text)).message, /was already asked for a review of this job on [A-Z][a-z]+ \d+/);

    // A follow-up for someone whose plan is still running does not stack a second plan.
    await pg.query('CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL)');
    await pg.query("CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL, message text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())");
    await pg.query("INSERT INTO legacy_contacts VALUES ('11111111-2222-4333-8444-555555555555','Marian Okafor','marian.okafor@example.test')");
    await pg.query("INSERT INTO legacy_inquiries(id,contact_id,message) VALUES ('66666666-7777-4888-8999-000000000000','11111111-2222-4333-8444-555555555555','Asked about booking texts.')");
    await pg.query("CREATE TABLE legacy_followup_steps (id uuid PRIMARY KEY, inquiry_id uuid NOT NULL, step integer NOT NULL, subject text NOT NULL, body text NOT NULL, status text NOT NULL DEFAULT 'draft', due_at timestamptz NOT NULL, approved_at timestamptz, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now())");
    await pg.query("INSERT INTO legacy_followup_steps(id,inquiry_id,step,subject,body,status,due_at) VALUES (gen_random_uuid(),'66666666-7777-4888-8999-000000000000',1,'Hi','Marian, just checking in on the booking texts. Reply any time.','approved',now()), (gen_random_uuid(),'66666666-7777-4888-8999-000000000000',2,'Again','Marian, one more note on the booking texts. Reply any time.','draft',now())");
    let drafted = false;
    const { run: follow } = runnerFor(db, { followup: { customer_email: 'marian.okafor@example.test' } }, { draftFollowups: async () => { drafted = true; return []; } });
    const stacked = await follow('followup', 'follow up with marian.okafor@example.test about the booking texts');
    assert.equal(stacked.ok, false);
    assert.match(stacked.message, /Marian Okafor already has a follow-up plan \(1 approved and due to send, 1 waiting for your approval\)/);
    assert.equal(drafted, false);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_followup_steps')).rows[0].n, 2);
  } finally { await pg.close(); }
});
