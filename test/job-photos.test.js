import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createJobHandler, ensureJobsSchema } from '../lib/jobs.js';
import { createOwnerJobsHandler } from '../lib/owner-jobs.js';
import { createSignoffHandler } from '../lib/signoffs.js';
import { ensureOwnerDocumentSchema } from '../lib/owner-documents.js';
import { ensureInvoiceSchema } from '../lib/invoices.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { photoType, photoIsWhole, jobChecklist, photoHold, MAX_PHOTO_BYTES, MAX_PHOTOS_PER_SLOT } from '../lib/job-photos.js';

// The site sells The Technician Dashboard: "Guide every technician through the same sequence:
// en route, on site, working and done. Required steps and before photos stay part of the job,
// rather than something someone remembers later." Before this change a job had the four
// steps and no photos at all.
const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space', JOBS_SECRET: 'jobs-secret' };
const BASE = 'https://legacyai.space/api/frontdesk/jobs';
// A real 1x1 JPEG and PNG, so the server's own check of the bytes is what passes them.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=', 'base64');
// A whole PNG built here, chunk by chunk with its checksums: a 24x24 grey picture.
const crcTable = (() => { const table = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; } return table; })();
const crc = bytes => { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
const png = (shade = 128) => { const header = Buffer.alloc(13); header.writeUInt32BE(24, 0); header.writeUInt32BE(24, 4); header[8] = 8; header[9] = 0; const rows = Buffer.alloc(24 * 25, shade); for (let y = 0; y < 24; y++) rows[y * 25] = 0; return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]); };
const PNG = png();

async function world(t) {
  const pg = new PGlite(); t.after(() => pg.close());
  const db = drizzle(pg), sent = [];
  const handler = createJobHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env });
  const create = body => handler(new Request(BASE, { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'jobs-secret' }, body: JSON.stringify({ action: 'create', ...body }) }));
  const tokenFor = id => signOwnerToken({ id, scope: 'job', exp: Date.now() + 86400000 }, env.RECEPTIONIST_SESSION_SECRET);
  const page = async token => (await handler(new Request(`${BASE}?token=${encodeURIComponent(token)}`))).text();
  const advance = token => handler(new Request(BASE, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, action: 'advance' }) }));
  const post = (token, slot, bytes, { name = 'photo.jpg', uploadId = randomUUID() } = {}) => { const form = new FormData(); form.set('token', token); form.set('action', 'photo'); form.set('slot', slot); if (uploadId) form.set('upload_id', uploadId); form.set('photo', new File([bytes], name, { type: 'image/jpeg' })); return handler(new Request(BASE, { method: 'POST', body: form })); };
  // A kept photo answers with a redirect to the job page; this follows it, as a browser does.
  const upload = async (token, slot, bytes, options) => { const response = await post(token, slot, bytes, typeof options === 'string' ? { name: options } : options); return response.status === 303 ? handler(new Request(new URL(response.headers.get('location'), BASE))) : response; };
  const status = async id => (await pg.query('SELECT status FROM legacy_jobs WHERE id=$1', [id])).rows[0].status;
  return { pg, db, sent, handler, create, tokenFor, page, advance, upload, post, status };
}

test('a new job walks the technician through the steps and holds at each photo until one is kept', async t => {
  const { pg, sent, create, tokenFor, page, advance, upload, status, handler } = await world(t);
  const job = await (await create({ job_id: 'JOB-P1', customer_name: 'Marian Okafor', service: 'Gutter repair', address: '412 Walnut St' })).json();
  const token = tokenFor(job.id);
  const start = await page(token);
  assert.match(start, /<ol class="steps" aria-label="Job checklist">/);
  for (const step of ['En route', 'On site', 'Before photo', 'Working', 'After photo', 'Done']) assert.ok(start.includes(`<span>${step}</span>`), step);
  assert.match(start, /<input type="file" name="photo" accept="image\/\*" capture="environment" required>/, 'the phone opens its camera');
  assert.doesNotMatch(start, /name="slot" value="after"/, 'an after photo is not asked for before the work starts');
  await advance(token); await advance(token);
  assert.equal(await status(job.id), 'on_site');

  // Held: the page says why and offers no "Mark working"; pressing an old page's button changes nothing.
  const held = await page(token);
  assert.match(held, /Take a before photo first/);
  assert.doesNotMatch(held, /Mark working/);
  const refused = await advance(token);
  assert.equal(refused.status, 409);
  assert.equal(await status(job.id), 'on_site', 'the server holds the step, not only the page');

  const kept = await upload(token, 'before', JPEG);
  assert.equal(kept.status, 200);
  const after = await kept.text();
  assert.match(after, /Before photo kept with this job\./);
  assert.match(after, /<img src="\?token=[^"]+&amp;photo=[a-f0-9-]{36}" alt="Before photo 1 of 1"/);
  assert.match(after, /Mark working/);
  await advance(token);
  assert.equal(await status(job.id), 'working');
  assert.match(await page(token), /Take an after photo first/);
  assert.equal((await advance(token)).status, 409);
  await upload(token, 'after', PNG, 'after.png');
  const done = await (await advance(token)).text();
  assert.match(done, /Job marked complete\./);
  assert.equal(await status(job.id), 'done');
  assert.match(sent.at(-1).subject, /^Job complete: Marian Okafor/);
  assert.match(sent.at(-1).body, /Photos kept with the job: 1 before, 1 after\. See them on the job page:\nhttps:\/\/legacyai\.space\/api\/frontdesk\/jobs\?token=/, 'the owner is told and given the way to see them');

  // The picture itself comes back through the job's own link, typed by its bytes, and no other job's link reads it.
  const row = (await pg.query(`SELECT id, mime, bytes FROM legacy_job_photos WHERE slot='after'`)).rows[0];
  assert.deepEqual({ mime: row.mime, bytes: row.bytes }, { mime: 'image/png', bytes: PNG.length }, 'the type comes from the bytes, not the name the phone gave');
  const picture = await handler(new Request(`${BASE}?token=${encodeURIComponent(token)}&photo=${row.id}`));
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.equal(picture.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);
  const other = await (await create({ job_id: 'JOB-P2', customer_name: 'Someone Else' })).json();
  assert.equal((await handler(new Request(`${BASE}?token=${encodeURIComponent(tokenFor(other.id))}&photo=${row.id}`))).status, 404);
  assert.equal((await pg.query(`SELECT count(*)::int AS n FROM legacy_job_events WHERE status IN ('before_photo','after_photo')`)).rows[0].n, 2, 'each photo is on the job\'s record');
});

test('what is not a photo, too large, too many or out of turn is refused in plain words', async t => {
  const { pg, create, tokenFor, upload, advance } = await world(t);
  const job = await (await create({ job_id: 'JOB-P3', customer_name: 'Curtis Hale' })).json();
  const token = tokenFor(job.id);
  const said = async response => (await response.text()).match(/<p role="status"><b>([^<]+)<\/b>/)?.[1];
  assert.match(await said(await upload(token, 'before', Buffer.from('<html><script>alert(1)</script></html>'.repeat(5)))), /not a photo this page can keep/);
  assert.match(await said(await upload(token, 'before', Buffer.alloc(10))), /No photo arrived/);
  assert.match(await said(await upload(token, 'before', Buffer.concat([JPEG, Buffer.alloc(MAX_PHOTO_BYTES)]))), /too large to keep/);
  assert.match(await said(await upload(token, 'after', JPEG)), /After photos are taken once the work is under way/);
  assert.match(await said(await upload(token, 'sideways', JPEG)), /before or an after photo/);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, 0, 'nothing refused was stored');
  for (let i = 0; i < MAX_PHOTOS_PER_SLOT; i++) assert.equal((await upload(token, 'before', JPEG)).status, 200);
  const full = await upload(token, 'before', JPEG);
  assert.equal(full.status, 409);
  assert.match(await said(full), /already has 6 before photos/);
  // A whole request far over the limit is turned away before it is read.
  const huge = await (await world(t)).handler(new Request(BASE, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x', 'content-length': '50000000' }, body: 'x' }));
  assert.equal(huge.status, 413);
  assert.match(await huge.text(), /That photo is too large/);
  assert.equal(photoType(JPEG), 'image/jpeg'); assert.equal(photoType(PNG), 'image/png'); assert.equal(photoType(Buffer.from('GIF89a------------')), '');
});

test('a job with no photos, and a job from before photos existed, still work', async t => {
  const { pg, db, create, tokenFor, page, advance, status } = await world(t);
  // Made without the checklist: straight through, no photo asked for, photos still welcome.
  const plain = await (await create({ job_id: 'JOB-P4', customer_name: 'Priya Raman', photos: false })).json();
  const token = tokenFor(plain.id);
  for (const expected of ['en_route', 'on_site', 'working', 'done']) { assert.equal((await advance(token)).status, 200); assert.equal(await status(plain.id), expected); }
  const finished = await page(token);
  assert.match(finished, /This job is complete\./);
  assert.match(finished, /Before photo \(optional\)/);
  // A job row written before this change (no checklist flag) is not held either.
  await pg.query(`INSERT INTO legacy_jobs(id,job_id,customer_name,status) VALUES ('11111111-1111-4111-8111-111111111111','JOB-OLD','Old Job','on_site')`);
  const old = tokenFor('11111111-1111-4111-8111-111111111111');
  assert.match(await page(old), /Mark working/);
  assert.equal((await advance(old)).status, 200);
  assert.equal(await status('11111111-1111-4111-8111-111111111111'), 'working');
  assert.equal(photoHold('on_site', { before: 0, after: 0 }, false), '');
  assert.match(photoHold('on_site', { before: 0, after: 0 }, true), /before photo/);
  assert.equal(photoHold('on_site', { before: 1, after: 0 }, true), '');
  assert.deepEqual(jobChecklist('working', { before: 2, after: 0 }, true).map(step => [step.key, step.done]), [['en_route', true], ['on_site', true], ['before_photos', true], ['working', true], ['after_photos', false], ['done', false]]);
});

test('the owner sees how many photos each job has, and a job with none reads normally', async t => {
  const { db, create, tokenFor, upload, advance } = await world(t);
  const withPhotos = await (await create({ job_id: 'JOB-P5', customer_name: 'With Photos' })).json();
  await (await create({ job_id: 'JOB-P6', customer_name: 'No Photos Yet' })).json();
  await (await create({ job_id: 'JOB-P7', customer_name: 'Plain', photos: false })).json();
  const token = tokenFor(withPhotos.id);
  await upload(token, 'before', JPEG); await upload(token, 'before', JPEG);
  const owner = createOwnerJobsHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }) });
  const jobs = Object.fromEntries((await (await owner(new Request('https://legacyai.space/api/owner/jobs'))).json()).jobs.map(job => [job.jobId, job.photos]));
  assert.deepEqual(jobs, { 'JOB-P5': { required: true, before: 2, after: 0 }, 'JOB-P6': { required: true, before: 0, after: 0 }, 'JOB-P7': { required: false, before: 0, after: 0 } });
  const js = readFileSync(new URL('../src/owner/views.js', import.meta.url), 'utf8');
  assert.match(js, /Photos kept with the job: \$\{kept\.before\} before, \$\{kept\.after\} after\./);
  // A deployment that has jobs but has never stored a photo lists them all the same.
  const bare = new PGlite(); t.after(() => bare.close());
  const bareDb = drizzle(bare);
  await bare.exec(`CREATE TABLE legacy_jobs (id uuid PRIMARY KEY, job_id text NOT NULL UNIQUE, customer_name text NOT NULL, customer_phone text NOT NULL DEFAULT '', address text NOT NULL DEFAULT '', service text NOT NULL DEFAULT '', assigned_to text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'scheduled', scheduled_at timestamptz, done_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()); INSERT INTO legacy_jobs(id,job_id,customer_name) VALUES (gen_random_uuid(),'JOB-BARE','Bare')`);
  const listed = (await (await createOwnerJobsHandler({ getDb: () => bareDb, requireOwner: async () => ({ subject: 'owner' }) })(new Request('https://legacyai.space/api/owner/jobs'))).json()).jobs;
  assert.deepEqual(listed.map(job => [job.jobId, job.photos]), [['JOB-BARE', { required: false, before: 0, after: 0 }]]);
});

test('the customer sees the job\'s photos on the sign-off page of the invoice for that job, and only then', async t => {
  const { pg, db, create, tokenFor, upload, advance } = await world(t);
  await ensureOwnerDocumentSchema(db); await ensureInvoiceSchema(db);
  const job = await (await create({ job_id: 'JOB-P8', customer_name: 'Marian Okafor', customer_email: 'Marian@Example.test' })).json();
  const token = tokenFor(job.id);
  await advance(token); await advance(token); await upload(token, 'before', JPEG); await advance(token); await upload(token, 'after', PNG);
  const doc = id => pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,$2,'invoice','Gutter repair','Work done.','marian@example.test','sent',now())`, [id, `call-${id}`]);
  await doc('aaaaaaaa-0000-4000-8000-000000000001'); await doc('aaaaaaaa-0000-4000-8000-000000000002');
  await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,job) VALUES ('aaaaaaaa-0000-4000-8000-000000000001',45000,current_date,'open',$1)`, [job.id]);
  const signoffs = createSignoffHandler({ getDb: () => db, mail: async () => true, env });
  const link = id => `https://legacyai.space/api/frontdesk/signoff?token=${encodeURIComponent(signOwnerToken({ id, scope: 'signoff', exp: Date.now() + 86400000 }, env.RECEPTIONIST_SESSION_SECRET))}`;
  const linked = await (await signoffs(new Request(link('aaaaaaaa-0000-4000-8000-000000000001')))).text();
  assert.match(linked, /<h2>Photos from the job<\/h2><h3>Before<\/h3>/);
  assert.match(linked, /alt="After photo 1 of 1"/);
  const photoId = linked.match(/photo=([a-f0-9-]{36})" alt="After/)[1];
  const picture = await signoffs(new Request(`${link('aaaaaaaa-0000-4000-8000-000000000001')}&photo=${photoId}`));
  assert.equal(picture.headers.get('content-type'), 'image/png');
  // A document with no job shows no photo section, and its link cannot read another job's photo.
  const unlinked = await signoffs(new Request(link('aaaaaaaa-0000-4000-8000-000000000002')));
  assert.equal(unlinked.status, 200);
  assert.doesNotMatch(await unlinked.text(), /Photos from the job/);
  assert.equal((await signoffs(new Request(`${link('aaaaaaaa-0000-4000-8000-000000000002')}&photo=${photoId}`))).status, 404);
});

test('the job page lets the phone shrink a camera photo before sending it', async t => {
  const { create, tokenFor, handler } = await world(t);
  const job = await (await create({ job_id: 'JOB-P9', customer_name: 'Lee Roe' })).json();
  const response = await handler(new Request(`${BASE}?token=${encodeURIComponent(tokenFor(job.id))}`));
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /script-src 'self'/); assert.match(policy, /img-src 'self'/); assert.match(policy, /default-src 'none'/);
  assert.match(await response.text(), /<script src="\/job-photos\.js" defer><\/script>/);
  const script = readFileSync(new URL('../dist/job-photos.js', import.meta.url), 'utf8');
  // Found on the first dogfood run: re-submitting from inside the submit handler's own turn is ignored by the browser.
  assert.match(script, /if \(busy\) \{ event\.preventDefault\(\);[^\n]*setTimeout\(\(\) => \{ if \(waiting === choice\) form\.requestSubmit\(button\); \}, 0\)/);
  assert.doesNotMatch(script, /finally\(\(\) => \{ form\.dataset\.prepared/);
  assert.match(script, /createImageBitmap/); assert.match(script, /toBlob\(resolve, 'image\/jpeg'/); assert.match(script, /data-photo-form/);
});

// PR 74 review, five threads.
test('a job\'s photos are never shown on another customer\'s document', async t => {
  const { pg, db, create, tokenFor, upload, advance } = await world(t);
  await ensureOwnerDocumentSchema(db); await ensureInvoiceSchema(db);
  const bob = await (await create({ job_id: 'JOB-BOB', customer_name: 'Bob Stone', customer_email: 'bob@example.test' })).json();
  const noEmail = await (await create({ job_id: 'JOB-NOEMAIL', customer_name: 'Walk In' })).json();
  for (const job of [bob, noEmail]) { const token = tokenFor(job.id); await advance(token); await advance(token); assert.equal((await upload(token, 'before', JPEG)).status, 200); }
  const doc = (id, recipient) => pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status,delivered_at) VALUES ($1,$2,'invoice','Gutter repair','Work done.',$3,'sent',now())`, [id, `call-${id}`, recipient]);
  const ALICE = 'bbbbbbbb-0000-4000-8000-000000000001', BOBDOC = 'bbbbbbbb-0000-4000-8000-000000000002', WALKIN = 'bbbbbbbb-0000-4000-8000-000000000003';
  await doc(ALICE, 'alice@example.test'); await doc(BOBDOC, 'bob@example.test'); await doc(WALKIN, 'alice@example.test');
  // The mistake from the review: Alice's invoice registered against Bob's job.
  await pg.query(`INSERT INTO legacy_invoices(document,amount_cents,due_date,status,job) VALUES ($1,45000,current_date,'open',$2),($3,45000,current_date,'open',$2),($4,45000,current_date,'open',$5)`, [ALICE, bob.id, BOBDOC, WALKIN, noEmail.id]);
  const signoffs = createSignoffHandler({ getDb: () => db, mail: async () => true, env });
  const link = id => `https://legacyai.space/api/frontdesk/signoff?token=${encodeURIComponent(signOwnerToken({ id, scope: 'signoff', exp: Date.now() + 86400000 }, env.RECEPTIONIST_SESSION_SECRET))}`;
  const photoId = (await pg.query('SELECT id FROM legacy_job_photos WHERE job=$1', [bob.id])).rows[0].id;
  const alice = await signoffs(new Request(link(ALICE)));
  assert.equal(alice.status, 200);
  assert.doesNotMatch(await alice.text(), /Photos from the job|photo=/, 'Alice does not see Bob\'s photos');
  assert.equal((await signoffs(new Request(`${link(ALICE)}&photo=${photoId}`))).status, 404, 'nor can her link fetch one');
  // Bob's own invoice for his own job shows them.
  assert.match(await (await signoffs(new Request(link(BOBDOC)))).text(), /Photos from the job/);
  assert.equal((await signoffs(new Request(`${link(BOBDOC)}&photo=${photoId}`))).status, 200);
  // A job with no customer email on it is shared with nobody.
  assert.doesNotMatch(await (await signoffs(new Request(link(WALKIN)))).text(), /Photos from the job/);
});

test('a photo that did not arrive whole is refused and does not clear the checklist', async t => {
  const { pg, create, tokenFor, post, advance, page, status } = await world(t);
  assert.equal(photoIsWhole(PNG), true); assert.equal(photoIsWhole(JPEG), true);
  const cutPng = PNG.subarray(0, PNG.length - 40), cutJpeg = Buffer.concat([JPEG.subarray(0, 110), Buffer.alloc(40)]);
  const badSum = Buffer.from(PNG); badSum[60] ^= 0xff;
  for (const [name, bytes] of [['a PNG cut short', cutPng], ['a JPEG with no end', cutJpeg], ['a PNG with damaged data', badSum]]) assert.equal(photoIsWhole(bytes), false, name);
  const job = await (await create({ job_id: 'JOB-CUT', customer_name: 'Lee Roe' })).json();
  const token = tokenFor(job.id);
  await advance(token); await advance(token);
  for (const bytes of [cutPng, cutJpeg, badSum]) {
    const refused = await post(token, 'before', bytes);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /did not arrive whole, so it was not kept\. Take it again, or choose another photo\./);
  }
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, 0);
  const held = await page(token);
  assert.match(held, /Take a before photo first/, 'the job is still waiting for a real photo');
  assert.match(held, /name="photo" accept="image\/\*"/, 'and the technician can choose another');
  assert.equal((await advance(token)).status, 409);
  assert.equal(await status(job.id), 'on_site');
});

test('sending the same upload again keeps one photo, and a kept photo redirects to the job page', async t => {
  const { pg, create, tokenFor, post, handler } = await world(t);
  const job = await (await create({ job_id: 'JOB-RETRY', customer_name: 'Lee Roe' })).json();
  const token = tokenFor(job.id);
  const firstPage = await (await handler(new Request(`${BASE}?token=${encodeURIComponent(token)}`))).text();
  const uploadId = firstPage.match(/name="upload_id" value="([a-f0-9-]{36})"/)[1];
  assert.notEqual((await (await handler(new Request(`${BASE}?token=${encodeURIComponent(token)}`))).text()).match(/name="upload_id" value="([a-f0-9-]{36})"/)[1], uploadId, 'each page load gets its own upload id');
  const first = await post(token, 'before', JPEG, { uploadId });
  assert.equal(first.status, 303);
  assert.match(first.headers.get('location'), /^\/api\/frontdesk\/jobs\?token=[^&]+&kept=before$/, 'a path on this deployment, so a refresh is a plain page load');
  // The reply was lost; the phone sends the same upload again.
  const again = await post(token, 'before', JPEG, { uploadId });
  assert.equal(again.status, 303);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, 1, 'one photo, one of the six places used');
  assert.equal((await pg.query(`SELECT count(*)::int AS n FROM legacy_job_events WHERE status='before_photo'`)).rows[0].n, 1, 'and one receipt');
  const landed = await (await handler(new Request(new URL(again.headers.get('location'), BASE)))).text();
  assert.match(landed, /Before photo kept with this job\./);
  assert.match(landed, /alt="Before photo 1 of 1"/);
  // A form sent with no id is recognised by its picture instead.
  await post(token, 'before', PNG, { uploadId: '' }); await post(token, 'before', PNG, { uploadId: '' });
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, 2);
  // A second, different photo under a new id is a second photo.
  assert.equal((await post(token, 'before', png(40))).status, 303);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, 3);
});

test('two phones sending at once cannot take a seventh place', async t => {
  const { pg, create, tokenFor, post } = await world(t);
  const job = await (await create({ job_id: 'JOB-RACE', customer_name: 'Lee Roe' })).json();
  const token = tokenFor(job.id);
  for (let i = 0; i < MAX_PHOTOS_PER_SLOT - 1; i++) assert.equal((await post(token, 'before', png(10 + i))).status, 303);
  const both = await Promise.all([post(token, 'before', png(200)), post(token, 'before', png(201)), post(token, 'before', png(202))]);
  assert.deepEqual(both.map(response => response.status).sort(), [303, 409, 409]);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_job_photos')).rows[0].n, MAX_PHOTOS_PER_SLOT);
  const source = readFileSync(new URL('../lib/job-photos.js', import.meta.url), 'utf8');
  assert.match(source, /pg_advisory_xact_lock\(hashtextextended\(\$\{`job-photos:\$\{jobId\}`\}, 0\)\)/, 'the count and the write happen under one lock per job');
});

test('on the phone, a photo chosen second is the one that is sent', () => {
  const script = readFileSync(new URL('../dist/job-photos.js', import.meta.url), 'utf8');
  assert.match(script, /const mine = \+\+choice;/);
  assert.match(script, /\.then\(small => \{\n\s+if \(mine !== choice\) return;/, 'an earlier photo that finishes late does not replace the file');
  assert.match(script, /\.finally\(\(\) => \{ if \(mine === choice\) busy = false; \}\)/, 'and does not mark the form ready while the latest is still shrinking');
});
