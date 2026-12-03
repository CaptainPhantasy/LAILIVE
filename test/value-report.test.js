import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createValueReport, createValueReportHandler, createAdminValueReportHandler, previousMonth, parseHours, describeHours, senderFor } from '../lib/value-report.js';
import { readableAccent } from '../lib/stationery/client-report.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', CRON_SECRET: 'cron' };
const at = new Date('2026-12-01T14:05:00Z');

test('the previous month is bounded by local midnight in Indianapolis', () => {
  const { start, end, label } = previousMonth(at);
  assert.equal(label, 'November 2026');
  assert.equal(start.toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(end.toISOString(), '2026-12-01T05:00:00.000Z');
  assert.equal(previousMonth(new Date('2027-01-01T15:00:00Z')).label, 'December 2026');
});

async function seed(pg) {
  await pg.query(`CREATE TABLE legacy_assistant_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, channel text NOT NULL, visitor_name text NOT NULL DEFAULT '', contact text NOT NULL DEFAULT '', question text NOT NULL DEFAULT '', summary text NOT NULL DEFAULT '', conversation_id text NOT NULL DEFAULT '', emailed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`);
  // Nov 10 2026 is a Tuesday. 15:00Z = 10 AM local (business hours); 02:00Z Nov 11 = 9 PM Nov 10 local.
  await pg.query(`INSERT INTO legacy_assistant_events(kind,channel,visitor_name,summary,created_at,conversation_id) VALUES
    ('contact_request','phone','Pat','Wants a quote for a website.','2026-11-10T15:00:00Z','call-1'),
    ('unanswered_question','phone','Pat','Asked about hosting.','2026-11-10T15:02:00Z','call-1'),
    ('contact_request','phone','Sam','Burst pipe, asked for a callback.','2026-11-11T02:00:00Z','call-2'),
    ('contact_request','phone','','No conversation took place.','2026-11-12T15:00:00Z','call-3'),
    ('contact_request','web','Ann','Asked about prices.','2026-11-20T15:00:00Z','chat-1'),
    ('contact_request','phone','Old','Last month.','2026-10-20T15:00:00Z','call-0')`);
  await pg.query(`UPDATE legacy_assistant_events SET emailed = true WHERE conversation_id = 'call-1' AND kind = 'contact_request'`);
  await pg.query(`CREATE TABLE legacy_owner_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), call_id text NOT NULL DEFAULT '', kind text NOT NULL, title text NOT NULL DEFAULT '', content text NOT NULL DEFAULT '', recipient text NOT NULL DEFAULT '', status text NOT NULL, version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz)`);
  await pg.query(`INSERT INTO legacy_owner_documents(kind,status,delivered_at) VALUES ('quote','sent','2026-11-05T15:00:00Z'),('invoice','sent','2026-11-06T15:00:00Z'),('quote','draft',NULL)`);
  await pg.query(`CREATE TABLE legacy_invoices (document uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL, paid_at timestamptz)`);
  await pg.query(`INSERT INTO legacy_invoices(amount_cents,due_date,status,paid_at) VALUES (73500,'2026-11-20','paid','2026-11-18T15:00:00Z'),(20000,'2026-11-20','open',NULL)`);
  await pg.query(`CREATE TABLE legacy_review_events (id bigserial PRIMARY KEY, request_id uuid NOT NULL, event text NOT NULL, detail text, created_at timestamptz NOT NULL DEFAULT now())`);
  // An approved request whose email failed has no 'sent' event; a low rating with no note has no 'feedback'.
  await pg.query(`INSERT INTO legacy_review_events(request_id,event,detail,created_at) VALUES
    (gen_random_uuid(),'approved',NULL,'2026-11-03T15:00:00Z'),
    (gen_random_uuid(),'sent',NULL,'2026-11-03T15:00:01Z'),
    (gen_random_uuid(),'approved',NULL,'2026-11-04T15:00:00Z'),
    (gen_random_uuid(),'rated','5','2026-11-04T18:00:00Z'),
    (gen_random_uuid(),'rated','2','2026-11-05T18:00:00Z'),
    (gen_random_uuid(),'rated','1','2026-11-06T18:00:00Z'),
    (gen_random_uuid(),'feedback','40','2026-11-06T18:05:00Z')`);
}

test('the report counts only what was recorded last month and leaves unused services out', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  try {
    await seed(pg);
    const report = createValueReport({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, now: () => at.getTime() });
    const result = await report.send();
    assert.equal(result.sent, true);
    assert.deepEqual(result.metrics.calls, 3);
    assert.equal(result.metrics.realCalls, 2);
    assert.equal(result.metrics.afterHours, 1);
    assert.equal(result.metrics.paidCents, 73500);
    assert.equal(result.metrics.bookings, null, 'no bookings table means the line is left out');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].to, OWNER_ADDRESSES);
    assert.equal(sent[0].subject, 'Legacy AI: your November 2026 report');
    assert.doesNotMatch(sent[0].subject + sent[0].body + sent[0].html, /Easy Street/, 'the platform name stays out of client mail');
    assert.match(sent[0].body, /- 2 calls answered by your receptionist \(up 1 from October\), plus 1 caller who hung up before speaking\./);
    assert.match(sent[0].body, /- 1 call summary emailed to you as the calls ended\./, 'only summaries whose email went out are claimed');
    assert.doesNotMatch(sent[0].body, /each summarized and sent/);
    assert.match(sent[0].body, /1 call came in outside 8 AM to 5 PM on weekdays/);
    assert.match(sent[0].html, /<ul/, 'the lines are a real list in the HTML');
    assert.match(sent[0].html, /Your November 2026 report/);
    assert.doesNotMatch(sent[0].html, /legacy-ai-lockup/, 'no Legacy AI logo on a client report');
    assert.equal(sent[0].from, 'Legacy AI <reports@legacyai.space>');
    assert.equal(sent[0].replyTo, OWNER_ADDRESSES[0]);
    assert.match(sent[0].body, /1 quote sent to customers on your letterhead/);
    assert.match(sent[0].body, /1 invoice marked paid, \$735\.00 recorded/);
    assert.match(sent[0].body, /1 customer sent a review request/);
    assert.match(sent[0].body, /1 customer rated you 4 or 5 stars/);
    assert.match(sent[0].body, /1 customer sent you a private note/);
    assert.doesNotMatch(sent[0].body, /appointment|Last month|left a name/);
  } finally { await pg.close(); }
});

test('an empty month says so instead of printing zeros', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const report = createValueReport({ getDb: () => db, mail: async () => true, env, now: () => at.getTime() });
    const built = await report.build();
    assert.match(built.body, /Nothing was recorded for Legacy AI in November 2026/);
  } finally { await pg.close(); }
});

test('the cron route needs the secret and a preview sends nothing', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  try {
    await seed(pg);
    const report = createValueReport({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, now: () => at.getTime() });
    const handler = createValueReportHandler({ report, env, secretMatches: (a, b) => Boolean(a) && a === b });
    assert.equal((await handler(new Request('https://legacyai.space/api/owner/value-report'))).status, 401);
    const preview = await handler(new Request('https://legacyai.space/api/owner/value-report?preview=1', { headers: { authorization: 'Bearer cron' } }));
    assert.equal(preview.status, 200);
    assert.equal(sent.length, 0);
    const body = await preview.json();
    assert.equal(body.recipients, OWNER_ADDRESSES.length);
    assert.equal(body.owner, undefined, 'owner addresses are not returned');
  } finally { await pg.close(); }
});

test('a database failure stops the report instead of emailing a wrong one', async () => {
  const sent = [];
  const broken = { execute: async () => { throw Object.assign(new Error('connection terminated'), { code: '57P01' }); } };
  const report = createValueReport({ getDb: () => broken, mail: async message => { sent.push(message); return true; }, env, now: () => at.getTime() });
  await assert.rejects(report.send());
  assert.equal(sent.length, 0);
});

test('after-hours follows the company\'s own working hours, and unreadable hours leave the line out', async () => {
  assert.deepEqual(parseHours('Monday–Friday, 8am–5pm Indiana time'), { days: [1, 2, 3, 4, 5], start: 480, end: 1020 });
  assert.deepEqual(parseHours('Mon-Sat 7:30am to 6pm'), { days: [1, 2, 3, 4, 5, 6], start: 450, end: 1080 });
  assert.deepEqual(parseHours('weekdays 8 to 5'), { days: [1, 2, 3, 4, 5], start: 480, end: 1020 });
  assert.equal(parseHours('by appointment'), null);
  // A second schedule is not dropped silently: the after-hours claim is left out instead.
  assert.equal(parseHours('Mon-Fri 8am-5pm; Sat 9am-1pm'), null);
  assert.equal(parseHours('Mon-Fri 8am-5pm and Saturday 9 to 1'), null);
  assert.equal(parseHours('Mon-Fri, Sat 8am-5pm'), null);
  assert.deepEqual(parseHours('Mon, Wed, Fri 9am-3pm'), { days: [1, 3, 5], start: 540, end: 900 });
  assert.equal(describeHours(parseHours('Mon-Sat 7:30am to 6pm')), 'Monday to Saturday, 7:30 AM to 6 PM');
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  try {
    await seed(pg);
    await pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now(), platform jsonb)`);
    const record = { slug: 'simple-man', status: 'ready', company: { name: 'Simple Man Plumbing', domain: 'simplemanplumbing.tech', brandColor: '#f2c94c', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'dave@example.test', notificationEmails: ['dave@example.test'], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: 'Monday to Saturday, 7am to 10pm' } };
    await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ('simple-man','{}'::jsonb,'ready',$1::jsonb)`, [JSON.stringify(record)]);
    const report = createValueReport({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env: { ...env, TENANT_SLUG: 'simple-man' }, now: () => at.getTime() });
    const built = await report.build();
    assert.equal(built.metrics.afterHours, 0, 'the 9 PM Tuesday call is inside their hours');
    assert.doesNotMatch(built.body, /outside/);
    assert.equal(built.from, 'Simple Man Plumbing <reports@legacyai.space>', 'sent in the client company\'s name');
    assert.match(built.html, /Simple Man Plumbing/);
    assert.doesNotMatch(built.html, /#f2c94c/i, 'a pale brand colour is darkened until it reads on white');
    assert.match(built.body, /https:\/\/simplemanplumbing\.tech\/owner\//);
    await pg.query(`UPDATE legacy_tenants SET platform = jsonb_set(platform, '{receptionist,hours}', '"whenever we can"')`);
    const unread = await report.build();
    assert.equal(unread.metrics.afterHours, null, 'hours that cannot be read leave the after-hours line out');
  } finally { await pg.close(); }
  assert.equal(senderFor('Bob\'s "Best" <Plumbing>'), "Bob's Best Plumbing <reports@legacyai.space>");
  assert.ok(readableAccent('#f2c94c') !== '#f2c94c');
  assert.equal(readableAccent('#244337'), '#244337');
});

test('the console previews the report and sends a test only to the platform owner', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  try {
    await seed(pg);
    const report = createValueReport({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, now: () => at.getTime() });
    const handler = createAdminValueReportHandler({ report, requireAdmin: async () => ({}) });
    const preview = await (await handler(new Request('https://legacyai.space/api/admin/value-report'))).json();
    assert.match(preview.html, /<!doctype html>/);
    assert.equal(sent.length, 0, 'preview sends nothing');
    const test_ = await handler(new Request('https://legacyai.space/api/admin/value-report', { method: 'POST', body: JSON.stringify({ action: 'test' }) }));
    assert.equal(test_.status, 200);
    assert.deepEqual(sent[0].to, OWNER_ADDRESSES[0]);
    assert.match(sent[0].subject, /^Test: /);
    const denied = createAdminValueReportHandler({ report, requireAdmin: async () => { throw Object.assign(new Error('no'), { status: 401 }); } });
    assert.equal((await denied(new Request('https://legacyai.space/api/admin/value-report'))).status, 401);
  } finally { await pg.close(); }
});
