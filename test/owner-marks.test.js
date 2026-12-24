import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerMarksHandler } from '../lib/owner-marks.js';
import { choicesFor, snoozeUntil } from '../lib/owner-choices.js';
import { createJobHandler } from '../lib/jobs.js';
import { loadedNotice } from '../src/owner/words.js';
import { createBook, screenCounts, listed } from '../src/owner/records.js';
import { moneyBySource } from '../lib/lead-source.js';
import { ensureReviewSchema } from '../lib/review-requests.js';
import { createReviewLadder } from '../lib/review-ladder.js';
import { markedIds, NOT_A_LEAD, SPAM_CALL } from '../lib/owner-mark-filters.js';

const VISITOR = '11111111-1111-4111-8111-111111111111';
const QUOTE = '22222222-2222-4222-8222-222222222222';
const DRAFT = '33333333-3333-4333-8333-333333333333';
const SENT_QUOTE = '44444444-4444-4444-8444-444444444444';
const SENDING = '55555555-5555-4555-8555-555555555555';
const CONTACT = '66666666-6666-4666-8666-666666666666';

async function world() {
  const pg = new PGlite(); const db = drizzle(pg);
  await pg.exec(`
    CREATE TABLE legacy_contacts (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL, company text NOT NULL DEFAULT '');
    CREATE TABLE legacy_inquiries (id uuid PRIMARY KEY, contact_id uuid NOT NULL REFERENCES legacy_contacts(id), message text NOT NULL, status text NOT NULL DEFAULT 'received' CHECK (status IN ('received','reviewed','closed')), created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE legacy_consent_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), inquiry_id uuid NOT NULL, purpose text NOT NULL, choice text NOT NULL);
    CREATE TABLE legacy_followup_steps (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), inquiry_id uuid NOT NULL, step integer NOT NULL, status text NOT NULL, approved_at timestamptz);
    CREATE TABLE legacy_owner_documents (id uuid PRIMARY KEY, kind text NOT NULL, title text NOT NULL, status text NOT NULL DEFAULT 'draft');
    INSERT INTO legacy_contacts VALUES ('${CONTACT}','Readiness Check (test)','test@example.com','');
    INSERT INTO legacy_inquiries(id,contact_id,message) VALUES ('${VISITOR}','${CONTACT}','Missed calls are costing me money'),('${QUOTE}','${CONTACT}','Website refresh quote');
    INSERT INTO legacy_consent_events(inquiry_id,purpose,choice) VALUES ('${VISITOR}','inquiry-reply','granted');
    INSERT INTO legacy_followup_steps(inquiry_id,step,status) VALUES ('${VISITOR}',1,'sent'),('${VISITOR}',2,'approved'),('${VISITOR}',3,'draft');
    INSERT INTO legacy_owner_documents VALUES ('${DRAFT}','board_request','Ask The Board: second technician','draft'),('${SENT_QUOTE}','quote','Floyd''s Labs website refresh','sent'),('${SENDING}','letter','AI receptionist launch','sending');
  `);
  const handler = createOwnerMarksHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }) });
  const post = async body => { const response = await handler(new Request('https://legacyai.space/api/owner/marks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })); return { status: response.status, body: await response.json() }; };
  const marks = async () => (await (await handler(new Request('https://legacyai.space/api/owner/marks'))).json()).marks;
  const one = async (query, params) => (await pg.query(query, params)).rows[0];
  return { pg, db, handler, post, marks, one };
}

test('only the signed-in owner can read or change choices', async () => {
  const { pg, db } = await world();
  try {
    const denied = createOwnerMarksHandler({ getDb: () => db, requireOwner: async () => { throw Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 }); } });
    const response = await denied(new Request('https://legacyai.space/api/owner/marks', { method: 'POST', body: '{}' }));
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /Sign in/);
    const allowed = createOwnerMarksHandler({ getDb: () => db, requireOwner: async () => ({}) });
    assert.equal((await allowed(new Request('https://legacyai.space/api/owner/marks', { method: 'DELETE' }))).status, 405);
  } finally { await pg.close(); }
});

test('closing an inquiry records the choice, closes the record and stops its unsent follow-ups; Reopen undoes the close', async () => {
  const { pg, post, marks, one } = await world();
  try {
    const closed = await post({ kind: 'inquiry', id: VISITOR, mark: 'not_a_lead' });
    assert.equal(closed.status, 200);
    assert.match(closed.body.text, /Marked Readiness Check \(test\) as Not a lead\. It moved to Closed in its section, where Reopen undoes it\. 2 planned follow-up emails were stopped and will not be sent\./);
    assert.equal((await one(`SELECT status FROM legacy_inquiries WHERE id=$1`, [VISITOR])).status, 'closed');
    const steps = (await pg.query('SELECT step,status FROM legacy_followup_steps ORDER BY step')).rows.map(row => row.status);
    assert.deepEqual(steps, ['sent', 'cancelled', 'cancelled'], 'an email already sent stays a record of what was sent');
    const listed = await marks();
    assert.equal(listed.length, 1);
    assert.deepEqual({ kind: listed[0].kind, id: listed[0].id, mark: listed[0].mark, said: listed[0].said }, { kind: 'inquiry', id: VISITOR, mark: 'not_a_lead', said: 'Not a lead' });

    // Changing your mind between closing choices is allowed and keeps the record closed.
    const won = await post({ kind: 'inquiry', id: VISITOR, mark: 'won' });
    assert.match(won.body.text, /is now marked Won/);

    const reopened = await post({ kind: 'inquiry', id: VISITOR, reopen: true });
    assert.equal(reopened.status, 200);
    assert.match(reopened.body.text, /^Reopened Readiness Check \(test\)\. Follow-up emails stopped when it was closed stay stopped/);
    assert.equal((await one(`SELECT status FROM legacy_inquiries WHERE id=$1`, [VISITOR])).status, 'reviewed');
    assert.equal((await marks()).length, 0);
    const history = (await pg.query('SELECT action, mark FROM legacy_owner_mark_events ORDER BY id')).rows;
    assert.deepEqual(history.map(row => `${row.action}:${row.mark}`), ['close:not_a_lead', 'close:won', 'reopen:won']);
  } finally { await pg.close(); }
});

test('a quote you sent takes quote choices, and an inquiry choice is not accepted on it', async () => {
  const { pg, post } = await world();
  try {
    assert.equal((await post({ kind: 'inquiry', id: QUOTE, mark: 'won' })).status, 404, 'a quote record is not a visitor inquiry');
    assert.equal((await post({ kind: 'quote', id: VISITOR, mark: 'accepted' })).status, 404, 'a visitor inquiry is not a quote record');
    assert.equal((await post({ kind: 'quote', id: QUOTE, mark: 'won' })).status, 400);
    const accepted = await post({ kind: 'quote', id: QUOTE, mark: 'accepted' });
    assert.equal(accepted.status, 200);
    assert.match(accepted.body.text, /as Accepted/);
  } finally { await pg.close(); }
});

test('a cancelled draft can no longer be approved, a draft already sending cannot be cancelled, and a sent document is archived instead', async () => {
  const { pg, post, one } = await world();
  try {
    const cancelled = await post({ kind: 'document', id: DRAFT, mark: 'cancelled' });
    assert.equal(cancelled.status, 200);
    assert.match(cancelled.body.text, /It can no longer be approved or sent\./);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [DRAFT])).status, 'cancelled');
    assert.equal((await post({ kind: 'document', id: DRAFT, mark: 'archived' })).status, 409, 'a cancelled draft offers no other choice until reopened');

    const back = await post({ kind: 'document', id: DRAFT, reopen: true });
    assert.match(back.body.text, /It is a draft again and waits for your approval\./);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [DRAFT])).status, 'draft');

    const sending = await post({ kind: 'document', id: SENDING, mark: 'cancelled' });
    assert.equal(sending.status, 409);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [SENDING])).status, 'sending');

    assert.equal((await post({ kind: 'document', id: SENT_QUOTE, mark: 'cancelled' })).status, 409, 'a document that has left cannot be cancelled');
    // Accepting a sent quote drafts its work (lib/quote-work.js), so it is not a mark here.
    assert.equal((await post({ kind: 'document', id: SENT_QUOTE, mark: 'accepted' })).status, 400);
    const declined = await post({ kind: 'document', id: SENT_QUOTE, mark: 'declined' });
    assert.equal(declined.status, 200);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [SENT_QUOTE])).status, 'sent', 'the record of what was sent is kept as it is');
  } finally { await pg.close(); }
});

test('a cancelled job leaves the technician page with no next step and comes back to where it was when reopened', async () => {
  const { pg, db, post, one } = await world();
  const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' };
  const sent = [];
  const jobs = createJobHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env });
  try {
    await jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id: 'JOB-9', customer_name: 'Pat Doe', photos: false }) }));
    const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=[A-Za-z0-9._-]+/)[0];
    const token = new URL(link).searchParams.get('token');
    const advance = () => jobs(new Request(link, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, action: 'advance' }) }));
    await advance(); // scheduled -> en route

    const cancelled = await post({ kind: 'job', id: 'JOB-9', mark: 'cancelled' });
    assert.equal(cancelled.status, 200);
    assert.equal((await one(`SELECT status FROM legacy_jobs WHERE job_id='JOB-9'`)).status, 'cancelled');
    const page = await (await jobs(new Request(link))).text();
    assert.match(page, /The owner cancelled this job\./);
    assert.doesNotMatch(page, /<button name="action" value="advance">/, 'a cancelled job must not wrap back to its first step');
    const refused = await advance();
    assert.equal(refused.status, 409);
    assert.equal((await one(`SELECT status FROM legacy_jobs WHERE job_id='JOB-9'`)).status, 'cancelled');

    const reopened = await post({ kind: 'job', id: 'JOB-9', reopen: true });
    assert.match(reopened.body.text, /It is back to en route\./);
    assert.equal((await one(`SELECT status FROM legacy_jobs WHERE job_id='JOB-9'`)).status, 'en_route');
    assert.equal((await post({ kind: 'job', id: 'JOB-404', mark: 'cancelled' })).status, 404);
  } finally { await pg.close(); }
});

test('each kind of item offers the choices a person expects for where it stands', () => {
  const labels = (kind, item) => choicesFor(kind, item).map(choice => choice.label);
  assert.deepEqual(labels('inquiry', {}), ['Done', 'Won, became work', 'Lost', 'Not a fit', 'Cancelled by the customer', 'Not a lead (test or spam)', 'Move to Trash']);
  assert.deepEqual(labels('quote', {}), ['Accepted', 'Declined', 'Expired', 'Withdrawn', 'Done', 'Move to Trash']);
  assert.deepEqual(labels('document', { kind: 'board_request', status: 'draft' }), ['Cancel this draft', 'Move to Trash']);
  assert.deepEqual(labels('document', { kind: 'quote', status: 'sent' }), ['Declined', 'Archive', 'Move to Trash'], 'accepting a quote drafts its work, so it is not a mark');
  assert.deepEqual(labels('job', { status: 'draft' }), ['Discard this draft job', 'Move to Trash']);
  assert.deepEqual(labels('document', { kind: 'letter', status: 'sent' }), ['Archive', 'Move to Trash']);
  assert.deepEqual(labels('document', { kind: 'letter', status: 'sending' }), [], 'nothing is offered while a document is on its way out');
  assert.deepEqual(labels('invoice', { status: 'open' }), ['Void this invoice', 'Write off (will not be paid)'], 'an open invoice is paid, voided or written off, never trashed');
  assert.deepEqual(labels('invoice', { status: 'paid' }), ['Archive', 'Move to Trash']);
  assert.deepEqual(labels('job', { status: 'scheduled' }), ['Mark completed', 'Cancel this job', 'Customer no-show', 'Move to Trash']);
  assert.deepEqual(labels('job', { status: 'done' }), ['Archive', 'Move to Trash']);
  assert.deepEqual(labels('call', {}), ['Handled', 'Spam', 'Move to Trash']);
  assert.deepEqual(labels('booking', {}), ['Customer no-show', 'Hide from the list']);
  assert.deepEqual(labels('review', {}), ['Resolved', 'Hide from the list']);
  assert.deepEqual(labels('followup', { status: 'approved' }), ['Stop this email']);
  assert.deepEqual(labels('followup', { status: 'sent' }), []);
});

test('the counts beside each screen and the loaded line count open items only', () => {
  const data = {
    inquiries: { inquiries: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], quotes: [{ id: 'q' }] },
    documents: { documents: [{ id: 'd1', status: 'draft' }, { id: 'd2', status: 'draft' }] },
    jobs: { jobs: [{ jobId: 'J1', status: 'scheduled' }, { jobId: 'J2', status: 'cancelled' }] },
  };
  const closed = (kind, id) => ['inquiry:a', 'quote:q', 'document:d2', 'job:J2'].includes(`${kind}:${id}`);
  const now = Date.parse('2026-12-24T17:00:00Z'), at = '2026-12-24T14:00:00Z';
  const full = { inquiries: { inquiries: data.inquiries.inquiries.map(x => ({ ...x, name: x.id, email: `${x.id}@example.test`, message: 'Hello', createdAt: at })), quotes: [] }, documents: { documents: data.documents.documents.map(x => ({ ...x, kind: 'letter', title: x.id, createdAt: at })) }, jobs: { jobs: data.jobs.jobs.map(x => ({ ...x, customer: 'Kim' })) } };
  const book = createBook(full, new Map(['inquiry:a', 'document:d2'].map(key => [key, { mark: 'done', said: 'Done' }])), now), counts = screenCounts(book);
  assert.equal(counts.inquiries, 2);
  assert.equal(counts.documents, 1);
  assert.equal(counts.jobs, 1);
  assert.deepEqual([listed(book, 'inquiries').length, listed(book, 'inquiries', 'closed').length], [2, 1], 'the closed one is on its own tab');
  assert.equal(loadedNotice(data, [], closed).text, 'Loaded 2 inquiries, 1 document, 1 job, plus 4 snoozed, closed or in Trash (under their own tabs).');
  assert.equal(loadedNotice(data).text, 'Loaded 3 inquiries, 2 documents, 2 jobs.');
});

test('pin, snooze, wake and a private note work on any open item and are recorded', async () => {
  const { pg, post, marks } = await world();
  try {
    assert.match((await post({ kind: 'inquiry', id: VISITOR, action: 'pin' })).body.text, /Pinned Readiness Check \(test\) to the top of its list\./);
    const snoozed = await post({ kind: 'inquiry', id: VISITOR, action: 'snooze', until: 'tomorrow' });
    assert.equal(snoozed.status, 200);
    assert.match(snoozed.body.text, /^Snoozed Readiness Check \(test\) until .+ 8:00 AM \(Indiana time\)\. .*Snooze only hides it here/);
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'snooze', until: '2020-01-01' })).status, 400, 'a day in the past is refused');
    const noted = await post({ kind: 'inquiry', id: VISITOR, action: 'note', note: '  Call back after the holidays  ' });
    assert.match(noted.body.text, /Note saved on Readiness Check \(test\)\. Only you see it\./);
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'note', note: 'x'.repeat(1001) })).status, 400);
    let [m] = await marks();
    assert.equal(m.pinned, true); assert.ok(m.snoozedUntil); assert.equal(m.note, 'Call back after the holidays'); assert.equal(m.mark, null);
    await post({ kind: 'inquiry', id: VISITOR, action: 'wake' });
    await post({ kind: 'inquiry', id: VISITOR, action: 'unpin' });
    [m] = await marks();
    assert.equal(m.snoozedUntil, null); assert.equal(m.pinned, false); assert.equal(m.note, 'Call back after the holidays', 'the note stays');
    // Closing clears the pin and the snooze; a closed item is not pinned or snoozed until reopened.
    await post({ kind: 'inquiry', id: VISITOR, action: 'pin' });
    await post({ kind: 'inquiry', id: VISITOR, action: 'close', mark: 'done' });
    [m] = await marks();
    assert.equal(m.pinned, false);
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'snooze', until: 'monday' })).status, 409);
    const actions = (await pg.query('SELECT action FROM legacy_owner_mark_events ORDER BY id')).rows.map(row => row.action);
    assert.deepEqual(actions, ['pin', 'snooze', 'note', 'wake', 'unpin', 'pin', 'close']);
  } finally { await pg.close(); }
});

test('Trash keeps the record and Restore brings it back; a trashed draft cannot be approved meanwhile', async () => {
  const { pg, post, marks, one } = await world();
  try {
    const trashed = await post({ kind: 'document', id: DRAFT, action: 'close', mark: 'trashed' });
    assert.match(trashed.body.text, /^Moved Ask The Board: second technician to Trash\. It moved to Trash in its section, where Restore puts it back\. It can no longer be approved or sent\./);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [DRAFT])).status, 'cancelled');
    assert.equal((await marks())[0].trash, true);
    const restored = await post({ kind: 'document', id: DRAFT, action: 'reopen' });
    assert.match(restored.body.text, /^Restored Ask The Board: second technician\. It is a draft again/);
    assert.equal((await one('SELECT status FROM legacy_owner_documents WHERE id=$1', [DRAFT])).status, 'draft');
    // Something already closed can go on to Trash, and Restore then returns it to open.
    await post({ kind: 'document', id: SENT_QUOTE, action: 'close', mark: 'archived' });
    assert.match((await post({ kind: 'document', id: SENT_QUOTE, action: 'close', mark: 'trashed' })).body.text, /Moved Floyd's Labs website refresh to Trash/);
    assert.equal((await post({ kind: 'document', id: SENT_QUOTE, action: 'close', mark: 'declined' })).status, 409, 'from Trash, Restore comes first');
    // Restore from Trash puts a closed item back under Closed with its outcome; Reopen undoes that.
    const back = await post({ kind: 'document', id: SENT_QUOTE, action: 'reopen' });
    assert.match(back.body.text, /^Restored Floyd's Labs website refresh to Closed, still marked Archived\. Reopen it there to undo that\./);
    assert.equal((await marks()).find(m => m.id === SENT_QUOTE).mark, 'archived');
    assert.match((await post({ kind: 'document', id: SENT_QUOTE, action: 'reopen' })).body.text, /^Reopened Floyd's Labs website refresh\./);
    assert.equal((await marks()).find(m => m.id === SENT_QUOTE), undefined);
  } finally { await pg.close(); }
});

test('a completed job or void invoice that goes to Trash keeps its outcome, so Restore and Reopen still undo it', async () => {
  const { pg, db, post, one } = await world();
  const INVOICE = '88888888-8888-4888-8888-888888888888';
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env: { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' } });
  try {
    await jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id: 'JOB-8', customer_name: 'Kim Poe', photos: false }) }));
    await post({ kind: 'job', id: 'JOB-8', action: 'close', mark: 'completed' });
    await post({ kind: 'job', id: 'JOB-8', action: 'close', mark: 'trashed' });
    assert.match((await post({ kind: 'job', id: 'JOB-8', action: 'reopen' })).body.text, /still marked Completed/);
    assert.match((await post({ kind: 'job', id: 'JOB-8', action: 'reopen' })).body.text, /It is back to scheduled\./);
    assert.equal((await one(`SELECT status FROM legacy_jobs WHERE job_id='JOB-8'`)).status, 'scheduled');

    await pg.exec(`INSERT INTO legacy_owner_documents VALUES ('${INVOICE}','invoice','December support','sent');
      CREATE TABLE legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', stripe_link_id text, stripe_link_url text);
      INSERT INTO legacy_invoices(document,amount_cents,due_date) VALUES ('${INVOICE}',9000,'2026-12-30');`);
    await post({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'written_off' });
    await post({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'trashed' });
    assert.match((await post({ kind: 'invoice', id: INVOICE, action: 'reopen' })).body.text, /still marked Written off/);
    assert.match((await post({ kind: 'invoice', id: INVOICE, action: 'reopen' })).body.text, /open again and counts as unpaid/);
    assert.equal((await one('SELECT status FROM legacy_invoices WHERE document=$1', [INVOICE])).status, 'open');
  } finally { await pg.close(); }
});

test('closing and reopening an inquiry works on a deployment where follow-up emails were never set up', async () => {
  const { pg, post, one } = await world();
  try {
    await pg.exec('DROP TABLE legacy_followup_steps');
    const closed = await post({ kind: 'inquiry', id: VISITOR, action: 'close', mark: 'lost' });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal((await one('SELECT status FROM legacy_inquiries WHERE id=$1', [VISITOR])).status, 'closed');
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'close', mark: 'trashed' })).status, 200);
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'reopen' })).status, 200);
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'reopen' })).status, 200);
    assert.equal((await one('SELECT status FROM legacy_inquiries WHERE id=$1', [VISITOR])).status, 'reviewed');
  } finally { await pg.close(); }
});

test('a cancelled job reopened after its technician was given that time comes back without a technician', async () => {
  const { pg, db, post, one } = await world();
  const TECH = '99999999-9999-4999-8999-999999999999';
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env: { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' } });
  const make = job_id => jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id, customer_name: `Customer ${job_id}`, photos: false }) }));
  try {
    await make('JOB-21'); await make('JOB-22'); await make('JOB-23');
    await pg.exec(`CREATE TABLE legacy_technicians (id uuid PRIMARY KEY, name text NOT NULL);
      CREATE TABLE legacy_job_dispatch (job uuid PRIMARY KEY, technician uuid, minutes integer NOT NULL DEFAULT 120, decided_by text NOT NULL DEFAULT '', decided_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO legacy_technicians VALUES ('${TECH}','Sam Ortiz');
      UPDATE legacy_jobs SET scheduled_at='2026-12-22T15:00:00Z' WHERE job_id IN ('JOB-21','JOB-22');
      UPDATE legacy_jobs SET scheduled_at='2026-12-23T15:00:00Z' WHERE job_id='JOB-23';
      INSERT INTO legacy_job_dispatch(job,technician) SELECT id,'${TECH}' FROM legacy_jobs WHERE job_id IN ('JOB-21','JOB-23');`);
    await post({ kind: 'job', id: 'JOB-21', action: 'close', mark: 'cancelled' });
    await pg.exec(`INSERT INTO legacy_job_dispatch(job,technician) SELECT id,'${TECH}' FROM legacy_jobs WHERE job_id='JOB-22'`);
    const reopened = await post({ kind: 'job', id: 'JOB-21', action: 'reopen' });
    assert.match(reopened.body.text, /It is back to scheduled, without a technician: Sam Ortiz now has JOB-22 at that time\. Pick someone for it on the dispatch board\./);
    assert.deepEqual(await one(`SELECT d.technician, j.assigned_to FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE j.job_id='JOB-21'`), { technician: null, assigned_to: '' });
    // A completed job freed its slot too: reopening it after the slot was given away also unassigns it.
    await pg.exec(`UPDATE legacy_job_dispatch SET technician='${TECH}' WHERE job=(SELECT id FROM legacy_jobs WHERE job_id='JOB-21'); UPDATE legacy_jobs SET scheduled_at='2026-12-24T15:00:00Z' WHERE job_id='JOB-21'`);
    await post({ kind: 'job', id: 'JOB-22', action: 'close', mark: 'completed' });
    await pg.exec(`UPDATE legacy_jobs SET scheduled_at='2026-12-22T15:00:00Z' WHERE job_id='JOB-21'`);
    assert.match((await post({ kind: 'job', id: 'JOB-22', action: 'reopen' })).body.text, /without a technician: Sam Ortiz now has JOB-21 at that time/);
    // A job whose time is still free keeps its technician.
    await post({ kind: 'job', id: 'JOB-23', action: 'close', mark: 'cancelled' });
    assert.match((await post({ kind: 'job', id: 'JOB-23', action: 'reopen' })).body.text, /It is back to scheduled\.$/);
    assert.equal((await one(`SELECT d.technician FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE j.job_id='JOB-23'`)).technician, TECH);
  } finally { await pg.close(); }
});

test('voiding an invoice stops it being chased or paid, and Reopen says the old pay link stays closed', async () => {
  const { pg, post, one } = await world();
  const INVOICE = '77777777-7777-4777-8777-777777777777';
  try {
    await pg.exec(`INSERT INTO legacy_owner_documents VALUES ('${INVOICE}','invoice','November support','sent');
      CREATE TABLE legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', stripe_link_id text, stripe_link_url text);
      CREATE TABLE legacy_invoice_events (id bigserial PRIMARY KEY, document uuid NOT NULL, event text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO legacy_invoices(document,amount_cents,due_date) VALUES ('${INVOICE}',12000,'2026-12-30');`);
    assert.equal((await post({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'trashed' })).status, 409, 'an open invoice is not trashed');
    const voided = await post({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'void' });
    assert.equal(voided.status, 200);
    assert.match(voided.body.text, /Marked November support as Void\. .* No payment reminders will go out for it\./);
    assert.equal((await one('SELECT status FROM legacy_invoices WHERE document=$1', [INVOICE])).status, 'void');
    const reopened = await post({ kind: 'invoice', id: INVOICE, action: 'reopen' });
    assert.match(reopened.body.text, /open again and counts as unpaid\. Its old pay link stays closed/);
    assert.equal((await one('SELECT status FROM legacy_invoices WHERE document=$1', [INVOICE])).status, 'open');
    const events = (await pg.query('SELECT event FROM legacy_invoice_events ORDER BY id')).rows.map(row => row.event);
    assert.deepEqual(events, ['void', 'reopened']);
  } finally { await pg.close(); }
});

test('an invoice whose Stripe pay link cannot be closed is not voided', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const INVOICE = '88888888-8888-4888-8888-888888888888';
  try {
    await pg.exec(`CREATE TABLE legacy_owner_documents (id uuid PRIMARY KEY, kind text NOT NULL, title text NOT NULL, status text NOT NULL);
      INSERT INTO legacy_owner_documents VALUES ('${INVOICE}','invoice','December support','sent');
      CREATE TABLE legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', stripe_link_id text, stripe_link_url text);
      CREATE TABLE legacy_invoice_events (id bigserial PRIMARY KEY, document uuid NOT NULL, event text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO legacy_invoices VALUES ('${INVOICE}',9000,'2026-12-30','open','plink_1','https://buy.stripe.com/test');`);
    const handler = createOwnerMarksHandler({ getDb: () => db, requireOwner: async () => ({}), env: {}, stripeFetch: async () => { throw new Error('offline'); } });
    const response = await handler(new Request('https://legacyai.space/api/owner/marks', { method: 'POST', body: JSON.stringify({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'void' }) }));
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /so nothing was changed and the customer can still pay it/);
    assert.equal((await pg.query('SELECT status FROM legacy_invoices')).rows[0].status, 'open');
  } finally { await pg.close(); }
});

test('a planned follow-up email can be stopped before it sends and reopened as a draft', async () => {
  const { pg, post, one } = await world();
  try {
    const step = (await one(`SELECT id FROM legacy_followup_steps WHERE step=2`)).id;
    const sent = (await one(`SELECT id FROM legacy_followup_steps WHERE step=1`)).id;
    assert.equal((await post({ kind: 'followup', id: sent, action: 'close', mark: 'stopped' })).status, 409, 'an email already sent cannot be stopped');
    assert.match((await post({ kind: 'followup', id: step, action: 'close', mark: 'stopped' })).body.text, /Marked Follow-up email 2 to Readiness Check \(test\) as Stopped\..* It will not be sent\./);
    assert.equal((await one('SELECT status FROM legacy_followup_steps WHERE id=$1', [step])).status, 'cancelled');
    assert.match((await post({ kind: 'followup', id: step, action: 'reopen' })).body.text, /It is a draft again and is not sent until you approve it\./);
    assert.equal((await one('SELECT status FROM legacy_followup_steps WHERE id=$1', [step])).status, 'draft');
  } finally { await pg.close(); }
});

test('the owner can mark a job completed, and Reopen puts it back where it was', async () => {
  const { pg, db, post, one } = await world();
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env: { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' } });
  try {
    await jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id: 'JOB-7', customer_name: 'Lee Roe', photos: false }) }));
    assert.match((await post({ kind: 'job', id: 'JOB-7', action: 'close', mark: 'completed' })).body.text, /as Completed\..* It is recorded as done\./);
    let row = await one(`SELECT status, done_at FROM legacy_jobs WHERE job_id='JOB-7'`);
    assert.equal(row.status, 'done'); assert.ok(row.done_at);
    assert.match((await post({ kind: 'job', id: 'JOB-7', action: 'reopen' })).body.text, /It is back to scheduled\./);
    row = await one(`SELECT status, done_at FROM legacy_jobs WHERE job_id='JOB-7'`);
    assert.equal(row.status, 'scheduled'); assert.equal(row.done_at, null);
  } finally { await pg.close(); }
});

test('snooze ends at 8:00 AM Indiana time, through the daylight-saving change', () => {
  const fmt = at => at.toISOString();
  // Saturday Mar 7 2026, 10:00 PM in Indiana (EST); tomorrow is Mar 8, the change to EDT.
  const sat = new Date('2026-03-08T03:00:00Z');
  assert.equal(fmt(snoozeUntil('tomorrow', sat)), '2026-03-08T12:00:00.000Z', '8 AM EDT');
  assert.equal(fmt(snoozeUntil('monday', sat)), '2026-03-09T12:00:00.000Z');
  // Sunday Dec 20 2026, 12:30 PM EST.
  const sun = new Date('2026-12-20T17:30:00Z');
  assert.equal(fmt(snoozeUntil('tomorrow', sun)), '2026-12-21T13:00:00.000Z', '8 AM EST');
  assert.equal(fmt(snoozeUntil('monday', sun)), '2026-12-21T13:00:00.000Z');
  assert.equal(fmt(snoozeUntil('month', sun)), '2027-01-20T13:00:00.000Z');
  assert.equal(fmt(snoozeUntil('2026-12-24', sun)), '2026-12-24T13:00:00.000Z');
  assert.equal(snoozeUntil('2026-12-20', new Date('2026-12-20T14:00:00Z')), null, 'today at 8 AM has passed by 9 AM');
  assert.equal(snoozeUntil('soon', sun), null);
  // Monday from a Monday is the next one, a week on.
  assert.equal(fmt(snoozeUntil('monday', new Date('2026-12-21T15:00:00Z'))), '2026-12-28T13:00:00.000Z');
});

test('calls, bookings and reviews take the owner\'s own outcome without changing or sending anything', async () => {
  const { pg, post } = await world();
  try {
    await pg.exec(`CREATE TABLE legacy_assistant_events (id bigserial PRIMARY KEY, kind text, channel text, visitor_name text, contact text, created_at timestamptz DEFAULT now());
      INSERT INTO legacy_assistant_events(kind,channel,visitor_name) VALUES ('missed_call','phone','Pat Caller');
      CREATE TABLE legacy_live_bookings (request_id text PRIMARY KEY, starts_at timestamptz, ends_at timestamptz, status text);
      INSERT INTO legacy_live_bookings VALUES ('req-1','2026-12-22T15:00:00Z','2026-12-22T16:00:00Z','confirmed');
      CREATE TABLE legacy_review_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_name text, status text);
      INSERT INTO legacy_review_requests(customer_name,status) VALUES ('Lee Roe','answered');`);
    assert.match((await post({ kind: 'call', id: '1', action: 'close', mark: 'spam' })).body.text, /Marked Pat Caller \(phone\) as Spam\./);
    assert.match((await post({ kind: 'booking', id: 'req-1', action: 'close', mark: 'no_show' })).body.text, /Marked Booking for Tue, Dec 22, 10:00 AM as Customer no-show\./);
    assert.equal((await pg.query(`SELECT status FROM legacy_live_bookings`)).rows[0].status, 'confirmed', 'the booking itself is not changed');
    const review = (await pg.query('SELECT id FROM legacy_review_requests')).rows[0].id;
    assert.match((await post({ kind: 'review', id: review, action: 'close', mark: 'resolved' })).body.text, /Marked Review from Lee Roe as Resolved\./);
    assert.equal((await post({ kind: 'call', id: '99', action: 'close', mark: 'handled' })).status, 404);
  } finally { await pg.close(); }
});

test('a job no-show takes it off the schedule, and a written-off invoice is not chased', async () => {
  const { pg, db, post, one } = await world();
  const INVOICE = '99999999-9999-4999-8999-999999999999';
  const jobs = createJobHandler({ getDb: () => db, mail: async () => true, env: { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' } });
  try {
    await jobs(new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ job_id: 'JOB-3', customer_name: 'Kim Doe', photos: false }) }));
    assert.match((await post({ kind: 'job', id: 'JOB-3', action: 'close', mark: 'no_show' })).body.text, /as Customer no-show/);
    assert.equal((await one(`SELECT status FROM legacy_jobs WHERE job_id='JOB-3'`)).status, 'cancelled');
    assert.equal((await one(`SELECT detail FROM legacy_job_events WHERE status='cancelled'`)).detail, 'customer no-show, by the owner');
    await pg.exec(`INSERT INTO legacy_owner_documents VALUES ('${INVOICE}','invoice','October support','sent');
      CREATE TABLE legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', stripe_link_id text, stripe_link_url text);
      CREATE TABLE legacy_invoice_events (id bigserial PRIMARY KEY, document uuid NOT NULL, event text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO legacy_invoices(document,amount_cents,due_date) VALUES ('${INVOICE}',5000,'2026-10-30');`);
    assert.match((await post({ kind: 'invoice', id: INVOICE, action: 'close', mark: 'written_off' })).body.text, /as Written off/);
    assert.equal((await one('SELECT status FROM legacy_invoices WHERE document=$1', [INVOICE])).status, 'void', 'the chase and the pay page only act on open invoices');
    assert.equal((await one('SELECT event FROM legacy_invoice_events')).event, 'written_off');
  } finally { await pg.close(); }
});

test('the PIN page without its setup link points to the workspace PIN section, and the console link is checked after sign-in', async () => {
  const { readFile } = await import('node:fs/promises');
  const setup = await readFile(new URL('../dist/owner/pin/setup.js', import.meta.url), 'utf8');
  assert.doesNotMatch(setup, /'Open your private setup link to continue\.'/);
  assert.match(setup, /href:'\/owner\/#s-pin'/);
  const page = await readFile(new URL('../dist/owner/pin/index.html', import.meta.url), 'utf8');
  assert.match(page, /<a href="\/owner\/">Back to your Private workspace<\/a>/);
  const app = await readFile(new URL('../src/owner/app.js', import.meta.url), 'utf8');
  assert.match(app, /await refresh\(\);\n\s*\/\/ The console link is checked again here[^\n]*\n\s*await showConsoleLink\(\);/);
});

test('the owner\'s choices reach past the workspace: Not a lead leaves the lead counts, Spam leaves the daily update, a closed review gets no nudge', async () => {
  const { pg, db, post } = await world();
  const REVIEW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  try {
    const leads = async () => (await moneyBySource(db, { start: '2000-01-01', end: '2100-01-01' })).totals.leads;
    assert.equal(await leads(), 1, 'before any choice the visitor inquiry is a lead');
    assert.equal((await post({ kind: 'inquiry', id: VISITOR, action: 'close', mark: 'not_a_lead' })).status, 200);
    assert.equal(await leads(), 0, 'Not a lead takes it out of the lead count');
    assert.deepEqual([...await markedIds(db, 'inquiry', [VISITOR, QUOTE], NOT_A_LEAD)], [VISITOR]);
    // Still out after it goes on to Trash, and back in once reopened.
    await post({ kind: 'inquiry', id: VISITOR, action: 'close', mark: 'trashed' });
    assert.equal(await leads(), 0);
    await post({ kind: 'inquiry', id: VISITOR, action: 'reopen' }); await post({ kind: 'inquiry', id: VISITOR, action: 'reopen' });
    assert.equal(await leads(), 1);

    await pg.exec(`CREATE TABLE legacy_assistant_events (id bigserial PRIMARY KEY, visitor_name text, contact text, channel text NOT NULL DEFAULT 'phone');
      INSERT INTO legacy_assistant_events(visitor_name,channel) VALUES ('Robocall','phone'),('Pat','phone');`);
    await post({ kind: 'call', id: '1', action: 'close', mark: 'spam' });
    assert.deepEqual([...await markedIds(db, 'call', ['1', '2'], SPAM_CALL)], ['1']);

    await ensureReviewSchema(db);
    await pg.exec(`INSERT INTO legacy_review_requests(id,job_id,customer_name,customer_email,status,updated_at) VALUES
      ('${REVIEW}','JOB-1','Kim','kim@example.com','approved',now() - interval '30 days'),('${OTHER}','JOB-2','Lou','lou@example.com','approved',now() - interval '30 days')`);
    await post({ kind: 'review', id: REVIEW, action: 'close', mark: 'resolved' });
    const nudges = [];
    const ladder = createReviewLadder({ getDb: () => db, mail: async message => { nudges.push(message); return true; }, env: { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', OWNER_EMAIL: 'owner@example.com' } });
    const ran = await ladder();
    assert.deepEqual(ran.pending.map(item => item.customer), ['Lou'], 'the review the owner resolved gets no nudge');
  } finally { await pg.close(); }
});
