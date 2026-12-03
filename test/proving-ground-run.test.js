import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../scripts/proving-ground/server.mjs';

// One real boot: the whole application behind the proving ground's router, the
// in-memory database and the captured mail, exercised over HTTP like a browser.
test('the proving ground boots, seeds, signs the test owner in and captures customer mail', async () => {
  const realFetch = globalThis.fetch;
  const ground = await start({ port: 0, log: () => {} });
  try {
    assert.deepEqual(ground.seeded.failed, []);
    const get = (path, headers = {}) => realFetch(`${ground.origin}${path}`, { headers, redirect: 'manual' });
    const page = await get('/owner');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /PROVING GROUND · TEST DATA/);
    assert.equal((await get('/owner/')).headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal((await get('/owner/app.js')).status, 200);
    assert.equal((await get('/design.css')).status, 404, 'left out of the deployment by build-vercel.mjs');
    assert.equal((await get('/api/owner/inquiries')).status, 401);
    // A header the function sets wins over the same header in vercel.json, as on Vercel.
    assert.equal((await get('/api/frontdesk/jobs?token=invalid')).headers.get('referrer-policy'), 'no-referrer');

    const wrong = await realFetch(`${ground.origin}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'not-the-password' }) });
    assert.equal(wrong.status, 403);
    const login = await realFetch(`${ground.origin}/api/owner/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: ground.password }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie()[0].split(';')[0];
    const owner = { cookie };
    assert.ok((await (await get('/api/owner/inquiries', owner)).json()).inquiries.length >= 3);
    assert.equal((await (await get('/api/owner/jobs', owner)).json()).jobs.length, 3);
    const documents = (await (await get('/api/owner/documents', owner)).json()).documents;
    assert.equal(documents.length, 3);
    assert.ok(documents.every(doc => !doc.reviewUrl || doc.reviewUrl.startsWith(ground.origin)), 'links point back at the proving ground, not at production');
    assert.equal((await (await get('/api/admin/login', owner)).json()).admin, true);
    assert.ok((await (await get('/api/admin/tenants', owner)).json()).tenants.length >= 3);

    // A person reads the customer's copy: rendered HTML and the attached PDF.
    const mail = await (await get('/__proving/mail')).json();
    const quote = mail.find(message => message.to.includes('curtis.hale@example.test'));
    assert.ok(quote, 'the approved quote was captured for the customer');
    assert.match(await (await get(quote.html)).text(), /Quote/i);
    const pdf = await get(quote.attachments[0].url);
    assert.equal(pdf.status, 200);
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');

    // A scheduled job, called the way Vercel Cron calls it.
    assert.equal((await get('/api/owner/followups')).status, 401, 'no secret, no run');
    const before = ground.outside.mail.length;
    const run = await ground.runCron('/api/owner/followups');
    assert.equal(run.status, 200);
    assert.ok(ground.outside.mail.length > before, 'the due follow-up was captured');
    assert.equal((await ground.runCron('/api/owner/login')).status, 400, 'only paths in the cron list run this way');

    // Nothing went anywhere but the capture and the block list.
    assert.ok(ground.outside.calls.every(call => /captured|blocked|answered locally|suppressed|refused/.test(call.outcome)));
  } finally { await ground.close(); globalThis.fetch = realFetch; }
});
