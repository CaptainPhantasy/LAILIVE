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
  const jobs = withDispatch(createJobHandler({ getDb: () => db, mail, env, now: () => at('2026-12-04T15:00:00Z') }), dispatcher, { log: () => {} });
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
  assert.deepEqual(needsFromWording({ service: 'Sewer camera inspection' }, [{ skills: [], equipment: ['camera'] }, { skills: [], equipment: ['sewer camera'] }]), ['sewer camera'], 'the general word is not repeated');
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
    const asked = w.sent.slice(before).find(message => message.subject.includes('[Dispatch JOB-21'));
    assert.ok(asked, 'the owner is asked');
    assert.deepEqual([].concat(asked.to), OWNER_ADDRESSES);
    assert.match(asked.subject, /^Send Alex Rivers to Dana Field\? \[Dispatch JOB-21 #[0-9a-f]{8}\]$/);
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
    const second = w.sent.find(message => message.subject.includes('[Dispatch JOB-22'));
    assert.match(second.subject, /^Send Sam Ortiz to Lee Stone\?/);
    assert.match(second.body, /Needs: water heaters\n/);
    assert.match(second.body, /free 2:00 PM to 5:00 PM/);
    // Nobody fits: the owner is told that, with the reasons, and no confirm link is offered.
    await w.jobs(create({ job_id: 'JOB-23', customer_name: 'Max Ridge', service: 'Excavation', address: 'Nashville, IN 47448', needs: 'excavator' }));
    const third = w.sent.find(message => message.subject.includes('[Dispatch JOB-23'));
    assert.match(third.subject, /^No technician fits Max Ridge's job/);
    assert.match(third.body, /does not have excavator/);
    assert.equal(linkIn(third.body, 'confirm'), undefined);
    // A job the owner created with a technician already named is recorded as his choice, and not asked about.
    await w.jobs(create({ job_id: 'JOB-24', customer_name: 'Kit Vale', service: 'Drain', assigned_to: 'Sam Ortiz', address: 'Indianapolis, IN 46220' }));
    assert.equal(w.sent.some(message => message.subject.includes('[Dispatch JOB-24')), false);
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
    const confirm = linkIn(w.sent.find(message => message.subject.includes('[Dispatch JOB-31')).body, 'confirm');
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
    const asked = w.sent.find(message => message.subject.includes('[Dispatch JOB-42'));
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
    // A cancelled job cannot be assigned either, so an old confirmation link sends nobody.
    await w.pg.query(`UPDATE legacy_jobs SET status='cancelled' WHERE job_id='JOB-42'`);
    const toCancelled = await w.dispatcher.assign('JOB-42', 'Sam Ortiz');
    assert.equal(toCancelled.status, 409); assert.match(toCancelled.error, /was cancelled by the owner, so nobody was assigned/);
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
    const yes = await read(`Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-61')).subject}`, 'Yes\n\nOn Thu, Darla wrote:\n> Suggested: Alex Rivers');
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
    assert.match((await read('Re: [Dispatch JOB-62]', 'hmm not sure, wait')).body, /^I didn't change anything\. To move it, reply with just the name; to cancel, reply undo\. Alex Rivers still has JOB-62, /);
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
    assert.match(w.sent.find(message => message.subject.includes('[Dispatch JOB-82')).subject, /^Send Alex Rivers/);
    assert.equal((await w.dispatcher.assign('JOB-81', 'Alex Rivers')).ok, true);
    const stale = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-82')).subject}`, text: 'Yes' });
    assert.equal(stale.outcome, 'dispatch-question');
    assert.match(stale.body, /^Things changed since I asked: Alex Rivers is now busy then: JOB-81, 2:00 PM to 4:00 PM\. Nothing was changed\.\n\nNow suggested: Sam Ortiz \(Van 1\): .*\nReply yes to send Sam Ortiz, or reply: send Alex anyway\.$/);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-82'`)).rows[0].assigned_to, '');
    // The next yes means the person now suggested.
    const again = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${stale.subject}`, text: 'yes' });
    assert.match(stale.subject, /\[Dispatch JOB-82 #[0-9a-f]{8}\]$/, 'her answer can be replied to, and names who it is about');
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
    const answer = w.sent.slice(before).find(message => message.subject === 'Assigned: JOB-71 [Dispatch JOB-71 r1]');
    assert.ok(answer); assert.match(answer.body, /^Sam Ortiz has JOB-71\. Sam Ortiz was emailed the job/);
    assert.equal(w.sent.slice(before).filter(message => message.to === 'sam@crew.test').length, 1);
  } finally { await w.close(); }
});

// ---- stage 2 review 6182730990 and the Codex bot's threads: one test each -------------------------

test('a yes answers the question it replies to, never a different technician', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-91', customer_name: 'First Job', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.jobs(create({ job_id: 'JOB-92', customer_name: 'Second Job', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T20:00:00Z' }));
    const aboutAlex = w.sent.find(message => message.subject.includes('[Dispatch JOB-92'));
    assert.match(aboutAlex.subject, /^Send Alex Rivers to Second Job\? \[Dispatch JOB-92 #[0-9a-f]{8}\]$/, 'the question names who it is about');
    await w.dispatcher.assign('JOB-91', 'Alex Rivers');
    // Yes to the Alex question: he is busy now, so Darla asks about Sam instead.
    const offer = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${aboutAlex.subject}`, text: 'yes' });
    assert.equal(offer.outcome, 'dispatch-question'); assert.match(offer.body, /Now suggested: Sam Ortiz/);
    // A second yes to the ORIGINAL Alex email is still an answer about Alex. It must not send Sam.
    const again = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${aboutAlex.subject}`, text: 'yes' });
    assert.equal(again.outcome, 'dispatch-question');
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-92'`)).rows[0].assigned_to, '', 'nobody was sent');
    assert.equal(w.sent.filter(message => message.to === 'sam@crew.test').length, 0);
    // Yes to the Sam question sends Sam.
    assert.match((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${offer.subject}`, text: 'Yes.' })).body, /^Sam Ortiz has JOB-92\./);
    // The technician asked about has since left the crew: asked again, nobody substituted.
    await w.jobs(create({ job_id: 'JOB-93', customer_name: 'Third Job', service: 'Tank swap', needs: ['water heaters'], address: 'Indianapolis, IN 46220' }));
    const aboutSam = w.sent.find(message => message.subject.includes('[Dispatch JOB-93'));
    assert.match(aboutSam.subject, /^Send Sam Ortiz/);
    await w.dispatcher.saveTechnician({ id: w.crew.Sam.id, name: 'Sam Ortiz', home_zip: '46220', skills: 'water heaters', active: false });
    const gone = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${aboutSam.subject}`, text: 'yes' });
    assert.equal(gone.outcome, 'dispatch-question'); assert.match(gone.body, /is no longer on your crew list/); assert.match(gone.body, /Now suggested: Pat Lowe/);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-93'`)).rows[0].assigned_to, '');
    // An answer with no question to tie it to (an old email, a stripped subject) is asked again too.
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'Re: [Dispatch JOB-93]', text: 'yes' })).outcome, 'dispatch-question');
  } finally { await w.close(); }
});

test('a qualified yes is not a yes', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-94', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    const subject = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-94')).subject}`;
    for (const text of ['Okay, wait until I call the customer', 'Send him tomorrow instead', 'yes but not before noon', 'ok let me think']) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject, text });
      assert.equal(answer.outcome, 'dispatch-question', text);
      assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-94'`)).rows[0].assigned_to, '', text);
    }
    for (const text of ['Yes!', 'ok thanks', 'Go ahead.', 'yes please']) assert.match((await w.dispatcher.fromOwnerEmail({ subject, text })).outcome, /^dispatched$/, text);
  } finally { await w.close(); }
});

test('an old confirmation cannot undo a newer assignment', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-95', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    const confirm = linkIn(w.sent.find(message => message.subject.includes('[Dispatch JOB-95')).body, 'confirm'), token = new URL(confirm).searchParams.get('confirm');
    const post = () => w.links(new Request(confirm, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ confirm: token }) }));
    assert.match(await (await post()).text(), /Alex Rivers has JOB-95\./);
    assert.equal((await w.dispatcher.assign('JOB-95', 'Sam Ortiz')).ok, true);           // the owner changes his mind on the board
    const stale = await post();
    assert.match(await stale.text(), /This link is from an earlier question\. Sam Ortiz has JOB-95 now\. Nothing was changed\./);
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-95'`)).rows[0].assigned_to, 'Sam Ortiz');
    assert.match(await (await w.links(new Request(confirm))).text(), /Sam Ortiz has JOB-95 now/, 'opening the old link says so and offers no button');
  } finally { await w.close(); }
});

test('a technician given a job back is told again, and a retry of one assignment is told once', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const delivered = [], keys = new Set();
  // A mail provider that drops a second message with a key it has already seen, as the real one does.
  const mail = async message => { if (message.idempotencyKey) { if (keys.has(message.idempotencyKey)) return true; keys.add(message.idempotencyKey); } delivered.push(message); return true; };
  const dispatcher = createDispatcher({ getDb: () => db, mail, env });
  const jobs = withDispatch(createJobHandler({ getDb: () => db, mail, env, now: () => at('2026-12-04T15:00:00Z') }), dispatcher, { log: () => {} });
  try {
    for (const tech of [{ name: 'Alex Rivers', email: 'alex@crew.test', home_zip: '47448' }, { name: 'Sam Ortiz', email: 'sam@crew.test', home_zip: '46220' }]) await dispatcher.saveTechnician(tech);
    await jobs(create({ job_id: 'JOB-96', customer_name: 'Dana Field', address: 'Bloomington, IN 47404' }));
    const told = to => delivered.filter(message => message.to === to && message.subject.startsWith('New job')).length;
    await dispatcher.assign('JOB-96', 'Alex Rivers'); await dispatcher.assign('JOB-96', 'Sam Ortiz'); await dispatcher.assign('JOB-96', 'Alex Rivers');
    assert.equal(told('alex@crew.test'), 2, 'Alex is told both times the job becomes his');
    assert.equal(told('sam@crew.test'), 1);
    await dispatcher.assign('JOB-96', 'Alex Rivers');
    assert.equal(told('alex@crew.test'), 2, 'the same assignment again tells nobody');
  } finally { await pg.close(); }
});

test('two jobs whose ids differ only by capitals stay two jobs', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-CASE', customer_name: 'Upper Case', address: 'Bloomington, IN 47404' }));
    await w.jobs(create({ job_id: 'job-case', customer_name: 'Lower Case', address: 'Bloomington, IN 47404' }));
    const api = createOwnerDispatchHandler({ dispatcher: w.dispatcher, requireOwner: async () => ({ subject: 'owner' }) });
    const post = body => api(new Request('https://legacyai.space/api/owner/dispatch', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://legacyai.space' }, body: JSON.stringify(body) }));
    const board = await (await api(new Request('https://legacyai.space/api/owner/dispatch'))).json();
    const lower = board.jobs.find(job => job.jobId === 'job-case'), upper = board.jobs.find(job => job.jobId === 'JOB-CASE');
    assert.ok(/^[0-9a-f-]{36}$/.test(lower.id) && lower.id !== upper.id, 'the board carries each job\'s own key');
    const after = await (await post({ action: 'assign', job: lower.id, technician_id: w.crew.Sam.id })).json();
    assert.equal(after.board.jobs.find(job => job.jobId === 'job-case').assigned.name, 'Sam Ortiz');
    assert.equal(after.board.jobs.find(job => job.jobId === 'JOB-CASE').assigned, null);
    assert.equal((await (await post({ action: 'job', job: lower.id, minutes: 60 })).json()).board.jobs.find(job => job.jobId === 'job-case').minutes, 60);
    // By name: the exact id is used; an id that matches two jobs only loosely is refused, not guessed.
    assert.match((await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send Alex to JOB-CASE' })).body, /^Alex Rivers has JOB-CASE\./);
    assert.match((await w.dispatcher.assign('Job-Case', 'Alex Rivers')).error, /More than one job is called/);
  } finally { await w.close(); }
});

test('a plain camera is not a sewer camera, but a sewer camera is a camera', () => {
  const technicians = [
    { id: 'n', name: 'Near', home_zip: '47404', skills: [], equipment: ['camera'], truck: '', active: true },
    { id: 'f', name: 'Far', home_zip: '46220', skills: [], equipment: ['sewer camera'], truck: '', active: true },
  ];
  const specific = rankTechnicians({ job: { zip: '47404', needs: ['sewer camera'], start: null, minutes: 120 }, technicians });
  assert.equal(specific[0].name, 'Far'); assert.equal(specific.find(entry => entry.name === 'Near').eligible, false);
  assert.match(specific.find(entry => entry.name === 'Near').reasons.join(' | '), /does not have sewer camera/);
  const generic = rankTechnicians({ job: { zip: '47404', needs: ['camera'], start: null, minutes: 120 }, technicians });
  assert.deepEqual(generic.map(entry => entry.eligible), [true, true]);
  // Whole words only: a "van" does not make someone a "vanity installer".
  assert.equal(rankTechnicians({ job: { zip: '', needs: ['vanity install'], start: null, minutes: 60 }, technicians: [{ id: 'v', name: 'V', home_zip: '', skills: [], equipment: ['van'], truck: 'Van 1', active: true }] })[0].eligible, false);
});

test('an assignment made through the job route is known to dispatch', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-97', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    assert.equal((await w.jobs(create({ action: 'assign', job_id: 'JOB-97', technician: 'Sam Ortiz' }))).status, 200);
    const board = await w.dispatcher.board();
    assert.equal(board.jobs.find(job => job.jobId === 'JOB-97').assigned.name, 'Sam Ortiz');
    // Sam is now busy in that window for the next job.
    await w.jobs(create({ job_id: 'JOB-98', customer_name: 'Lee Stone', service: 'Tank swap', needs: ['water heaters'], address: 'Indianapolis, IN 46220', scheduled_at: '2026-12-05T19:30:00Z' }));
    assert.match(w.sent.find(message => message.subject.includes('[Dispatch JOB-98')).body, /Sam Ortiz \(Van 1\): .*busy then: JOB-97/);
    // A name that is not on the crew list leaves dispatch with nobody recorded, not the previous person.
    await w.jobs(create({ action: 'assign', job_id: 'JOB-97', technician: 'A Subcontractor' }));
    const later = (await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-97');
    assert.equal(later.assigned, null); assert.equal(later.assignedAs, 'A Subcontractor');
  } finally { await w.close(); }
});

test('two confirmations at once cannot double-book one technician', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-A1', customer_name: 'One', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.jobs(create({ job_id: 'JOB-A2', customer_name: 'Two', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T19:30:00Z' }));
    const results = await Promise.all([w.dispatcher.assign('JOB-A1', 'Alex Rivers'), w.dispatcher.assign('JOB-A2', 'Alex Rivers')]);
    assert.deepEqual(results.map(result => result.ok).sort(), [false, true], 'exactly one of them gets Alex');
    assert.equal(results.find(result => !result.ok).busy, true);
    assert.equal((await w.pg.query(`SELECT count(*)::int AS n FROM legacy_jobs WHERE assigned_to='Alex Rivers' AND job_id IN ('JOB-A1','JOB-A2')`)).rows[0].n, 1);
  } finally { await w.close(); }
});

test('a finished job still says where the technician is coming from', async () => {
  const w = await world();
  try {
    // Sam finishes a morning job in Bloomington; the afternoon job is also in Bloomington.
    await w.jobs(create({ job_id: 'JOB-B1', customer_name: 'Morning', service: 'Sewer camera inspection', address: 'Bloomington, IN 47401', scheduled_at: '2026-12-05T15:00:00Z' }));
    await w.dispatcher.assign('JOB-B1', 'Sam Ortiz');
    await w.pg.query(`UPDATE legacy_jobs SET status='done', done_at=now() WHERE job_id='JOB-B1'`);
    await w.jobs(create({ job_id: 'JOB-B2', customer_name: 'Afternoon', service: 'Sewer camera inspection', address: 'Bloomington, IN 47401', scheduled_at: '2026-12-05T19:00:00Z' }));
    const sam = (await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-B2').ranked.find(entry => entry.name === 'Sam Ortiz');
    assert.match(sam.reasons[0], /^0 miles from JOB-B1 \(47401\), the job before this one, straight line$/);
    assert.equal(sam.free, true, 'a finished job does not make him busy');
  } finally { await w.close(); }
});

// ---- stage 4 (2026-12-03): a technician who loses a job, names with accents, and a thank-you ---------

test('a technician who loses a job is told once, their link stops working, and the owner is told what happened', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-C1', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.dispatcher.assign('JOB-C1', 'Alex Rivers');
    const alexMail = w.sent.find(message => message.to === 'alex@crew.test' && message.subject.startsWith('New job'));
    const alexJob = (alexMail.body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=\S+/) || [])[0];
    assert.equal((await w.jobs(new Request(alexJob))).status, 200, 'his link opens while the job is his');
    // He sets off, then the owner gives the job to Sam.
    const advance = url => w.jobs(new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: new URL(url).searchParams.get('token'), action: 'advance' }) }));
    assert.equal((await advance(alexJob)).status, 200);
    const moved = await w.dispatcher.assign('JOB-C1', 'Sam Ortiz');
    assert.match(w.dispatcher.said(moved), /^Sam Ortiz has JOB-C1 \(it was Alex Rivers's\)\. Sam Ortiz was emailed the job and the page that lists their jobs\. Alex Rivers was emailed that it is no longer theirs\. Note: Alex Rivers had already marked it en route\./);
    const off = w.sent.filter(message => message.to === 'alex@crew.test' && /^No longer yours/.test(message.subject));
    assert.equal(off.length, 1);
    assert.match(off[0].subject, /^No longer yours: Dana Field, Saturday, December 5 at 2:00 PM EST$/);
    assert.match(off[0].body, /Sam Ortiz has it now\. Please do not go\./);
    // His old link now says so, for looking and for pressing; the job does not move.
    const looked = await w.jobs(new Request(alexJob));
    assert.equal(looked.status, 410); assert.match(await looked.text(), /This job is no longer yours\.[\s\S]*Sam Ortiz has it now/);
    assert.equal((await advance(alexJob)).status, 410);
    assert.equal((await w.pg.query(`SELECT status FROM legacy_jobs WHERE job_id='JOB-C1'`)).rows[0].status, 'en_route', 'his press changed nothing');
    // Sam's link works, and so does the owner's own link from the "Job created" email (it names no technician).
    const samJob = (w.sent.find(message => message.to === 'sam@crew.test').body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=\S+/) || [])[0];
    assert.equal((await w.jobs(new Request(samJob))).status, 200);
    const ownerJob = (w.sent.find(message => message.subject === 'Job created: Dana Field').body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=[A-Za-z0-9._-]+/) || [])[0];
    assert.equal((await w.jobs(new Request(ownerJob))).status, 200);
    // Given back: Alex's same link works again, and Sam is told once.
    await w.dispatcher.assign('JOB-C1', 'Alex Rivers');
    assert.equal((await w.jobs(new Request(alexJob))).status, 200);
    assert.equal(w.sent.filter(message => message.to === 'sam@crew.test' && /^No longer yours/.test(message.subject)).length, 1);
    // Someone with no email cannot be told: the owner's notice says to tell them himself.
    await w.jobs(create({ job_id: 'JOB-C2', customer_name: 'Lee Stone', service: 'Tank swap', needs: ['water heaters'], address: 'Bloomington, IN 47401' }));
    await w.dispatcher.assign('JOB-C2', 'Pat Lowe');
    assert.match(w.dispatcher.said(await w.dispatcher.assign('JOB-C2', 'Sam Ortiz')), /Pat Lowe has no email on file, so tell them yourself it is no longer theirs\./);
    // The job route's own assign action moves a job too: the person who lost it is told the same way.
    await w.jobs(create({ action: 'assign', job_id: 'JOB-C2', technician: 'Alex Rivers' }));
    assert.equal(w.sent.filter(message => message.to === 'sam@crew.test' && /^No longer yours: Lee Stone/.test(message.subject)).length, 1);
  } finally { await w.close(); }
});

test('names are matched without regard to accents or capitals, by first name when only one person has it', async () => {
  const w = await world();
  try {
    const jose = (await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' })).technician;
    for (const id of ['JOB-N1', 'JOB-N2', 'JOB-N3', 'JOB-N4', 'JOB-N5']) await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const tagged = id => `Re: ${w.sent.find(message => message.subject.includes(`[Dispatch ${id}`)).subject}`;
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send José to JOB-N1' })).outcome, 'dispatched'); assert.equal(await has('JOB-N1'), 'José Peña');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'assign JOB-N2 to José Peña' })).outcome, 'dispatched'); assert.equal(await has('JOB-N2'), 'José Peña');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: tagged('JOB-N3'), text: 'send José Peña' })).outcome, 'dispatched'); assert.equal(await has('JOB-N3'), 'José Peña');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: tagged('JOB-N4'), text: 'send Jose' })).outcome, 'dispatched'); assert.equal(await has('JOB-N4'), 'José Peña');
    assert.equal((await w.dispatcher.assign('JOB-N5', 'JOSE PENA')).technician.id, jose.id);
    // Two people with that first name: asked for the full name, nobody guessed.
    await w.dispatcher.saveTechnician({ name: 'Jose Marín', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-N6', customer_name: 'Customer N6', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const unsure = await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send jose to JOB-N6' });
    assert.equal(unsure.outcome, 'dispatch-question'); assert.match(unsure.body, /More than one person on your crew is called jose: Jose Marín, José Peña\. Use the full name\. Nothing was changed\./);
    assert.equal(await has('JOB-N6'), '');
    // The job route's own assign action finds the same person.
    await w.jobs(create({ action: 'assign', job_id: 'JOB-N6', technician: 'jose pena' }));
    assert.equal((await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-N6').assigned.name, 'José Peña');
  } finally { await w.close(); }
});

test('a thank-you to Darla\'s "Assigned" email is not an instruction and gets no reply', async () => {
  const w = await world();
  const OWNER = OWNER_ADDRESSES[1];
  const source = from => `Authentication-Results: mx1.hostinger.com;\r\n dkim=pass header.d=${from.split('@')[1]} header.s=s1;\r\n dmarc=pass (p=NONE) header.from=${from.split('@')[1]}\r\nFrom: ${from}\r\nSubject: x\r\n\r\nbody`;
  try {
    await w.jobs(create({ job_id: 'JOB-T1', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const assigned = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-T1')).subject}`, text: 'yes' });
    for (const text of ['Great, thanks!', 'Perfect, thank you Darla', 'Good deal.', 'Thanks!!']) {
      const noted = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${assigned.subject}`, text });
      assert.equal(noted?.outcome, 'dispatch-noted', text); assert.equal(noted.silent, true, text);
    }
    // A real instruction in the same thread still works, and an unclear line about a job with nobody on it is still asked about.
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${assigned.subject}`, text: 'send Sam' })).outcome, 'dispatched');
    await w.jobs(create({ job_id: 'JOB-T2', customer_name: 'Lee Stone', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-T2')).subject}`, text: 'Great, thanks!' })).outcome, 'dispatch-question');
    // Through the real intake: the thank-you is closed with no email to anyone.
    const messages = [{ uid: 1, from: { address: OWNER }, subject: `Re: ${assigned.subject}`, messageId: '<t1@t>', date: new Date().toISOString(), source: source(OWNER), text: 'Great, thanks!' }];
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname.replace('/api/v1/mailboxes/ACdarla', '');
      if (path === '/folders/INBOX/messages') return Response.json({ data: messages.map(({ source: _s, text: _t, ...summary }) => summary) });
      const match = /^\/folders\/INBOX\/messages\/(\d+)(\/source|\/text)?$/.exec(path); const found = messages.find(m => m.uid === Number(match?.[1]));
      if (match?.[2] === '/source') return new Response(found.source); if (match?.[2] === '/text') return Response.json({ data: { text: found.text, html: '' } });
      return Response.json({ data: found });
    };
    const mail = async message => { w.sent.push(message); return true; };
    const intake = createOwnerEmailIntake({ getDb: () => w.db, documents: createOwnerDocumentHandler({ getDb: () => w.db, env, mail }), mail, env, fetchImpl, dispatcher: w.dispatcher, extract: async () => assert.fail('a thank-you must not reach the AI reading'), log: () => {} });
    const before = w.sent.length;
    assert.deepEqual((await (await intake(new Request('https://legacyai.space/api/frontdesk/intake', { method: 'POST', headers: { Authorization: 'Bearer hook-secret', 'Content-Type': 'application/json' }, body: '{}' }))).json()).outcomes, ['dispatch-noted']);
    assert.equal(w.sent.length, before, 'no reply was sent');
  } finally { await w.close(); }
});

// ---- stage 4, round 3: a reply that corrects the choice, who marked it under way, combining accents ----

test('a reply to an Assigned notice that corrects the choice moves the job; only a plain thank-you is silent', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-K1', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    await w.dispatcher.assign('JOB-K1', 'Alex Rivers');
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-K1'`)).rows[0].assigned_to;
    const count = (to, start) => w.sent.filter(message => message.to === to && message.subject.startsWith(start)).length;
    const say = async text => w.dispatcher.fromOwnerEmail({ subject: `Re: Assigned: JOB-K1 [Dispatch JOB-K1 r${(await w.pg.query(`SELECT d.revision FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE j.job_id='JOB-K1'`)).rows[0].revision}]`, text });
    for (const [text, who] of [['Actually Sam Ortiz', 'Sam Ortiz'], ['No, José', 'José Peña'], ['No, Alex', 'Alex Rivers'], ['Sam Ortiz should take it', 'Sam Ortiz'], ['I meant Alex', 'Alex Rivers'], ['Oops, wrong one. José please', 'José Peña']]) {
      const answer = await say(text);
      assert.equal(answer?.outcome, 'dispatched', text); assert.equal(await has(), who, text);
      assert.match(answer.body, new RegExp(`^${who} has JOB-K1 \\(it was .+'s\\)\\. .* was emailed that it is no longer theirs\\.`), text);
    }
    // One email to each person at each change of hands.
    assert.equal(count('sam@crew.test', 'New job'), 2); assert.equal(count('sam@crew.test', 'No longer yours'), 2);
    assert.equal(count('jose@crew.test', 'New job'), 2); assert.equal(count('jose@crew.test', 'No longer yours'), 1);
    assert.equal(count('alex@crew.test', 'New job'), 3); assert.equal(count('alex@crew.test', 'No longer yours'), 3);
    // Unclear: asked back, nothing changed.
    const unclear = await say('Hmm, actually let me think about Tuesday');
    assert.equal(unclear.outcome, 'dispatch-question'); assert.match(unclear.body, /^I didn't change anything\. To move it, reply with just the name; to cancel, reply undo\. José Peña still has JOB-K1\./); assert.equal(await has(), 'José Peña');
    // A thank-you and nothing else: silent.
    for (const text of ['Great, thanks!', 'Ok, thanks', 'Thanks Darla!', 'Perfect.']) assert.equal((await say(text))?.silent, true, text);
    assert.equal(await has(), 'José Peña');
    // Undo with no name: nobody has the job, the technician is told, and Darla asks who.
    const undone = await say('Wrong, undo that');
    assert.equal(undone.outcome, 'dispatch-question'); assert.equal(await has(), '');
    assert.match(undone.body, /^Nobody has JOB-K1 now \(it was José Peña's\)\. José Peña was emailed that it is no longer theirs\.[\s\S]*Who should go\? Reply with a name, for example: send /);
    assert.equal(count('jose@crew.test', 'No longer yours'), 2);
    assert.match(w.sent.filter(message => message.to === 'jose@crew.test').at(-1).body, /It has been taken off your list\. Please do not go\./);
    assert.equal((await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-K1').assigned, null);
    // The answer to "who?" is a name.
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${undone.subject}`, text: 'Alex' })).outcome, 'dispatched'); assert.equal(await has(), 'Alex Rivers');
    // A lone no is an undo too; "not Alex, Sam" means Sam.
    assert.equal((await say('Not Alex, Sam')).outcome, 'dispatched'); assert.equal(await has(), 'Sam Ortiz');
    assert.equal((await say('No.')).outcome, 'dispatch-question'); assert.equal(await has(), '');
  } finally { await w.close(); }
});

test('the owner is told who really marked a job under way', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-U1', customer_name: 'Dana Field', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    await w.dispatcher.assign('JOB-U1', 'Alex Rivers');
    const link = (w.sent.find(message => message.to === 'alex@crew.test' && message.subject.startsWith('New job')).body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=\S+/) || [])[0];
    assert.equal((await w.jobs(new Request(link, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: new URL(link).searchParams.get('token'), action: 'advance' }) }))).status, 200);
    assert.match(w.dispatcher.said(await w.dispatcher.assign('JOB-U1', 'Sam Ortiz')), /Note: Alex Rivers had already marked it en route\./);
    const again = w.dispatcher.said(await w.dispatcher.assign('JOB-U1', 'José Peña'));
    assert.match(again, /Sam Ortiz was emailed that it is no longer theirs\. Note: the job is still marked en route, from when Alex Rivers had it\./);
    assert.doesNotMatch(again, /Sam Ortiz had already marked/);
  } finally { await w.close(); }
});

test('an accent typed as a separate mark is the same name', async () => {
  const w = await world();
  try {
    const decomposed = 'José Peña';
    assert.notEqual(decomposed, 'José Peña'); assert.equal(decomposed.normalize('NFC'), 'José Peña');
    assert.equal((await w.dispatcher.saveTechnician({ name: decomposed, email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' })).technician.name, 'José Peña', 'stored in one form');
    for (const id of ['JOB-M1', 'JOB-M2', 'JOB-M3']) await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send José to JOB-M1' })).outcome, 'dispatched'); assert.equal(await has('JOB-M1'), 'José Peña');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'x', text: `assign JOB-M2 to ${decomposed}` })).outcome, 'dispatched'); assert.equal(await has('JOB-M2'), 'José Peña');
    await w.dispatcher.assign('JOB-M3', 'Alex Rivers');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: 'Re: Assigned: JOB-M3 [Dispatch JOB-M3]', text: `No, ${decomposed}` })).outcome, 'dispatched'); assert.equal(await has('JOB-M3'), 'José Peña');
  } finally { await w.close(); }
});

// ---- stage 4, round 4: act only on a whole reply that is one of a few exact forms ---------------------

const SAID_NOTHING_CHANGED = "I didn't change anything. To move it, reply with just the name; to cancel, reply undo.";

test('a sentence that only mentions a crew member changes nothing', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-Q1', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const asked = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-Q1')).subject}`;
    const state = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-Q1'`)).rows[0].assigned_to;
    const crewMail = () => w.sent.filter(message => /@crew\.test$/.test(message.to)).length;
    const sentences = ["Don't send Sam Lee, he is on vacation that week.", 'Hold off on Alex until I call the customer.', 'Is Sam Ortiz free that morning?', "Don't send Alex to this one, he is on vacation.", 'Anyone but José.', 'Sam Lee is out sick that day.', 'What time is that one again'];
    // As replies to Darla's question: nobody is sent.
    for (const text of sentences) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: asked, text });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await state(), '', text); assert.equal(crewMail(), 0, text);
      assert.match(answer.body, /^I didn't change anything\. Nobody has JOB-Q1 yet\. To send someone, reply with just the name/, text);
      assert.match(answer.subject, /^Not assigned yet: JOB-Q1 \[Dispatch JOB-Q1/, text);
    }
    // As replies to the Assigned notice: the job stays where it is and nobody is stood down.
    await w.dispatcher.assign('JOB-Q1', 'Sam Lee');
    const before = crewMail();
    for (const text of sentences) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: 'Re: Assigned: JOB-Q1 [Dispatch JOB-Q1]', text });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await state(), 'Sam Lee', text); assert.equal(crewMail(), before, text);
      assert.ok(answer.body.startsWith(`${SAID_NOTHING_CHANGED} Sam Lee still has JOB-Q1.`), `${text}: ${answer.body}`);
      assert.equal(answer.subject, 'No change: JOB-Q1 [Dispatch JOB-Q1 k1]', text);
      assert.doesNotMatch(answer.body, /already has/, text);
    }
    // A question is answered with how the crew looks; a note is kept for the owner, on the board only.
    const question = await w.dispatcher.fromOwnerEmail({ subject: 'Re: Assigned: JOB-Q1 [Dispatch JOB-Q1]', text: 'Is Sam Ortiz free that morning?' });
    assert.match(question.body, /How your crew looks for JOB-Q1:[\s\S]*Sam Ortiz \(Van 1\):/);
    const job = (await w.dispatcher.board()).jobs.find(item => item.jobId === 'JOB-Q1');
    assert.ok(job.ownerNotes.some(note => note.endsWith('Hold off on Alex until I call the customer')), JSON.stringify(job.ownerNotes));
    assert.equal((await w.pg.query(`SELECT notes FROM legacy_jobs WHERE job_id='JOB-Q1'`)).rows[0].notes, '', 'the job record the technician sees is untouched');
    // An instruction that is not exactly one of the forms is not half-followed either.
    assert.equal(await w.dispatcher.fromOwnerEmail({ subject: 'dispatch', text: 'send Alex to JOB-Q1 only if Sam Lee calls in sick' }), null);
    assert.equal(await state(), 'Sam Lee');
  } finally { await w.close(); }
});

test('the whole of the owner\'s own reply is read: greeting, thanks, sign-off and quoted mail aside', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-Q2', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    await w.dispatcher.assign('JOB-Q2', 'Pat Lowe');
    const say = text => w.dispatcher.fromOwnerEmail({ subject: 'Re: Assigned: JOB-Q2 [Dispatch JOB-Q2]', text, sender: DOUGLAS });
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-Q2'`)).rows[0].assigned_to;
    // A thank-you on the first line does not hide the correction on the second.
    assert.equal((await say('Thanks!\nActually send Alex instead.')).outcome, 'dispatched'); assert.equal(await has(), 'Alex Rivers');
    assert.equal((await say('Thanks Darla.\nActually send Sam Ortiz instead.')).outcome, 'dispatched'); assert.equal(await has(), 'Sam Ortiz');
    // Sign-off, phone footer and the quoted notice are not part of the reply.
    assert.equal((await say('Hi Darla,\n\nJosé\n\nThanks,\nDouglas\n\nOn Thu, Dec 3, 2026 at 9:14 PM Darla <darla@legacyai.space>\nwrote:\n> Sam Ortiz has JOB-Q2. Send Alex Rivers?')).outcome, 'dispatched'); assert.equal(await has(), 'José Peña');
    assert.equal((await say('Great, thanks!\n\nSent from my iPhone\n\n> send Alex')).silent, true); assert.equal(await has(), 'José Peña');
    // "Thanks," then a crew member's name could be a signature or a choice: nothing changes, and Darla says so.
    const signed = await say('Thanks,\nAlex');
    assert.equal(signed.outcome, 'dispatch-question'); assert.notEqual(signed.silent, true); assert.equal(await has(), 'José Peña');
    // A thank-you with more words after it is not silent and not an instruction.
    const more = await say('Thanks!\nHe should bring the long cable.');
    assert.equal(more.outcome, 'dispatch-question'); assert.ok(more.body.startsWith(SAID_NOTHING_CHANGED)); assert.match(more.body, /I kept your note with JOB-Q2 on the dispatch board: "He should bring the long cable"/);
  } finally { await w.close(); }
});

test('a note with "wrong" or "stop" in it stands nobody down; only an exact undo does', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-Q3', customer_name: 'Rosa Alvarez', service: 'Drain clearing', address: 'Bloomington, IN 47404' }));
    await w.dispatcher.assign('JOB-Q3', 'José Peña');
    const say = async text => w.dispatcher.fromOwnerEmail({ subject: `Re: Assigned: JOB-Q3 [Dispatch JOB-Q3 r${(await w.pg.query(`SELECT d.revision FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE j.job_id='JOB-Q3'`)).rows[0].revision}]`, text });
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-Q3'`)).rows[0].assigned_to;
    const stoodDown = () => w.sent.filter(message => message.subject.startsWith('No longer yours')).length;
    for (const text of ['Wrong address on this one, it is 4412 N Keystone.', 'Tell him to stop by the shop for the camera first.', 'Cancel the 2pm if it rains', 'No rush on this one', 'Wrong.', 'Not sure about him']) {
      const answer = await say(text);
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(), 'José Peña', text); assert.equal(stoodDown(), 0, text);
      assert.ok(answer.body.startsWith(`${SAID_NOTHING_CHANGED} José Peña still has JOB-Q3.`), text);
    }
    assert.deepEqual((await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-Q3').needs, [], 'a note that says "camera" does not become a need');
    // The exact undo forms, each on its own.
    let expected = 0;
    for (const text of ['undo', 'Undo that.', 'Cancel that', 'cancel', 'take him off', 'No', 'Wrong, undo that', 'Nobody.']) {
      const answer = await say(text);
      assert.match(answer.body, /^Nobody has JOB-Q3 now \(it was José Peña's\)\./, text); assert.equal(await has(), '', text); assert.equal(stoodDown(), ++expected, text);
      await w.dispatcher.assign('JOB-Q3', 'José Peña');
    }
  } finally { await w.close(); }
});

test('the hint for sending a busy technician uses their name, and that reply works', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'José Peña', email: 'jose@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-Q4', customer_name: 'First Job', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.dispatcher.assign('JOB-Q4', 'José Peña');
    await w.jobs(create({ job_id: 'JOB-Q5', customer_name: 'Second Job', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404', scheduled_at: '2026-12-05T19:30:00Z' }));
    const asked = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-Q5')).subject}`;
    const busy = await w.dispatcher.fromOwnerEmail({ subject: asked, text: 'No, José' });
    assert.equal(busy.outcome, 'dispatch-question'); assert.match(busy.body, /José Peña is busy then: JOB-Q4[\s\S]*reply: send José anyway\./);
    assert.doesNotMatch(busy.body, /[0-9a-f]{8}-[0-9a-f]{4}-/);
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${busy.subject}`, text: 'send José anyway' })).outcome, 'dispatched');
  } finally { await w.close(); }
});

// ---- stage 4, round 5: a polite no, a late no, a name after a thank-you, and the safe yes forms ---------

test('a polite no is a thank-you, and a no acts only on the notice it answers', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-P1', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const firstQuestion = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-P1')).subject}`;
    const say = (subject, text) => w.dispatcher.fromOwnerEmail({ subject: `Re: ${subject}`, text });
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-P1'`)).rows[0].assigned_to;
    const stoodDown = () => w.sent.filter(message => message.subject.startsWith('No longer yours')).length;
    const assigned = await w.dispatcher.fromOwnerEmail({ subject: 'dispatch', text: 'send Alex to JOB-P1' });
    assert.match(assigned.subject, /^Assigned: JOB-P1 \[Dispatch JOB-P1 r1\]$/, 'the notice says which assignment it is about');
    const noChange = await say(assigned.subject, 'What time is that one again?');
    assert.match(noChange.subject, /^No change: JOB-P1 \[Dispatch JOB-P1 k1\]$/);
    // "No thanks" is a thank-you, whichever notice it answers.
    for (const subject of [noChange.subject, assigned.subject]) for (const text of ['No thanks', 'No, thanks.', 'No thank you', 'Nope, thank you Darla!']) {
      assert.equal((await say(subject, text))?.silent, true, text); assert.equal(await has(), 'Alex Rivers', text); assert.equal(stoodDown(), 0, text);
    }
    // A late no to the first question, after the job went to Alex, changes nothing and says so.
    const late = await w.dispatcher.fromOwnerEmail({ subject: firstQuestion, text: 'No' });
    assert.equal(late.outcome, 'dispatch-question'); assert.equal(await has(), 'Alex Rivers'); assert.equal(stoodDown(), 0);
    assert.match(late.body, /^That reply answers an earlier message of mine, from before Alex Rivers had JOB-P1\. I didn't change anything\. To move it, reply with just the name; to cancel, reply undo\./);
    // A bare no is an undo only to the Assigned notice; "No, leave it" is nothing; "undo" works on either current notice.
    for (const [subject, text] of [[noChange.subject, 'No'], [assigned.subject, 'No, leave it'], [noChange.subject, 'No.']]) { await say(subject, text); assert.equal(await has(), 'Alex Rivers', text); }
    assert.equal(stoodDown(), 0);
    assert.match((await say(noChange.subject, 'undo')).body, /^Nobody has JOB-P1 now \(it was Alex Rivers's\)\./); assert.equal(stoodDown(), 1);
    // The job goes to Sam Lee. Replies to the old notices about Alex no longer undo anything.
    const moved = await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send Sam Lee to JOB-P1' });
    assert.match(moved.subject, /\[Dispatch JOB-P1 r3\]$/);
    for (const [subject, text] of [[assigned.subject, 'No'], [assigned.subject, 'undo'], [noChange.subject, 'cancel that']]) {
      const stale = await say(subject, text);
      assert.equal(await has(), 'Sam Lee', text); assert.match(stale.body, /^That reply answers an earlier message of mine, from before Sam Lee had JOB-P1\. I didn't change anything\./, text);
    }
    assert.equal(stoodDown(), 1);
    // The current Assigned notice: a bare no stands Sam Lee down.
    await say(moved.subject, 'No'); assert.equal(await has(), ''); assert.equal(stoodDown(), 2);
    // A notice with nothing to say which assignment it was about is not acted on either.
    await w.dispatcher.assign('JOB-P1', 'Alex Rivers');
    await say('Assigned: JOB-P1 [Dispatch JOB-P1]', 'undo'); assert.equal(await has(), 'Alex Rivers');
  } finally { await w.close(); }
});

test('a name after a thank-you is who is being thanked, not who to send', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-P2', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const notice = (await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send Alex to JOB-P2' })).subject;
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-P2'`)).rows[0].assigned_to;
    const before = w.sent.filter(message => /@crew\.test$/.test(message.to)).length;
    for (const text of ['Thanks, Sam Lee', 'Thanks Sam Lee', 'Thanks!\nSam Lee', 'Thank you, Sam Lee.', 'Great, thanks Sam Lee!']) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${notice}`, text });
      assert.equal(answer?.outcome, 'dispatch-question', text); assert.equal(await has(), 'Alex Rivers', text);
      assert.match(answer.body, /^I read "Sam Lee" as who you were thanking, not as who to send\. I didn't change anything\. To move it, reply with just the name; to cancel, reply undo\./, text);
    }
    assert.equal(w.sent.filter(message => /@crew\.test$/.test(message.to)).length, before, 'no technician was emailed');
    assert.deepEqual((await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-P2').ownerNotes, [], 'and it is not filed as a note');
    // The name first, then the thank-you, is an instruction.
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${notice}`, text: 'Sam Lee, thanks' })).outcome, 'dispatched'); assert.equal(await has(), 'Sam Lee');
  } finally { await w.close(); }
});

test('the plain ways of saying yes are a yes; a yes with anything else is not', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '46220', equipment: 'sewer camera' });
    let number = 0;
    const ask = async () => { const id = `JOB-Y${++number}`; await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' })); const subject = w.sent.find(message => message.subject.includes(`[Dispatch ${id}`)).subject; const job = (await w.dispatcher.board()).jobs.find(item => item.jobId === id); return { id, subject: `Re: ${subject}`, suggested: job.suggested.name, ranked: job.ranked }; };
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    for (const make of [() => 'Yes, go ahead', () => 'Ok, do it.', name => `Yes ${name}`, name => `Yes, send ${name}`, name => `yes, ${name} please`, () => 'Yes\n\nDouglas Talley\nLegacy AI', () => 'Yes.\n\nDouglas Talley\nOwner, Legacy AI\ndouglas@example.test\nwww.legacyai.space']) {
      const q = await ask(), text = make(q.suggested);
      assert.equal((await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, sender: DOUGLAS })).outcome, 'dispatched', text); assert.equal(await has(q.id), q.suggested, text);
    }
    // A line copied from Darla's own list, truck and all.
    const copied = await ask(), other = copied.ranked.find(entry => entry.name !== copied.suggested && entry.truck);
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: copied.subject, text: `${other.name} (${other.truck})` })).outcome, 'dispatched'); assert.equal(await has(copied.id), other.name);
    // Not a yes: a yes that names someone else, a yes with a condition under it, a yes above a crew member's name.
    const q = await ask(), someoneElse = q.ranked.find(entry => entry.name !== q.suggested).name;
    for (const text of [`Yes, send ${someoneElse}`, 'Yes\nbut not before noon', `Yes\n\n${someoneElse}\nLegacy AI`, 'Yes, if he is free']) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(q.id), '', text);
    }
    // Non-instructions are not filed as notes: a yes that could not be used, or "ok great" to a notice.
    await w.dispatcher.assign(q.id, 'Alex Rivers');
    assert.match((await w.dispatcher.fromOwnerEmail({ subject: `Re: Assigned: ${q.id} [Dispatch ${q.id} r1]`, text: 'ok great' })).body, /^I didn't change anything\. To move it, reply with just the name; to cancel, reply undo\./);
    const kept = (await w.dispatcher.board()).jobs.find(job => job.jobId === q.id).ownerNotes;
    assert.ok(!kept.some(note => /Legacy AI|ok great/.test(note)), JSON.stringify(kept)); assert.ok(kept.some(note => note.endsWith('Yes but not before noon')), 'a condition is still worth keeping');
    // A late yes on a job someone has: the subject says so, and the example is a name that means one person.
    const late = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text: 'yes' });
    if (q.suggested !== 'Alex Rivers') { assert.match(late.subject, new RegExp(`^No change: ${q.id} `)); assert.doesNotMatch(late.body, /send Sam\./); }
  } finally { await w.close(); }
});

// ---- stage 4, round 6: only the owner's own name or business is a signature; courtesy never hides a line ----

const DOUGLAS = { name: 'Douglas Talley', address: 'douglas@example.test' };

test('a line under a yes is a signature only when it is the owner\'s own name or business', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '46220', equipment: 'sewer camera' });
    let number = 0;
    const ask = async () => { const id = `JOB-Z${++number}`; await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' })); return { id, subject: `Re: ${w.sent.find(message => message.subject.includes(`[Dispatch ${id}`)).subject}` }; };
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    // Any other line under a yes means the reply is not just a yes.
    const q = await ask();
    for (const [first, second] of [['Ok', 'Wait'], ['Yes', 'Tomorrow'], ['Okay', 'Hold'], ['Ok', 'Later'], ['Yes', 'Maybe'], ['Ok', 'Cancel'], ['Yes', 'After Lunch'], ['Ok', 'Not Sam Lee'], ['Yes', 'Pat Smith']]) for (const gap of ['\n', '\n\n']) {
      const text = `${first}${gap}${second}`, answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, sender: DOUGLAS });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(q.id), '', text);
      assert.ok(answer.body.startsWith(`I didn't change anything. Under "${first}" you wrote:\n\n"${second}"\n\nThat is not a signature`), text);
    }
    // Round 7: lines under a yes with no instruction in them are a signature, known or not (a phone number,
    // or his name when the mail carries no display name). See the round 7 test below.
    // The owner's own name, the business name, his address and the company's site: a signature, so the yes stands.
    for (const text of ['Yes\n\nDouglas Talley', 'Yes\n\nDouglas', 'Yes\n\nDouglas Talley\nLegacy AI', 'Yes.\n\nDouglas Talley\nOwner, Legacy AI\ndouglas@example.test\nwww.legacyai.space', 'Yes\nThanks,\nDouglas', 'Yes\nRegards, Douglas Talley', 'Yes\n- Douglas', 'Yes\n-- \nAnything At All\nWait', 'Ok.\n\nThanks,\nDouglas Talley\nLegacy AI']) {
      const next = await ask();
      assert.equal((await w.dispatcher.fromOwnerEmail({ subject: next.subject, text, sender: DOUGLAS })).outcome, 'dispatched', text); assert.notEqual(await has(next.id), '', text);
    }
    // The business name is in the company record, so it is known with or without the sender's name.
    const plain = await ask();
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: plain.subject, text: 'Yes\n\nLegacy AI' })).outcome, 'dispatched');
  } finally { await w.close(); }
});

test('a courtesy line never swallows the line after it', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '47404', equipment: 'sewer camera' });
    await w.jobs(create({ job_id: 'JOB-Z20', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-Z20'`)).rows[0].assigned_to;
    let notice = (await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send Alex to JOB-Z20' })).subject;
    const say = text => w.dispatcher.fromOwnerEmail({ subject: `Re: ${notice}`, text, sender: DOUGLAS });
    // "Thanks," then an instruction: the instruction is followed.
    const moved = await say('Thanks,\nSend Sam Lee'); assert.equal(moved.outcome, 'dispatched'); assert.equal(await has(), 'Sam Lee'); notice = moved.subject;
    // "Thanks," then something that is not an instruction: not silent, nothing changed.
    for (const text of ['Thanks,\nWait', 'Thanks,\nTomorrow Morning', 'Regards,\nHold Off', 'Thanks,\nPat Smith']) { const answer = await say(text); assert.equal(answer?.outcome, 'dispatch-question', text); assert.notEqual(answer.silent, true, text); assert.equal(await has(), 'Sam Lee', text); }
    // "Thanks," then his own name: a thank-you, and silent.
    for (const text of ['Thanks,\nDouglas', 'Thanks,\nDouglas Talley\nLegacy AI', 'Thanks, Douglas']) { assert.equal((await say(text))?.silent, true, text); assert.equal(await has(), 'Sam Lee', text); }
    // "Thanks," then undo: undone.
    assert.match((await say('Thanks,\nUndo')).body, /^Nobody has JOB-Z20 now \(it was Sam Lee's\)\./); assert.equal(await has(), '');
  } finally { await w.close(); }
});

test('"ok, got it", "ok cool" and "ok great" are not a yes', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-Z30', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const question = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-Z30')).subject}`;
    const has = async () => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-Z30'`)).rows[0].assigned_to;
    for (const text of ['Ok, got it', 'Ok cool', 'Ok great', 'Okay, sounds good to me', 'Yes perfect']) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: question, text });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(), '', text);
      assert.match(answer.body, /^I didn't change anything\. Nobody has JOB-Z30 yet\./, text);
    }
    const notice = (await w.dispatcher.fromOwnerEmail({ subject: 'x', text: 'send Alex to JOB-Z30' })).subject;
    for (const text of ['Ok, got it', 'Ok cool', 'Ok great']) {
      const answer = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${notice}`, text });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.ok(answer.body.startsWith("I didn't change anything. To move it, reply with just the name; to cancel, reply undo. Alex Rivers still has JOB-Z30."), text);
    }
    assert.ok(!(await w.dispatcher.board()).jobs.find(job => job.jobId === 'JOB-Z30').ownerNotes.some(note => /got it|cool|great|perfect/i.test(note)), 'an acknowledgement is not filed as a note');
    // A plain yes and a yes with a thank-you are unchanged.
    await w.jobs(create({ job_id: 'JOB-Z31', customer_name: 'Lee Stone', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-Z31')).subject}`, text: 'Ok, thanks!' })).outcome, 'dispatched');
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

// ---- stage 4, round 7 (rule inverted in round 8): a yes over a recognised signature block confirms ----

test('under a first-line answer, lines recognised as contact or stationery are a signature; any other line is quoted back', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '46220', equipment: 'sewer camera' });
    let number = 0;
    const ask = async () => { const id = `JOB-R7${String.fromCharCode(97 + number++)}`; await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' })); return { id, subject: `Re: ${w.sent.find(message => message.subject.includes(`[Dispatch ${id} `)).subject}` }; };
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    const TEST = { name: 'Douglas (test)', address: 'douglas@example.test' };
    // Ordinary Apple Mail / Outlook signature blocks: the owner's display name, the business, a title,
    // phone numbers (any, with or without a label), addresses, city/state/ZIP lines, sites and emails.
    for (const [text, sender] of [
      ['Yes\n\nDouglas (test)\nOwner, Legacy AI\n812-412-3454', TEST],
      ['Yes\n\nDouglas (test)\nLegacy AI\nBrown County, Indiana', TEST],
      ['Yes\n\nDouglas (test)\nOwner\nLegacy AI', TEST],
      ['Yes\n\nLegacy AI', undefined],
      ['Yes\n\nDouglas (test)\nLegacy AI\n(317) 555-0100\n123 Main St, Nashville, IN 47448\nwww.talleyplumbing.test\noffice@talleyplumbing.test', TEST],
      ['Yes\n\nDouglas (test)\nPO Box 12\nNashville, IN 47448\nCell: 812.412.3454 | Office: (317) 555-0100', TEST],
      ['Ok.\nDouglas | Owner\nCell 812.412.3454', TEST],
      ['Yes\n\nRegards,\nDouglas (test)\nOwner, Legacy AI', TEST],
    ]) {
      const q = await ask(), answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, ...(sender ? { sender } : {}) });
      assert.equal(answer.outcome, 'dispatched', text); assert.notEqual(await has(q.id), '', text);
    }
    // Any line that is not recognised stops it, whatever words it uses, and Darla quotes that line back.
    // Round 8 flips: a slogan or "Licensed and insured", and a bare name the mail does not carry as the
    // sender's display name, are no longer taken for a signature (safe side: the owner replies just yes).
    for (const [text, line, sender] of [
      ['Yes\n\nDouglas (test)\nWait for my call', 'Wait for my call', TEST],
      ['Yes\nDouglas\nMonday 8am', 'Monday 8am', TEST],
      ['Yes\nDouglas\nAfter lunch', 'After lunch', TEST],
      ['Yes\nCan Sam go?', 'Can Sam go?', TEST],
      ['Yes\nDouglas\nSend Alex instead', 'Send Alex instead', TEST],
      ['Yes\nDouglas\nSam Ortiz', 'Sam Ortiz', TEST],
      ["Yes\nDon't forget the permit", "Don't forget the permit", TEST],
      ['Yes\nDouglas\nMove it to the shop job', 'Move it to the shop job', TEST],
      ['Ok\nMaybe', 'Maybe', TEST],
      ['Yes\n\nDouglas (test)\nLegacy AI\nLicensed and insured', 'Licensed and insured', TEST],
      ['Yes\n\nDouglas (test)\n"Fast, fair and friendly"', '"Fast, fair and friendly"', TEST],
      ['Yes\n\nDouglas', 'Douglas', undefined],
      ['Yes\nWait, OK', 'Wait, OK', TEST],
    ]) {
      const q = await ask(), answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, ...(sender ? { sender } : {}) });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(q.id), '', text);
      assert.ok(answer.body.startsWith(`I didn't change anything. Under "${text.split('\n')[0]}" you wrote:\n\n"${line}"\n\nThat is not a signature`), text);
      assert.match(answer.body, /To send \S+ \S+, reply with just yes\./, text);
      assert.match(answer.subject, new RegExp(`^Not assigned yet: ${q.id} \\[Dispatch ${q.id} #[0-9a-f]{8}\\]$`), text);
    }
    // No loop: after a stop, a reply of just "yes" (with the same signature) confirms.
    const looped = await ask();
    const stop = await w.dispatcher.fromOwnerEmail({ subject: looped.subject, text: 'Yes\nTomorrow\n\nDouglas (test)', sender: TEST });
    assert.equal(stop.outcome, 'dispatch-question');
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${stop.subject}`, text: 'Yes\n\nDouglas (test)\nOwner, Legacy AI\n812-412-3454\nBrown County, Indiana', sender: TEST })).outcome, 'dispatched'); assert.notEqual(await has(looped.id), '');
    // A name or an undo on the first line, signed the same way, is followed too (Darla's own how-to asks for them).
    const named = await ask(), moved = await w.dispatcher.fromOwnerEmail({ subject: named.subject, text: 'Sam Lee\n\nDouglas (test)\nBrown County, Indiana', sender: TEST });
    assert.equal(moved.outcome, 'dispatched'); assert.equal(await has(named.id), 'Sam Lee');
    const held = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${moved.subject}`, text: 'Undo\n\nDouglas (test)\nLicensed and insured', sender: TEST });
    assert.equal(held.outcome, 'dispatch-question'); assert.equal(await has(named.id), 'Sam Lee'); assert.match(held.body, /"Licensed and insured"[\s\S]*To take it back, reply with just undo\./);
    assert.match((await w.dispatcher.fromOwnerEmail({ subject: `Re: ${moved.subject}`, text: 'Undo\n\nDouglas (test)\nOwner, Legacy AI', sender: TEST })).body, /^Nobody has JOB-R7\w now \(it was Sam Lee's\)\./); assert.equal(await has(named.id), '');
  } finally { await w.close(); }
});

// ---- stage 4, round 8: a condition under a yes, in any words, sends nobody and is quoted back ----

test('a condition on the line under a yes sends nobody, is quoted back and kept; a plain yes then confirms', async () => {
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '46220', equipment: 'sewer camera' });
    let number = 0;
    const ask = async () => { const id = `JOB-R8${String.fromCharCode(97 + number++)}`; await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' })); return { id, subject: `Re: ${w.sent.find(message => message.subject.includes(`[Dispatch ${id} `)).subject}` }; };
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    const notes = async id => (await w.pg.query(`SELECT d.owner_notes FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE j.job_id=$1`, [id])).rows[0]?.owner_notes || '';
    const TEST = { name: 'Douglas (test)', address: 'douglas@example.test' };
    for (const condition of ['Only if he has the jetter', 'Call the customer first', 'If he is free', 'Let me check with the customer', 'Unless it rains', 'Make sure he brings the permit']) for (const signed of ['', '\n\nDouglas (test)\nOwner, Legacy AI\n812-412-3454']) {
      const q = await ask(), mailed = w.sent.length, text = `Yes\n${condition}${signed}`;
      const answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, sender: TEST });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(q.id), '', text);
      assert.equal(w.sent.length, mailed, `no technician mail: ${text}`);
      assert.ok(answer.body.includes(`\n\n"${condition}"\n\n`), text);
      assert.match(answer.body, /To send (Alex Rivers|Sam Lee|Sam Ortiz|José Peña), reply with just yes\./, text);
      assert.match(await notes(q.id), new RegExp(`: Yes ${condition}$`), `condition kept on the board, signature left out: ${text}`);
      // A reply of just "yes" to Darla's answer confirms the person she named.
      const asked = /To send (.+?), reply with just yes\./.exec(answer.body)[1];
      const yes = await w.dispatcher.fromOwnerEmail({ subject: `Re: ${answer.subject}`, text: 'yes', sender: TEST });
      assert.equal(yes.outcome, 'dispatched', text); assert.equal(await has(q.id), asked, text);
    }
  } finally { await w.close(); }
});

test('the business\'s stationery contact is the owner\'s own signature, and only exact lines are', async () => {
  const { ownReply } = await import('../lib/dispatch.js');
  const own = { names: new Set(['douglas test', 'douglas', 'legacy ai', 'brown county indiana', 'brown county', 'indiana']), emails: new Set(['douglas@legacyai.space']), phones: new Set(['8124123454']), hosts: new Set(['legacyai.space']) };
  const read = ownReply('Yes\n\nDouglas (test)\nOwner, Legacy AI\n812-412-3454\nBrown County, Indiana\nlegacyai.space\ndouglas@legacyai.space\nhttps://legacyai.space', own);
  assert.equal(read.body, 'Yes'); assert.deepEqual(read.lines, ['Yes']);
  // Through the dispatcher, the stationery comes from the record (Legacy AI's built-in stationery here).
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-R7S', customer_name: 'Rosa Alvarez', service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' }));
    const subject = `Re: ${w.sent.find(message => message.subject.includes('[Dispatch JOB-R7S')).subject}`;
    // "Yes" over the stationery lines and a crew member's name: the name is still an instruction.
    const answer = await w.dispatcher.fromOwnerEmail({ subject, text: 'Yes\nCheck with Sam first\n812-412-3454\nBrown County, Indiana' });
    assert.equal(answer.outcome, 'dispatch-question'); assert.ok(answer.body.includes('\n\n"Check with Sam first"\n\nThat is not a signature'));
    assert.equal((await w.dispatcher.fromOwnerEmail({ subject, text: 'Yes\n812-412-3454\nBrown County, Indiana\ndouglas@legacyai.space\nlegacyai.space' })).outcome, 'dispatched');
  } finally { await w.close(); }
});

// ---- stage 4, round 8 (fixed in round 9): a condition shaped like a place, street or web line is not a signature ----

test('a place, street or web line must have its real shape; a condition shaped like one is not a signature', async () => {
  const { signatureLine } = await import('../lib/dispatch.js');
  // Conditions and instructions that look a little like a place, a street or a web address.
  for (const line of ['If he is in Indiana', 'Not in Ohio', 'Ask Georgia', 'Only if in Indiana', 'if he is in indiana', 'Unless Indiana', 'When in Ohio', 'Call Virginia', 'Check Washington', 'Before Ohio', 'After 5', 'Wait, OK', 'Later, OR', 'Brown County Indiana', 'brown county, indiana',
    '3 blocks down the road', '10 min drive', '5 miles down the road', '2nd St', 'Wait.Tomorrow', 'Wait.tomorrow', 'LegacyAI.Space', 'hold.on'])
    assert.equal(signatureLine(line), false, line);
  // Real stationery lines still are.
  for (const line of ['Brown County, Indiana', 'Nashville, IN 47448', 'Bloomington, Indiana 47404', 'BROWN COUNTY, INDIANA', 'Washington, Indiana', '123 Main St', '4500 N. College Ave, Suite 2', '123 Main St, Nashville, IN 47448', 'PO Box 12', 'P.O. Box 77',
    '812-412-3454', 'Call: 812-412-3454', 'Cell: 812-412-3454', 'legacyai.space', 'https://legacyai.space', 'www.legacyai.com', 'douglas@legacyai.space'])
    assert.equal(signatureLine(line), true, line);
  // Through the dispatcher: each condition under a yes sends nobody and is quoted; the stationery blocks confirm.
  const w = await world();
  try {
    await w.dispatcher.saveTechnician({ name: 'Sam Lee', email: 'samlee@crew.test', home_zip: '46220', equipment: 'sewer camera' });
    let number = 0;
    const ask = async () => { const id = `JOB-R9${String.fromCharCode(97 + number++)}`; await w.jobs(create({ job_id: id, customer_name: `Customer ${id}`, service: 'Sewer camera inspection', address: 'Bloomington, IN 47404' })); return { id, subject: `Re: ${w.sent.find(message => message.subject.includes(`[Dispatch ${id} `)).subject}` }; };
    const has = async id => (await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id=$1`, [id])).rows[0].assigned_to;
    const TEST = { name: 'Douglas (test)', address: 'douglas@example.test' };
    for (const condition of ['If he is in Indiana', 'Not in Ohio', 'Ask Georgia', 'Only if in Indiana', '3 blocks down the road', '10 min drive', 'Wait.Tomorrow']) for (const signed of ['', '\n\nDouglas (test)\nOwner, Legacy AI\n812-412-3454\nBrown County, Indiana']) {
      const q = await ask(), mailed = w.sent.length, text = `Yes\n${condition}${signed}`;
      const answer = await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, sender: TEST });
      assert.equal(answer.outcome, 'dispatch-question', text); assert.equal(await has(q.id), '', text);
      assert.equal(w.sent.length, mailed, `no technician mail: ${text}`);
      assert.ok(answer.body.includes(`\n\n"${condition}"\n\n`), text);
    }
    for (const block of ['Douglas (test)\nBrown County, Indiana', 'Douglas (test)\nOwner, Legacy AI\n812-412-3454', '812-412-3454', 'Douglas (test)\nOwner, Legacy AI\n812-412-3454\nBrown County, Indiana\nlegacyai.space']) {
      const q = await ask(), text = `Yes\n\n${block}`;
      assert.equal((await w.dispatcher.fromOwnerEmail({ subject: q.subject, text, sender: TEST })).outcome, 'dispatched', text);
      assert.notEqual(await has(q.id), '', text);
    }
  } finally { await w.close(); }
});

test('two owners giving one job to two people at once: one wins, and only that person is told', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-R1', customer_name: 'Race Case', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T19:00:00Z' }));
    const results = await Promise.all([w.dispatcher.assign('JOB-R1', 'Alex Rivers'), w.dispatcher.assign('JOB-R1', 'Sam Ortiz')]);
    assert.deepEqual(results.map(result => result.ok).sort(), [false, true], 'exactly one assignment stands');
    const lost = results.find(result => !result.ok), won = results.find(result => result.ok);
    assert.equal(lost.status, 409);
    assert.match(lost.error, new RegExp(`JOB-R1 was changed at the same moment: ${won.technician.name} has it now\\. Nothing was changed\\.`));
    const told = w.sent.filter(message => /^New job: Race Case/.test(message.subject)).map(message => message.to);
    assert.equal(told.length, 1, 'one new-job email, to the winner only');
    assert.equal((await w.pg.query(`SELECT assigned_to FROM legacy_jobs WHERE job_id='JOB-R1'`)).rows[0].assigned_to, won.technician.name);
  } finally { await w.close(); }
});

test('a technician who keeps a photo stays on their own link, so a later reassignment still stops their page', async () => {
  const w = await world();
  try {
    await w.jobs(create({ job_id: 'JOB-P1', customer_name: 'Photo Case', service: 'Sewer camera inspection', address: 'Nashville, IN 47448', scheduled_at: '2026-12-05T19:00:00Z' }));
    await w.dispatcher.assign('JOB-P1', 'Alex Rivers');
    const alexJob = (w.sent.find(message => message.to === 'alex@crew.test' && message.subject.startsWith('New job')).body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=\S+/) || [])[0];
    const form = new FormData(); form.set('token', new URL(alexJob).searchParams.get('token')); form.set('action', 'photo'); form.set('slot', 'before');
    form.set('photo', new File([Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=', 'base64')], 'p.jpg', { type: 'image/jpeg' }));
    const kept = await w.jobs(new Request(alexJob, { method: 'POST', body: form }));
    assert.equal(kept.status, 303);
    const landed = new URL(kept.headers.get('location'), alexJob);
    assert.equal(landed.searchParams.get('as'), new URL(alexJob).searchParams.get('as'), 'the redirect keeps whose link it is');
    assert.equal((await w.jobs(new Request(landed))).status, 200);
    await w.dispatcher.assign('JOB-P1', 'Sam Ortiz');
    assert.equal((await w.jobs(new Request(landed))).status, 410, 'the page he landed on after the photo stops working');
    const advance = await w.jobs(new Request(landed, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: landed.searchParams.get('token'), action: 'advance' }) }));
    assert.equal(advance.status, 410);
    assert.equal((await w.pg.query(`SELECT status FROM legacy_jobs WHERE job_id='JOB-P1'`)).rows[0].status, 'scheduled');
  } finally { await w.close(); }
});
