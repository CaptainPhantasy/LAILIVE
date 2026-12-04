import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createJobHandler } from '../lib/jobs.js';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerEmailIntake } from '../lib/owner-email-intake.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';
import { zipPoint, zipIn, milesBetween, rankTechnicians, needsFromWording, createDispatcher, createOwnerDispatchHandler, createDispatchLinkHandler, withDispatch } from '../lib/dispatch.js';

// Service 18, The Dispatcher: who is closest, who is free, who has the right truck. Suggested with
// reasons, decided by the owner (one tap or a reply to Darla), then shown to the technician.

const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret', RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', HOSTINGER_MAIL_WEBHOOK_SECRET: 'hook-secret', HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'ACdarla', OWNER_INTAKE_ADDRESS: 'darla@legacyai.space', OWNER_INTAKE_AUTHSERV: 'mx1.hostinger.com', CRON_SECRET: 'cron-secret' }; // steward:allow
const at = iso => new Date(iso).getTime();
const create = body => new Request('https://legacyai.space/api/frontdesk/jobs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify(body) });

async function world() {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async message => { sent.push(message); return true; };
  const dispatcher = createDispatcher({ getDb: () => db, mail, env, now: () => at('2026-12-04T15:00:00Z') });
  const jobs = withDispatch(createJobHandler({ getDb: () => db, mail, env }), dispatcher, { log: () => {} });
  const links = createDispatchLinkHandler({ dispatcher, getDb: () => db, env, now: () => at('2026-12-04T15:00:00Z') });
  const crew = {};
  for (const tech of [
    { name: 'Alex Rivers', email: 'alex@crew.test', home_zip: '47448', skills: 'drain cleaning', equipment: 'sewer camera, jetter', truck: 'Box truck 2' },   // Nashville IN
    { name: 'Sam Ortiz', email: 'sam@crew.test', home_zip: '46220', skills: 'drain cleaning, water heaters', equipment: 'sewer camera', truck: 'Van 1' },       // Indianapolis north
    { name: 'Pat Lowe', email: '', home_zip: '47401', skills: 'water heaters', equipment: '', truck: 'Van 3' },                                                  // Bloomington
  ]) crew[tech.name.split(' ')[0]] = (await dispatcher.saveTechnician(tech)).technician;
  return { pg, db, sent, dispatcher, jobs, links, crew, close: () => pg.close() };
}
const linkIn = (text, kind) => (text.match(new RegExp(`https://legacyai\\.space/api/frontdesk/dispatch\\?${kind}=[A-Za-z0-9._-]+`)) || [])[0];

test('distance comes from the bundled ZIP table, as straight-line miles', () => {
  assert.equal(zipPoint('47448').zip, '47448');
  assert.equal(zipPoint('00000'), null);
  assert.equal(zipPoint('47448-1234').zip, '47448');
  const miles = milesBetween('47448', '47401');            // Nashville IN to Bloomington IN
  assert.ok(miles > 12 && miles < 22, `about 17 miles, got ${miles}`);
  assert.equal(milesBetween('47448', '47448'), 0);
  assert.equal(milesBetween('47448', '99999'), null);
  assert.equal(zipIn('10460 N Meridian St, Indianapolis, IN 46290'), '46290', 'the house number is not the ZIP');
  assert.equal(zipIn('412 Walnut St, Bloomington'), '');
});

test('the nearest technician who is free and equipped comes first, and every line says why', () => {
  const technicians = [
    { id: 'a', name: 'Alex', home_zip: '47448', skills: ['drain cleaning'], equipment: ['sewer camera', 'jetter'], truck: 'Box truck 2', active: true },
    { id: 's', name: 'Sam', home_zip: '46220', skills: [], equipment: ['sewer camera'], truck: 'Van 1', active: true },
    { id: 'p', name: 'Pat', home_zip: '47401', skills: ['water heaters'], equipment: [], truck: 'Van 3', active: true },
    { id: 'x', name: 'Gone', home_zip: '47401', skills: [], equipment: ['sewer camera'], truck: '', active: false },
  ];
  const job = { zip: '47401', needs: ['sewer camera'], start: at('2026-12-05T19:00:00Z'), minutes: 120 };
  const ranked = rankTechnicians({ job, technicians });
  assert.deepEqual(ranked.map(entry => entry.name), ['Alex', 'Sam', 'Pat'], 'inactive people are left out; the equipped ones come first, nearest first');
  assert.equal(ranked[0].eligible, true);
  assert.match(ranked[0].reasons.join(' | '), /miles from home base \(47448\), straight line \| free 2:00 PM to 4:00 PM \| has sewer camera/);
  assert.equal(ranked[2].eligible, false, 'Pat is nearest but has no camera');
  assert.match(ranked[2].reasons.join(' | '), /does not have sewer camera/);
  // Alex is on another job in that window: he is shown as busy and Sam is the suggestion.
  const busy = rankTechnicians({ job, technicians, booked: [{ technician: 'a', job_id: 'JOB-7', zip: '47448', start: at('2026-12-05T18:00:00Z'), end: at('2026-12-05T20:00:00Z') }] });
  assert.equal(busy[0].name, 'Sam');
  assert.match(busy.find(entry => entry.name === 'Alex').reasons.join(' | '), /busy then: JOB-7, 1:00 PM to 3:00 PM/);
  // Sam finishes a job in Bloomington an hour before: his distance is measured from there, not from home.
  const chained = rankTechnicians({ job, technicians, booked: [{ technician: 's', job_id: 'JOB-8', zip: '47401', start: at('2026-12-05T16:00:00Z'), end: at('2026-12-05T18:00:00Z') }] });
  assert.match(chained.find(entry => entry.name === 'Sam').reasons[0], /^0 miles from JOB-8 \(47401\), the job before this one, straight line$/);
  assert.equal(chained[0].name, 'Sam');
  // What cannot be known is said, not guessed.
  const vague = rankTechnicians({ job: { zip: '', needs: [], start: null, minutes: 120 }, technicians });
  assert.match(vague[0].reasons.join(' | '), /distance unknown: the job has no ZIP code \| the job has no time yet, so their day was not checked \| the job lists no special equipment/);
});

test('what a job needs can be read from its own wording, in the crew\'s own terms', () => {
  const technicians = [{ skills: ['water heaters'], equipment: ['sewer camera', 'jetter'] }, { skills: ['drain cleaning'], equipment: ['sewer camera'] }];
  assert.deepEqual(needsFromWording({ service: 'Sewer camera inspection', notes: 'Bring the jetter in case.' }, technicians), ['sewer camera', 'jetter']);
  assert.deepEqual(needsFromWording({ service: 'Receptionist setup call', notes: '' }, technicians), []);
});

test('the owner keeps a crew list: home base, skills, equipment and truck', async () => {
  const w = await world();
  try {
    assert.equal((await w.dispatcher.technicians()).length, 3);
    assert.match((await w.dispatcher.saveTechnician({ name: 'Bad Zip', home_zip: '00000' })).error, /ZIP code 00000 is not one this page knows/);
    assert.match((await w.dispatcher.saveTechnician({ name: '' })).error, /needs a name/);
    assert.match((await w.dispatcher.saveTechnician({ name: 'alex rivers' })).error, /already a technician called alex rivers/);
    assert.match((await w.dispatcher.saveTechnician({ name: 'New Person', email: 'not-an-email' })).error, /email address/);
    const edited = await w.dispatcher.saveTechnician({ id: w.crew.Pat.id, name: 'Pat Lowe', home_zip: '47401', equipment: 'sewer camera', truck: 'Van 3', active: false });
    assert.deepEqual(edited.technician.equipment, ['sewer camera']);
    assert.equal(edited.technician.active, false);
  } finally { await w.close(); }
});

test('a new job gets a suggestion with reasons, the owner is asked, and nothing is assigned', async () => {
  const w = await world();
  try {
    const before = w.sent.length;
    const created = await (await w.jobs(create({ job_id: 'JOB-21', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: '500 N Walnut St, Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z', source: 'Phone call' }))).json();
    assert.equal(created.ok, true);
    const asked = w.sent.slice(before).find(message => message.subject.includes('[Dispatch JOB-21]'));
    assert.ok(asked, 'the owner is asked');
    assert.deepEqual([].concat(asked.to), OWNER_ADDRESSES);
    assert.match(asked.subject, /^Send Alex Rivers to Dana Field\? \[Dispatch JOB-21\]$/);
    assert.match(asked.body, /Needs: sewer camera \(read from the job's wording\)/);
    assert.match(asked.body, /Suggested: Alex Rivers \(Box truck 2\): [\d.]+ miles from home base \(47448\), straight line; free 2:00 PM to 4:00 PM; has sewer camera/);
    assert.match(asked.body, /- Sam Ortiz \(Van 1\): [\d.]+ miles from home base \(46220\)/);
    assert.match(asked.body, /- Pat Lowe \(Van 3\): .*does not have sewer camera/);
    assert.match(asked.body, /not drive time and knows nothing about traffic\. Nobody has been told anything yet\./);
    assert.ok(linkIn(asked.body, 'confirm'));
    const job = (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-21'`)).rows[0];
    assert.equal(job.assigned_to, '', 'a suggestion is not an assignment');
    assert.equal(w.sent.filter(message => message.to === 'alex@crew.test').length, 0, 'the technician has not been told');
    // Listed needs and a ZIP given with the job are used as given.
    await w.jobs(create({ job_id: 'JOB-22', customer_name: 'Lee Stone', service: 'Tank swap', address: '9 Test Lane', zip: '46220', needs: ['water heaters'], duration_minutes: 180, scheduled_at: '2026-12-05T19:00:00Z' }));
    const second = w.sent.find(message => message.subject.includes('[Dispatch JOB-22]'));
    assert.match(second.subject, /^Send Sam Ortiz to Lee Stone\?/);
    assert.match(second.body, /Needs: water heaters\n/);
    assert.match(second.body, /free 2:00 PM to 5:00 PM/);
    // Nobody fits: the owner is told that, with the reasons, and no confirm link is offered.
    await w.jobs(create({ job_id: 'JOB-23', customer_name: 'Max Ridge', service: 'Excavation', address: 'Nashville, IN 47448', needs: 'excavator' }));
    const third = w.sent.find(message => message.subject.includes('[Dispatch JOB-23]'));
    assert.match(third.subject, /^No technician fits Max Ridge's job/);
    assert.match(third.body, /does not have excavator/);
    assert.equal(linkIn(third.body, 'confirm'), undefined);
    // A job the owner created with a technician already named is recorded as his choice, and not asked about.
    await w.jobs(create({ job_id: 'JOB-24', customer_name: 'Kit Vale', service: 'Drain', assigned_to: 'Sam Ortiz', address: 'Indianapolis, IN 46220' }));
    assert.equal(w.sent.some(message => message.subject.includes('[Dispatch JOB-24]')), false);
    assert.equal((await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-24').assigned.name, 'Sam Ortiz');
  } finally { await w.close(); }
});

test('a job is created normally when there is no crew list, and when dispatch itself fails', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const mail = async message => { sent.push(message); return true; };
  try {
    const empty = withDispatch(createJobHandler({ getDb: () => db, mail, env }), createDispatcher({ getDb: () => db, mail, env }), { log: () => {} });
    assert.equal((await (await empty(create({ job_id: 'JOB-1', customer_name: 'Pat Doe' }))).json()).ok, true);
    assert.equal(sent.some(message => message.subject.includes('[Dispatch')), false, 'no crew, no question');
    const broken = withDispatch(createJobHandler({ getDb: () => db, mail, env }), { onJobCreated: async () => { throw new Error('database gone'); } }, { log: () => {} });
    const response = await broken(create({ job_id: 'JOB-2', customer_name: 'Sam Doe' }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).job_id, 'JOB-2');
    assert.equal((await empty(create({ job_id: 'JOB-2', customer_name: 'Again' }))).status, 409, 'a refused job is passed through untouched');
  } finally { await pg.close(); }
});

test('the owner confirms from the email link; the technician is told and sees it on their own page', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-31', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: '500 N Walnut St, Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z', notes: 'Gate code 4411' }));
    const confirm = linkIn(w.sent.find(message => message.subject.includes('[Dispatch JOB-31]')).body, 'confirm');
    // Opening the link changes nothing (mail scanners open links); it shows the choice and one button.
    const shown = await w.links(new Request(confirm));
    assert.equal(shown.status, 200);
    const html = await shown.text();
    assert.match(html, /<h1>Send Alex Rivers\?<\/h1>/); assert.match(html, /Confirm: send Alex Rivers/); assert.match(html, /straight line/);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-31'`)).rows[0].assigned_to, '');
    const token = new URL(confirm).searchParams.get('confirm');
    const post = () => w.links(new Request(confirm, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ confirm: token }) }));
    const done = await (await post()).text();
    assert.match(done, /Alex Rivers has JOB-31\. Alex Rivers was emailed the job and the page that lists their jobs\./);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-31'`)).rows[0].assigned_to, 'Alex Rivers');
    assert.equal((await w.pg.query(`SELECT count(*)::int AS n FROM legacy_job_events WHERE status='assigned' AND detail='Alex Rivers'`)).rows[0].n, 1);
    const told = w.sent.filter(message => message.to === 'alex@crew.test');
    assert.equal(told.length, 1);
    assert.match(told[0].subject, /^New job: Dana Field, Saturday, December 5 at 2:00 PM EST$/);
    assert.match(told[0].body, /Bring: sewer camera/); assert.match(told[0].body, /Notes: Gate code 4411/);
    // Pressing again (or a second owner address following the same link) changes and sends nothing.
    assert.match(await (await post()).text(), /Alex Rivers already has JOB-31\./);
    assert.equal(w.sent.filter(message => message.to === 'alex@crew.test').length, 1);
    // The technician's own page lists the job, and its button opens the real job page.
    const crewLink = linkIn(told[0].body, 'crew');
    const mine = await (await w.links(new Request(crewLink))).text();
    assert.match(mine, /<h1>Alex Rivers<\/h1>/); assert.match(mine, /Dana Field/); assert.match(mine, /Saturday, December 5 at 2:00 PM EST/); assert.match(mine, /Gate code 4411/);
    const open = (mine.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=[A-Za-z0-9._-]+/) || [])[0];
    const jobPage = await w.jobs(new Request(open));
    assert.equal(jobPage.status, 200); assert.match(await jobPage.text(), /<h1>Dana Field<\/h1>/);
    // Another technician's page does not show it; a bad or wrong-kind link opens nothing.
    assert.doesNotMatch(await (await w.links(new Request(w.dispatcher.links.crew(w.crew.Sam.id)))).text(), /Dana Field/);
    assert.equal((await w.links(new Request('https://legacyai.space/api/frontdesk/dispatch?crew=nope'))).status, 401);
    assert.equal((await w.links(new Request(`https://legacyai.space/api/frontdesk/dispatch?crew=${token}`))).status, 401);
    assert.equal((await w.links(new Request('https://legacyai.space/api/frontdesk/dispatch?confirm=nope'))).status, 401);
  } finally { await w.close(); }
});

test('a technician who is busy then is not double-booked unless the owner says so', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-41', customer_name: 'First Job', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T19:00:00Z' }));
    assert.equal((await w.dispatcher.assign('JOB-41', 'Alex Rivers')).ok, true);
    await w.jobs(create({ job_id: 'JOB-42', customer_name: 'Second Job', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T20:00:00Z' }));
    const asked = w.sent.find(message => message.subject.includes('[Dispatch JOB-42]'));
    assert.match(asked.subject, /^Send Sam Ortiz to Second Job\?/, 'Alex is nearer but busy, so Sam is suggested');
    assert.match(asked.body, /Alex Rivers \(Box truck 2\): .*busy then: JOB-41, 2:00 PM to 4:00 PM/);
    const refused = await w.dispatcher.assign('JOB-42', 'Alex Rivers');
    assert.equal(refused.ok, false); assert.equal(refused.busy, true); assert.match(refused.error, /Alex Rivers is busy then: JOB-41.*Nothing was changed\./);
    assert.equal((await w.dispatcher.assign('JOB-42', 'Alex Rivers', { anyway: true })).ok, true);
    // A finished job cannot be reassigned, and an unknown name or job changes nothing.
    await w.pg.query(`UPDATE legacy_jobs SET status='done' WHERE job_id='JOB-41'`);
    assert.match((await w.dispatcher.assign('JOB-41', 'Sam Ortiz')).error, /already complete/);
    assert.match((await w.dispatcher.assign('JOB-42', 'Nobody Here')).error, /Nobody active on your crew is called "Nobody Here"/);
    assert.equal((await w.dispatcher.assign('JOB-99', 'Sam Ortiz')).status, 404);
  } finally { await w.close(); }
});

test('the dispatch board API needs the owner session and does the same things by tap', async () => {
  const w = await world();
  try {
    const signedOut = createOwnerDispatchHandler({ dispatcher: w.dispatcher, requireOwner: async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; } });
    assert.equal((await signedOut(new Request('https://legacyai.space/api/owner/dispatch'))).status, 401);
    const api = createOwnerDispatchHandler({ dispatcher: w.dispatcher, requireOwner: async () => ({ subject: 'owner' }) });
    const post = (body, origin = 'https://legacyai.space') => api(new Request('https://legacyai.space/api/owner/dispatch', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) }));
    await w.jobs(create({ job_id: 'JOB-51', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    const board = await (await api(new Request('https://legacyai.space/api/owner/dispatch'))).json();
    assert.equal(board.technicians.length, 3);
    const job = board.jobs.find(item => item.jobId === 'JOB-51');
    assert.equal(job.suggested.name, 'Alex Rivers'); assert.equal(job.assigned, null); assert.equal(job.ranked.length, 3);
    assert.match(board.note, /not drive time/);
    assert.equal((await post({ action: 'assign', job_id: 'JOB-51', technician_id: w.crew.Sam.id }, 'https://evil.example')).status, 403);
    const added = await (await post({ action: 'technician', name: 'Jo Park', home_zip: '47404', equipment: 'sewer camera', truck: 'Van 4' })).json();
    assert.equal(added.board.jobs.find(item => item.jobId === 'JOB-51').suggested.name, 'Jo Park', 'a nearer equipped technician changes the suggestion');
    assert.equal((await post({ action: 'technician', name: 'Bad', home_zip: '00000' })).status, 400);
    const changed = await (await post({ action: 'job', job_id: 'JOB-51', needs: 'jetter', minutes: 60 })).json();
    assert.equal(changed.board.jobs.find(item => item.jobId === 'JOB-51').suggested.name, 'Alex Rivers', 'only Alex has a jetter');
    assert.equal((await post({ action: 'job', job_id: 'JOB-51', minutes: 5 })).status, 400);
    const assigned = await (await post({ action: 'assign', job_id: 'JOB-51', technician_id: w.crew.Alex.id })).json();
    assert.match(assigned.said, /Alex Rivers has JOB-51\./);
    assert.equal(assigned.board.jobs.find(item => item.jobId === 'JOB-51').assigned.name, 'Alex Rivers');
    assert.deepEqual(assigned.board.technicians.find(tech => tech.name === 'Alex Rivers').jobs.map(item => item.jobId), ['JOB-51']);
    // Pat has no email: the owner is told plainly that nobody was emailed.
    await w.jobs(create({ job_id: 'JOB-52', customer_name: 'Lee Stone', service: 'Tank swap', needs: ['water heaters'], address: 'Bloomington, IN 47401' }));
    assert.match((await (await post({ action: 'assign', job_id: 'JOB-52', technician_id: w.crew.Pat.id })).json()).said, /Pat Lowe has no email on file, so nobody was emailed; tell them yourself\./);
    assert.equal((await post({ action: 'nonsense' })).status, 400);
  } finally { await w.close(); }
});

test('the owner decides by email to Darla: yes, a name, or a plain line', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-61', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.jobs(create({ job_id: 'JOB-62', customer_name: 'Lee Stone', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:30:00Z' }));
    await w.jobs(create({ job_id: 'JOB-63', customer_name: 'Max Ridge', service: 'Tank swap', needs: ['water heaters'], address: 'Indianapolis, IN 46220' }));
    const read = (subject, text) => w.dispatcher.fromOwnerEmail({ subject, text });
    // Not about dispatch: left for Darla's usual reading.
    assert.equal(await read('Quote for Pat', 'Please quote Pat Rivera $640 for setup.'), null);
    assert.equal(await read('hello', 'yes'), null, 'a bare yes with no dispatch subject is not a dispatch answer');
    assert.equal(await read('note', 'send Sam the invoice for JOB-61 when you can'), null);
    // A reply to Darla's question.
    const yes = await read('Re: Send Alex Rivers to Dana Field? [Dispatch JOB-61]', 'Yes\n\nOn Thu, Darla wrote:\n> Suggested: Alex Rivers');
    assert.equal(yes.outcome, 'dispatched'); assert.match(yes.body, /^Alex Rivers has JOB-61\./);
    // Alex is now busy for JOB-62; naming him is refused with the reason and the way to insist.
    const busy = await read('Re: Send Sam Ortiz to Lee Stone? [Dispatch JOB-62]', 'send Alex');
    assert.equal(busy.outcome, 'dispatch-question'); assert.match(busy.body, /Alex Rivers is busy then: JOB-61.*Nothing was changed\. To send them all the same, reply: send Alex anyway\./);
    assert.equal((await read('Re: [Dispatch JOB-62]', 'send Alex anyway')).outcome, 'dispatched');
    // A fresh instruction, both ways round, by first name.
    const fresh = await read('dispatch', 'Hi Darla,\nsend Sam to JOB-63\nThanks');
    assert.equal(fresh.outcome, 'dispatched'); assert.match(fresh.body, /^Sam Ortiz has JOB-63\./);
    assert.match((await read('change', 'assign JOB-63 to Pat Lowe')).body, /^Pat Lowe has JOB-63 \(it was Sam Ortiz's\)\./);
    // Unclear or impossible: asked back, nothing changed.
    assert.match((await read('Re: [Dispatch JOB-62]', 'hmm not sure, wait')).body, /I could not tell who to send for JOB-62/);
    assert.match((await read('x', 'send Chris to JOB-63')).body, /Nobody active on your crew is called "Chris"/);
    assert.equal(await read('x', 'send Sam to JOB-999'), null, 'a job that does not exist is not taken for a dispatch line');
  } finally { await w.close(); }
});

test('a yes to a suggestion that has gone stale assigns nobody and offers who fits now', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-81', customer_name: 'First Job', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.jobs(create({ job_id: 'JOB-82', customer_name: 'Second Job', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T20:00:00Z' }));
    // Both questions suggested Alex. The owner gives him the first job, then says yes to the second.
    assert.match(w.sent.find(message => message.subject.includes('[Dispatch JOB-82]')).subject, /^Send Alex Rivers/);
    assert.equal((await w.dispatcher.assign('JOB-81', 'Alex Rivers')).ok, true);
    const stale = await w.dispatcher.fromOwnerEmail({ subject: 'Re: Send Alex Rivers to Second Job? [Dispatch JOB-82]', text: 'Yes' });
    assert.equal(stale.outcome, 'dispatch-question');
    assert.match(stale.body, /^Things changed since I asked: Alex Rivers is now busy then: JOB-81, 2:00 PM to 4:00 PM\. Nothing was changed\.\n\nNow suggested: Sam Ortiz \(Van 1\): .*\nReply yes to send Sam Ortiz, or reply: send Alex anyway\.$/);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-82'`)).rows[0].assigned_to, '');
    // The next yes means the person now suggested.
    const again = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${stale.subject}`, text: 'yes' });
    assert.match(stale.subject, /\[Dispatch JOB-82\]$/, 'her answer can be replied to');
    assert.equal(again.outcome, 'dispatched'); assert.match(again.body, /^Sam Ortiz has JOB-82\./);
  } finally { await w.close(); }
});

test('through the real intake: only the verified owner can dispatch by email, and Darla answers in one line', async () => {
  const w = await world();
  const OWNER = OWNER_ADDRESSES[1];
  const source = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=s1;\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: ${from}\r\nSubject: x\r\n\r\nbody`;
  const messages = [
    { uid: 1, from: { address: 'stranger@example.test' }, subject: 'Re: [Dispatch JOB-71]', messageId: '<1@t>', date: new Date().toISOString(), source: source('stranger@example.test'), text: 'yes' },
    { uid: 2, from: { address: OWNER }, subject: 'Re: Send Alex Rivers to Dana Field? [Dispatch JOB-71]', messageId: '<2@t>', date: new Date().toISOString(), source: source(OWNER), text: 'send Sam' },
  ];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
    if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source: _s, text: _t, ...summary }) => summary) });
    const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path); const found = messages.find(m => m.uid === Number(match?.[1]));
    if (match?.[2] === '/source') return new Response(found.source); if (match?.[2] === '/text') return Response.json({ data: { text: found.text, html: '' } });
    return Response.json({ data: found });
  };
  try {
    await w.jobs(create({ job_id: 'JOB-71', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    const documents = createOwnerDocumentHandler({ getDb: () => w.db, env, mail: async message => { w.sent.push(message); return true; } });
    const intake = createOwnerEmailIntake({ getDb: () => w.db, documents, mail: async message => { w.sent.push(message); return true; }, env, fetchImpl, dispatcher: w.dispatcher, extract: async () => assert.fail('a dispatch answer must not reach the AI reading'), log: () => {} });
    const before = w.sent.length;
    const result = await (await intake(new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{}' }))).json();
    assert.deepEqual(result.outcomes, ['ignored-sender', 'dispatched']);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-71'`)).rows[0].assigned_to, 'Sam Ortiz');
    const answer = w.sent.slice(before).find(message => message.subject === 'Assigned: JOB-71 [Dispatch JOB-71]');
    assert.ok(answer); assert.match(answer.body, /^Sam Ortiz has JOB-71\. Sam Ortiz was emailed the job/);
    assert.equal(w.sent.slice(before).filter(message => message.to === 'sam@crew.test').length, 1);
  } finally { await w.close(); }
});

test('the dispatch board page is its own page with three layouts, named motion and no stray scripts', () => {
  const html = readFileSync('dist/owner/dispatch/index.html', 'utf8'), css = readFileSync('dist/owner/dispatch/dispatch.css', 'utf8'), js = readFileSync('dist/owner/dispatch/dispatch.js', 'utf8');
  assert.match(html, /<script type="module" src="\/owner\/dispatch\/dispatch\.js"><\/script>/);
  assert.equal((html.match(/<script/g) || []).length, 1, 'one script, from this site');
  assert.match(html, /href="\/owner\/">Back to your workspace/);
  for (const id of ['jobs', 'detail', 'crew', 'tech-form', 'said', 'door-form']) assert.match(html, new RegExp(`id="${id}"`));
  // Three separately built layouts.
  assert.match(css, /@media \(min-width:1180px\)/); assert.match(css, /@media \(min-width:700px\) and \(max-width:1179px\)/); assert.match(css, /@media \(max-width:699px\)/);
  // Motion is named, within 180 to 320 ms, and switched off for people who ask for less.
  for (const name of ['sheet-rise', 'rank-settle', 'tab-slide', 'press']) assert.ok(css.includes(name), name);
  for (const found of css.matchAll(/(\d+)ms/g)) assert.ok(Number(found[1]) === 0 || Number(found[1]) === 40 || Number(found[1]) === 80 || Number(found[1]) === 120 || Number(found[1]) === 160 || (Number(found[1]) >= 180 && Number(found[1]) <= 320), `${found[1]}ms`);
  assert.match(css, /prefers-reduced-motion:reduce/);
  // The page shows what the server worked out and never invents an assignment itself.
  assert.match(js, /\/api\/owner\/dispatch/); assert.doesNotMatch(js, /innerHTML/);
  assert.doesNotMatch(html + css + js, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');
});
