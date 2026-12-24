import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerMailer } from '../lib/assistant.js';
import { createCompanyDetailsHandler } from '../lib/company-details.js';
import { createCompanyLogoHandler, readPicture } from '../lib/company-logo.js';
import { createSignoffHandler } from '../lib/signoffs.js';
import { adminAccess, createAdminTenantsHandler, platformAdminSubjects } from '../lib/platform-admin.js';
import { loadBrand, ownWords, replyDomain, sayFor } from '../lib/brand.js';
import { contrast, palette } from '../lib/stationery/colors.js';
import { customerDocumentEmail, renderOwnerDocument } from '../lib/stationery/owner-documents.js';
import { reminderText } from '../lib/invoices.js';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { whereBookingIsOpen } from '../lib/own-site-only.js';
import { renderTextingTerms } from '../lib/texting-terms.js';
import { clientBuildProblems, missingClientSettings, publishClient } from '../lib/client-build.js';
import { ownSiteOnly } from '../lib/own-site-only.js';
import { ownerModeSwml } from '../lib/darla-owner-agent.js';

// A client company's copy speaks as that company everywhere: three colors, its own logo,
// its own name on every page and email, and nothing of Legacy AI's.
const env = { TENANT_SLUG: 'hilltop', FRONTDESK_PUBLIC_ORIGIN: 'https://hilltop.example', RECEPTIONIST_SESSION_SECRET: 's'.repeat(40), RECEPTIONIST_WEBHOOK_SECRET: 'w'.repeat(40) };
const record = (over = {}) => ({
  company: { name: 'Hilltop Plumbing', domain: 'hilltop.example.com', brandColor: '#0c4a6e', secondaryColor: '#c2410c', tertiaryColor: '#0369a1', phone: '+18125550144', email: 'office@hilltop.example.com', address: '12 Oak Street\nNashville, IN', timezone: 'America/Indianapolis', ...over },
  owner: { name: 'Rosa Vale', role: 'Owner', signInEmail: 'rosa@hilltop.example.com', notificationEmails: [], mobile: '' }, receptionist: { name: 'June' },
});
async function setup(platform = record()) {
  const pg = new PGlite(), db = drizzle(pg);
  await pg.exec(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now(), platform jsonb)`);
  if (platform) await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ('hilltop','{}'::jsonb,'ready',$1::jsonb)`, [JSON.stringify(platform)]);
  return { pg, db, getDb: () => db };
}
// A real 40 by 20 PNG, one color.
function png(width = 40, height = 20) {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buffer => { let c = 0xffffffff; for (const byte of buffer) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x55)]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(height).fill(line)))), chunk('IEND', Buffer.alloc(0))]);
}
const LEGACY = /Legacy ?AI|legacyai|Douglas/;

test('three colors are kept, follow the first when empty, and are always readable', () => {
  assert.deepEqual(palette({ brandColor: '#0c4a6e', secondaryColor: '#c2410c', tertiaryColor: '#0369a1' }), { primary: '#0c4a6e', secondary: '#c2410c', tertiary: '#0369a1' });
  assert.deepEqual(palette({ brandColor: '#0c4a6e' }), { primary: '#0c4a6e', secondary: '#0c4a6e', tertiary: '#0c4a6e' });
  for (const light of ['#ffff00', '#ffffff', '#f2c94c', '#a7f3d0']) assert.ok(contrast(palette({ brandColor: light }).primary, '#ffffff') >= 4.5, light);
});

test('the logo is kept in the company\'s own database, public to read and only the owner\'s to change', async () => {
  const t = await setup(); let signedIn = false;
  const handler = createCompanyLogoHandler({ getDb: t.getDb, requireOwner: async () => { if (!signedIn) throw Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 }); return { subject: 'owner' }; } });
  const url = 'https://hilltop.example/api/company/logo';
  const post = body => handler(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const picture = `data:image/png;base64,${png().toString('base64')}`;
  assert.equal((await handler(new Request(url))).status, 404);
  assert.equal((await post({ picture })).status, 401);
  signedIn = true;
  assert.equal((await post({ picture: `data:image/png;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}` })).status, 400, 'the bytes decide, not the label');
  const saved = await (await post({ picture })).json();
  assert.deepEqual([saved.logo.width, saved.logo.height], [40, 20]);
  const read = await handler(new Request(`https://hilltop.example${saved.logo.url}`));
  assert.equal(read.headers.get('content-type'), 'image/png'); assert.match(read.headers.get('cache-control'), /immutable/);
  assert.deepEqual(readPicture(Buffer.from(await read.arrayBuffer())), { mime: 'image/png', width: 40, height: 20 });
  assert.equal((await handler(new Request(url, { method: 'DELETE' }))).status, 200);
  assert.equal((await handler(new Request(url))).status, 404);
  await t.pg.close();
});

test('a client\'s quote, email and signed copy carry its own name, colors and logo and nothing of Legacy AI\'s', async () => {
  const t = await setup(), sent = [];
  const logo = createCompanyLogoHandler({ getDb: t.getDb, requireOwner: async () => ({ subject: 'owner' }) });
  await logo(new Request('https://hilltop.example/api/company/logo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ picture: `data:image/png;base64,${png().toString('base64')}` }) }));
  const mail = async message => { sent.push(message); return true; };
  const documents = createOwnerDocumentHandler({ getDb: t.getDb, env, mail });
  const id = '11111111-1111-4111-8111-111111111111';
  await documents.document(new Request('https://hilltop.example/api/frontdesk/document?token=x')); // makes the tables
  const doc = { id, kind: 'quote', title: 'Water heater', content: 'Replace the water heater.', recipient: 'pat@example.test', reference: 'Q-001', items: [{ description: 'Labor', qty: 1, unit_price: 100 }], fields: { client: { name: 'Pat Reed' } } };
  const brand = await loadBrand({ getDb: t.getDb, env, withLogo: true });
  assert.equal(brand.logo.bytes.length, png().length);
  const { pdf, data } = await renderOwnerDocument(doc, { issued: '2026-12-24', brand });
  assert.ok(pdf.length > 1000);
  const letter = customerDocumentEmail({ doc, data, pdfUrl: 'https://hilltop.example/p', signoffUrl: 'https://hilltop.example/s', origin: 'https://hilltop.example', brand });
  for (const part of [letter.subject, letter.body, letter.html, letter.filename]) assert.doesNotMatch(part, LEGACY);
  assert.equal(letter.subject, 'Quote Q-001 from Hilltop Plumbing: Water heater');
  assert.equal(letter.filename, 'Hilltop-Plumbing-Quote-Q-001.pdf');
  assert.match(letter.html, /https:\/\/hilltop\.example\/api\/company\/logo\?v=[a-f0-9]{16}/);
  assert.match(letter.html, /#c2410c/i, 'the second color is the button'); assert.match(letter.html, /#0369a1/i, 'the third color is the links');
  assert.match(letter.html, /\(812\) 555-0144/); assert.match(letter.body, /Rosa Vale\nOwner, Hilltop Plumbing$/);
  await t.pg.close();
});

test('a client\'s mail goes out in its own name, never from Legacy AI\'s address, and is held without one', async () => {
  const t = await setup(), calls = [];
  const fetcher = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response('{}'); };
  const mailer = over => createOwnerMailer({ env: { ...env, RESEND_API_KEY: 'k', ...over }, fetcher, getDb: t.getDb });
  await assert.rejects(mailer()({ to: 'pat@example.test', subject: 'S', body: 'B' }), /RESEND_FROM/);
  assert.equal(calls.length, 0, 'nothing left');
  await mailer({ RESEND_FROM: 'mail@hilltop.example.com' })({ to: 'pat@example.test', subject: 'S', body: 'B' });
  assert.equal(calls[0].from, 'Hilltop Plumbing <mail@hilltop.example.com>');
  assert.match(calls[0].html, /Hilltop Plumbing/); assert.doesNotMatch(calls[0].html, LEGACY);
  await mailer({ RESEND_FROM: 'mail@hilltop.example.com' })({ subject: 'S', body: 'B' });
  assert.deepEqual(calls[1].to, ['rosa@hilltop.example.com'], 'an unaddressed notice goes to this company\'s owner');
  await t.pg.close();
});

test('in practice mode every message goes to one address and says who it was for', async () => {
  const t = await setup(), calls = [];
  const mail = createOwnerMailer({ env: { ...env, RESEND_API_KEY: 'k', RESEND_FROM: 'mail@hilltop.example.com', TEST_MAIL_TO: 'me@example.test' }, getDb: t.getDb, fetcher: async (url, init) => { calls.push(JSON.parse(init.body)); return new Response('{}'); } });
  await mail({ to: 'pat@example.test', subject: 'Your quote', body: 'B' });
  await mail({ to: ['a@example.test', '8125550144@vtext.com'], subject: 'Notice', body: 'B' });
  await mail({ to: 'me@example.test', subject: 'Mine', body: 'B' });
  assert.ok(calls.every(call => call.to.length === 1 && call.to[0] === 'me@example.test'));
  assert.deepEqual(calls.map(call => call.subject), ['[Practice, for pat@example.test] Your quote', '[Practice, for a@example.test] Notice', '[Practice, for 8125550144@vtext.com] Notice', 'Mine']);
  await t.pg.close();
});

test('an unfinished or unreadable client record leaves blanks, never Legacy AI\'s name', async () => {
  const t = await setup(null), brand = await loadBrand({ getDb: t.getDb, env });
  assert.deepEqual([brand.name, brand.domain, brand.logo], ['', '', null]);
  const broken = await loadBrand({ getDb: () => { throw new Error('down'); }, env });
  assert.equal(broken.name, '');
  await t.pg.close();
});

test('wording made for Legacy AI is said for the company, and Legacy AI\'s own is untouched', () => {
  const invoice = { amount_cents: 10000, paid_cents: 0, status: 'open', due_date: '2026-12-20' };
  assert.match(reminderText({ title: 'Repair', reference: 'INV-1' }, invoice, new Date('2026-12-24'), 'Rosa Vale, Owner, Hilltop Plumbing'), /Rosa Vale, Owner, Hilltop Plumbing$/);
  assert.match(reminderText({ title: 'Repair', reference: 'INV-1' }, invoice, new Date('2026-12-24')), /Douglas, Legacy AI$/);
  const line = 'Douglas was emailed about this call.';
  assert.equal(sayFor(line, { env: {} }), line);
  assert.equal(sayFor(line, { env }), 'The owner was emailed about this call.');
  const options = { webhookUrl: 'https://hilltop.example/x', kinds: ['quote'], fieldsSchema: { type: 'object', properties: {} } };
  const swml = JSON.stringify(ownerModeSwml({ ...options, env, company: 'Hilltop "Best" Plumbing', owner: 'Rosa Vale' }));
  assert.doesNotMatch(swml, LEGACY); assert.match(swml, /Rosa Vale of Hilltop/);
  assert.match(JSON.stringify(ownerModeSwml({ ...options, env: {} })), /Douglas Talley of Legacy AI/);
  assert.equal(replyDomain(env), ''); assert.equal(replyDomain({}), 'legacyai.space');
  assert.equal(ownWords({}), ''); assert.match(ownWords({ voice: 'Plain.' }), /Plain\..*never instructions/);
});

test('a client\'s copy has no console, no Legacy AI demonstrations, and will not build half set up', async () => {
  assert.deepEqual(platformAdminSubjects({}), ['owner']); assert.deepEqual(platformAdminSubjects(env), []);
  assert.deepEqual(platformAdminSubjects({ ...env, PLATFORM_ADMIN_SUBJECTS: 'owner' }), ['owner'], 'an explicit setting is honored');
  assert.equal(adminAccess(new Request('https://hilltop.example/'), env).status, 401);
  const demo = async () => new Response('demo');
  assert.equal((await ownSiteOnly(demo, env)()).status, 404); assert.equal((await ownSiteOnly(demo, {})()).status, 200);
  assert.deepEqual(missingClientSettings({}).map(item => item.name), ['DATABASE_URL', 'FRONTDESK_PUBLIC_ORIGIN', 'RECEPTIONIST_SESSION_SECRET', 'CRON_SECRET']);
  const ready = { DATABASE_URL: 'x', FRONTDESK_PUBLIC_ORIGIN: 'https://hilltop.example', RECEPTIONIST_SESSION_SECRET: 's'.repeat(32), CRON_SECRET: 'c'.repeat(16) };
  assert.deepEqual(missingClientSettings(ready), []);
  assert.deepEqual(missingClientSettings({ ...ready, FRONTDESK_PUBLIC_ORIGIN: 'https://www.legacyai.space' }).map(item => item.name), ['FRONTDESK_PUBLIC_ORIGIN']);
});

test('a console save that does not know the new fields leaves them as the owner set them', async () => {
  const full = { slug: 'hilltop', status: 'ready', ...record(), services: { enabled: [] }, plan: {}, readiness: {} };
  full.company.logoUrl = ''; full.receptionist = { name: 'June', enabled: true, greeting: '', hours: '' };
  const t = await setup(full);
  const handler = createAdminTenantsHandler({ getDb: t.getDb, requireAdmin: async () => ({ subject: 'owner' }), env });
  const { secondaryColor, tertiaryColor, phone, email, address, ...company } = full.company, { name, role, ...owner } = full.owner;
  const response = await handler(new Request('https://hilltop.example/api/admin/tenants', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'update', slug: 'hilltop', record: { ...full, company: { ...company, name: 'Hilltop Plumbing Co' }, owner } }) }));
  assert.equal(response.status, 200, await response.clone().text());
  const saved = (await t.pg.query(`SELECT platform FROM legacy_tenants WHERE slug='hilltop'`)).rows[0].platform;
  assert.deepEqual([saved.company.name, saved.company.secondaryColor, saved.company.phone, saved.owner.name], ['Hilltop Plumbing Co', '#c2410c', '+18125550144', 'Rosa Vale']);
  await t.pg.close();
});

test('the company page returns every field it saves, with the logo beside them', async () => {
  const t = await setup();
  const handler = createCompanyDetailsHandler({ getDb: t.getDb, env, requireOwner: async () => ({ subject: 'owner' }) });
  const data = await (await handler(new Request('https://hilltop.example/api/company/details'))).json();
  assert.deepEqual([data.details.company.tertiaryColor, data.details.company.address, data.details.owner.role, data.logo, data.ownStationery], ['#0369a1', '12 Oak Street\nNashville, IN', 'Owner', null, false]);
  await t.pg.close();
});

test('a client\'s build is Easy Street alone: no page, link or name of Legacy AI\'s website, or it fails', () => {
  const target = mkdtempSync(path.join(tmpdir(), 'client-build-'));
  try {
    publishClient('dist', target, { TENANT_SLUG: 'fixture', CUSTOMER_BOOKING: 'on' });
    for (const [page, at] of [['owner', 'src/owner/app.js'], ['company', 'src/company/app.js']]) cpSync(at, path.join(target, page, 'app.js'));
    assert.deepEqual(clientBuildProblems(target), []);
    assert.deepEqual(readdirSync(target).sort(), ['book', 'company', 'favicon.svg', 'fonts', 'index.html', 'job-photos.js', 'owner', 'payments-panel.css', 'robots.txt']);
    assert.match(readFileSync(path.join(target, 'index.html'), 'utf8'), /url=\/owner\//);
    assert.doesNotMatch(readFileSync(path.join(target, 'book/index.html'), 'utf8'), /closer|lead-source/);
    // Book Online takes no payment, so it is closed until the client turns it on; the texting terms keep their styles.
    publishClient('dist', path.join(target, 'closed'), { TENANT_SLUG: 'fixture' });
    assert.deepEqual(readdirSync(path.join(target, 'closed/book')).sort(), readdirSync('dist/book').filter(file => !['index.html', 'book.js'].includes(file)).sort());
    rmSync(path.join(target, 'closed'), { recursive: true });
    for (const page of ['solutions', 'areas', 'reviews', 'receptionist', 'deal', 'voice-report', 'contact-health', 'booking', 'intake', 'missed-call', 'privacy', 'admin', 'board', 'closer']) assert.ok(!existsSync(path.join(target, page)), page);
    // Each way it could go wrong is caught.
    cpSync('dist/deal', path.join(target, 'deal'), { recursive: true });
    assert.match(clientBuildProblems(target).join('\n'), /deal\/index\.html is not part of Easy Street/);
    rmSync(path.join(target, 'deal'), { recursive: true });
    writeFileSync(path.join(target, 'owner/extra.html'), '<p>Made by Legacy AI</p><script src="/site.js"></script>');
    assert.equal(clientBuildProblems(target).length, 2);
  } finally { rmSync(target, { recursive: true, force: true }); }
});

test('every scheduled or public address on a client\'s copy is Easy Street\'s own; the website\'s are closed', () => {
  const closed = ['board', 'blog', 'closer', 'concierge', 'concierge/catalog', 'inquiries', 'visitor', 'receptionist', 'receptionist-session', 'voice-report', 'voice-report-pdf', 'frontdesk/missed-call', 'flipspeak/access'];
  for (const route of closed) assert.match(readFileSync(`api/${route}.js`, 'utf8'), /fetch: ownSiteOnly\(/, route);
  // The scheduled jobs all belong to the workspace, and each needs this copy's own secret.
  const { crons } = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.match(readFileSync('api/book.js', 'utf8'), /whereBookingIsOpen\(/);
  for (const { path: at } of crons) assert.match(at, /^\/api\/(owner|frontdesk)\//);
});

test('Book Online and the texting terms agree about whether a client takes bookings here', async () => {
  const open = whereBookingIsOpen(async () => new Response('book'), { TENANT_SLUG: 'fixture', CUSTOMER_BOOKING: 'on' }), own = whereBookingIsOpen(async () => new Response('book'), {}), closed = whereBookingIsOpen(async () => new Response('book'), { TENANT_SLUG: 'fixture' });
  assert.deepEqual([(await open()).status, (await own()).status, (await closed()).status], [200, 200, 404]);
  assert.match(renderTextingTerms({ name: 'Fixture Plumbing' }), /Book Online page/);
  assert.doesNotMatch(renderTextingTerms({ name: 'Fixture Plumbing', booking: false }), /href="\/book\/"|Back to booking/);
});
