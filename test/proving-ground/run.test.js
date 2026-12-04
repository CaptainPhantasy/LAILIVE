import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../../scripts/proving-ground/server.mjs';

// One real boot: the whole application behind the proving ground's router, the
// in-memory database and the captured mail, exercised over HTTP like a browser.
test('the proving ground boots, seeds, signs the test owner in and captures customer mail', async () => {
  const realFetch = globalThis.fetch, aiKey = process.env.AI_GATEWAY_API_KEY;
  // No AI key in this run, whatever the shell has: the test must not reach a real model.
  delete process.env.AI_GATEWAY_API_KEY;
  const ground = await start({ port: 0, log: () => {} });
  try {
    assert.deepEqual(ground.seeded.failed, []);
    const get = (path, headers = {}) => realFetch(`${ground.origin}${path}`, { headers, redirect: 'manual' });
    const page = await get('/owner');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /PROVING GROUND · TEST DATA/);
    assert.equal((await get('/owner/')).headers.get('x-robots-tag'), 'noindex, nofollow');
    // Every answer closes its connection. The server would otherwise drop an unused
    // connection after five seconds, and a caller that had been kept waiting longer than
    // that (a busy machine, a long in-process step) sent its next request down the dropped
    // connection and got "read ECONNRESET". Held here for longer than that window.
    assert.equal(page.headers.get('connection'), 'close');
    assert.equal((await get('/api/owner/inquiries')).headers.get('connection'), 'close');
    assert.equal((await get('/__proving/mail')).headers.get('connection'), 'close');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6500);
    assert.equal((await get('/api/owner/inquiries')).status, 401, 'the request after a long hold is answered, not reset');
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
    // The button in that rendered mail: it opens a new tab (the sign-off page refuses to
    // be framed), and the address it carries shows the customer the sign-off form.
    const rendered = await (await get(quote.html)).text();
    assert.match(rendered, /<head><base target="_blank">/);
    const approve = rendered.match(/<a\b[^>]*href="([^"]+)"[^>]*>\s*Approve this quote\s*<\/a>/)?.[1].replaceAll('&amp;', '&');
    assert.ok(approve?.startsWith(`${ground.origin}/api/frontdesk/signoff?token=`), 'the button points at this proving ground');
    const signoff = await get(approve.slice(ground.origin.length));
    assert.equal(signoff.status, 200);
    assert.match(signoff.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await signoff.text(), /<form\b/i);

    // Creating the test data sent no digest and reserved no digest slot (see the seed test
    // in proving-ground.test.js), so the person's own run is the first. The sample call
    // the seed inserted is in it.
    assert.ok(!ground.outside.mail.some(message => /update:/.test(message.subject)), 'no digest was sent while the test data was being created');
    assert.equal((await ground.pglite.query(`SELECT count(*)::int AS n FROM legacy_rate_limits WHERE bucket LIKE 'digest:%'`)).rows[0].n, 0, 'and no scheduled slot was used up');
    const digest = await ground.runCron('/api/owner/digest?force=1&slot=evening');
    assert.equal(JSON.parse(digest.body).sent, true);
    assert.match(ground.outside.mail.find(message => message.id === digest.mail[0]).text, /Asked whether Darla can book cleanings during lunch/);

    // The hourly monitor checks this copy: its page checks are answered here, and its
    // certificate check (a native TLS socket) is refused and logged, not sent to production.
    const monitored = ground.outside.calls.length;
    const monitor = JSON.parse((await ground.runCron('/api/owner/monitor')).body).daily;
    assert.equal(monitor.http, true);
    assert.equal(monitor.tls, false);
    const during = ground.outside.calls.slice(monitored).map(call => `${call.method} ${call.url} ${call.outcome}`);
    assert.ok(during.includes('GET https://proving-ground.invalid/ answered locally') && during.includes('GET https://proving-ground.invalid/sitemap.xml answered locally'));
    assert.ok(during.includes('CONNECT tcp://proving-ground.invalid:443 blocked: proving-ground.invalid is not connected in proving ground'));
    assert.equal((await ground.pglite.query(`SELECT detail FROM legacy_monitor_checks WHERE kind='tls'`)).rows[0].detail, 'proving-ground.invalid is not connected in proving ground');

    // Competitor research resolves and fetches with node:dns and node:https, not fetch.
    const research = await realFetch(`${ground.origin}/api/owner/competitors`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ground.origin, ...owner }, body: JSON.stringify({ urls: ['https://example.com/pricing'] }) });
    assert.equal(research.status, 422);
    assert.equal((await research.json()).sources.length, 0);
    assert.equal(ground.outside.calls.at(-1).url, 'dns://example.com');
    assert.match(ground.outside.calls.at(-1).outcome, /^blocked: /);

    // With no AI key the Board gets as far as its model request, which is refused and
    // logged, so the page's badge can show "AI not connected" (it reads this log).
    assert.equal(ground.aiConnected, false);
    const inquiry = (await (await get('/api/owner/inquiries', owner)).json()).inquiries.find(item => /Marian Okafor/.test(item.name));
    const board = await realFetch(`${ground.origin}/api/board`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ground.origin, 'x-legacy-inquiry': inquiry.id }, body: JSON.stringify({ question: 'Should we hire a second estimator before spring?' }) });
    assert.equal(board.status, 502);
    assert.doesNotMatch(await board.text(), /misconfigured/);
    const log = await (await get('/__proving/outside?after=0')).json();
    assert.ok(log.calls.some(call => call.service === 'AI Gateway' && call.outcome === `blocked: ${ground.AI_REFUSAL}`), 'the refusal is in the log the badge reads');
    assert.ok(!ground.outside.calls.some(call => /\/\/legacyai\.space/.test(call.url)), 'nothing was aimed at the production site');

    // A scheduled job, called the way Vercel Cron calls it.
    assert.equal((await get('/api/owner/followups')).status, 401, 'no secret, no run');
    const before = ground.outside.mail.length;
    const run = await ground.runCron('/api/owner/followups');
    assert.equal(run.status, 200);
    assert.ok(ground.outside.mail.length > before, 'the due follow-up was captured');
    assert.equal((await ground.runCron('/api/owner/login')).status, 400, 'only paths in the cron list run this way');

    // Nothing went anywhere but the capture and the block list.
    assert.ok(ground.outside.calls.every(call => /captured|blocked|answered locally|suppressed|refused/.test(call.outcome)));
  } finally { await ground.close(); globalThis.fetch = realFetch; if (aiKey) process.env.AI_GATEWAY_API_KEY = aiKey; }
});
