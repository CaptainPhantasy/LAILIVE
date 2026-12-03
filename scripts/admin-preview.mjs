// Local, signed-in preview of the platform console with test data, for screenshots and
// journey checks. Nothing here touches a real database, a real sign-in or real mail:
//   - the database is in-memory PGlite, seeded with labelled test companies;
//   - the session secret is random per run, so its cookies work nowhere else;
//   - mail is captured and printed, never sent.
// The real console page, CSS and API handlers are served unchanged.
//   node scripts/admin-preview.mjs [port]      (binds 127.0.0.1 only)
//   open http://127.0.0.1:<port>/__preview/sign-in   (owner) or ?as=other (non-owner)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createAdminAuth, createAdminStatusHandler, createAdminTenantsHandler } from '../lib/platform-admin.js';
import { createAdminFlipspeakHandler, hashCode } from '../lib/flipspeak-access.js';
import { createPaymentSettingsHandler } from '../lib/payment-settings.js';
import { createAdminHealthHandler } from '../lib/platform-health.js';
import { createValueReport, createAdminValueReportHandler } from '../lib/value-report.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_COOKIE } from '../lib/owner-login.js';

const port = Number(process.argv[2] || 4387);
const root = path.resolve('dist');
const env = { RECEPTIONIST_SESSION_SECRET: randomBytes(24).toString('hex'), TENANT_SLUG: 'legacy-ai', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
const pg = new PGlite(); const db = drizzle(pg); const getDb = () => db;
const sent = [];
const requireAdmin = createAdminAuth({ env });

async function seed() {
  const tenants = createAdminTenantsHandler({ getDb, requireAdmin: async () => ({}), env });
  const base = { owner: { notificationEmails: [], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, readiness: { record: false, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } };
  const companies = [
    { slug: 'legacy-ai', status: 'ready', company: { name: 'Legacy AI', domain: 'legacyai.space', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'owner@example.test', notificationEmails: ['owner@example.test'], mobile: '+18125550100' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: 'Monday to Friday, 8am to 5pm Indiana time' }, services: { enabled: ['receptionist', 'personal_assistant', 'calendar_booking', 'invoicing_assistant', 'media_content'] }, plan: { mode: 'bundle_six', perServiceCents: 10000, bundleCents: 49999 } },
    { slug: 'precision-sewer', status: 'provisioning', company: { name: 'Precision Sewer Inspection', domain: '', logoUrl: '', brandColor: '#1f4e79', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'psi-owner@example.test', notificationEmails: [], mobile: '' }, services: { enabled: ['receptionist', 'invoicing_assistant'] }, readiness: { ...base.readiness, record: true, notes: 'Test data for the console preview.' } },
    { slug: 'simple-man', status: 'ready', company: { name: 'Simple Man Plumbing', domain: 'simplemanplumbing.tech', logoUrl: '', brandColor: '#b5651d', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'dave@example.test', notificationEmails: ['dave@example.test'], mobile: '+18125550101' }, receptionist: { name: 'Darla', enabled: false, greeting: '', hours: '' }, services: { enabled: ['receptionist', 'calendar_booking', 'invoicing_assistant'] } },
    { slug: 'example-archived', status: 'ready', company: { name: 'Riverbend Heating (test)', domain: 'example.test', logoUrl: '', brandColor: '#5a3e85', timezone: 'America/Chicago' }, owner: { signInEmail: 'riverbend@example.test', notificationEmails: [], mobile: '' }, services: { enabled: ['receptionist'] } },
  ];
  for (const company of companies) {
    const record = { ...base, ...company, owner: { ...base.owner, ...company.owner }, receptionist: { ...base.receptionist, ...company.receptionist }, readiness: { ...base.readiness, ...company.readiness }, plan: { ...base.plan, ...company.plan } };
    const response = await tenants(new Request('http://preview/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'create', record }) }));
    if (!response.ok) throw new Error(`seed ${company.slug}: ${await response.text()}`);
  }
  await tenants(new Request('http://preview/api/admin/tenants', { method: 'POST', body: JSON.stringify({ action: 'archive', slug: 'example-archived' }) }));
  await pg.query(`INSERT INTO flipspeak_access(slug, code_hash, enabled, issued_at, last_used_at) VALUES ('simple-man', $1, true, now() - interval '9 days', now() - interval '2 hours')`, [hashCode('TEST-CODE-0001')]);
  // Monitoring: the newest result of each check, one failing with an open incident.
  await pg.query(`CREATE TABLE legacy_monitor_checks (id bigserial PRIMARY KEY, kind text NOT NULL, target text NOT NULL, ok boolean NOT NULL, detail text NOT NULL DEFAULT '', latency_ms integer, created_at timestamptz NOT NULL DEFAULT now())`);
  await pg.query(`CREATE TABLE legacy_monitor_incidents (id uuid PRIMARY KEY, kind text NOT NULL, target text NOT NULL, detail text NOT NULL, opened_at timestamptz NOT NULL, recovered_at timestamptz)`);
  await pg.query(`INSERT INTO legacy_monitor_checks(kind,target,ok,detail,created_at) VALUES
    ('http','https://legacyai.space/',true,'status 200',now() - interval '19 minutes'),
    ('http','https://legacyai.space/owner/',true,'status 200',now() - interval '19 minutes'),
    ('tls','legacyai.space',true,'61 days left',now() - interval '19 minutes'),
    ('service','Email sending (Resend)',true,'legacyai.space verified',now() - interval '19 minutes'),
    ('service','Phone line +18125550199 (SignalWire)',false,'+18125550199 has no call handler, so calls go unanswered.',now() - interval '19 minutes'),
    ('service','AI credits (Vercel AI Gateway)',true,'$41.20 left',now() - interval '19 minutes')`);
  await pg.query(`INSERT INTO legacy_monitor_incidents VALUES ('11111111-1111-4111-8111-111111111111','service','Phone line +18125550199 (SignalWire)','no call handler',now() - interval '3 hours',NULL)`);
  await pg.query(`CREATE TABLE legacy_assistant_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, channel text NOT NULL, visitor_name text NOT NULL DEFAULT '', contact text NOT NULL DEFAULT '', question text NOT NULL DEFAULT '', summary text NOT NULL DEFAULT '', conversation_id text NOT NULL DEFAULT '', emailed boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`);
  await pg.query(`INSERT INTO legacy_assistant_events(kind,channel,summary,conversation_id,emailed,created_at) SELECT 'contact_request','phone','Test call.', 'test-' || g, g % 3 <> 0, date_trunc('month', now()) - interval '1 month' + ((g * 23) || ' hours')::interval FROM generate_series(1, 31) g`);
}

const handlers = {
  '/api/admin/login': createAdminStatusHandler({ env }),
  '/api/admin/tenants': createAdminTenantsHandler({ getDb, requireAdmin, env }),
  '/api/admin/flipspeak': createAdminFlipspeakHandler({ getDb, requireAdmin }),
  '/api/admin/payments': createPaymentSettingsHandler({ getDb, requireAuth: requireAdmin, actor: 'admin', env }),
  '/api/admin/health': createAdminHealthHandler({ getDb, requireAdmin }),
  '/api/admin/value-report': createAdminValueReportHandler({ requireAdmin, report: createValueReport({ getDb, env, mail: async message => { sent.push(message); console.log(`[mail captured, not sent] ${message.subject}`); return true; } }) }),
};
const cookie = (value, maxAge) => `${OWNER_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
let bundle;
const banner = '<div style="position:fixed;left:8px;bottom:8px;z-index:99;font:600 11px/1 Inter,system-ui,sans-serif;letter-spacing:.06em;padding:6px 8px;border-radius:3px;background:#7a4d12;color:#fff;pointer-events:none">LOCAL PREVIEW · TEST DATA</div>';

async function respond(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === '/__preview/sign-in') {
    const subject = url.searchParams.get('as') === 'other' ? 'tenant:simple-man' : 'owner';
    const token = signOwnerToken({ subject, scope: 'owner-workspace', exp: Date.now() + 8 * 3600000 }, env.RECEPTIONIST_SESSION_SECRET);
    res.writeHead(302, { 'Set-Cookie': cookie(token, 8 * 3600), Location: '/admin/' }); res.end(); return;
  }
  if (url.pathname === '/__preview/mail') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(sent.map(({ html, ...rest }) => rest))); return; }
  if (url.pathname === '/api/owner/login' && req.method === 'DELETE') { res.writeHead(200, { 'Set-Cookie': cookie('', 0), 'Content-Type': 'application/json' }); res.end('{"ok":true}'); return; }
  const handler = handlers[url.pathname];
  if (handler) {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const request = new Request(url, { method: req.method, headers: req.headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: Buffer.concat(chunks) }) });
    const response = await handler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer())); return;
  }
  if (url.pathname === '/admin/app.js') {
    bundle ||= (await build({ entryPoints: ['src/admin/app.js'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022' })).outputFiles[0].contents;
    res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(bundle); return;
  }
  let file = path.join(root, decodeURIComponent(url.pathname));
  if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  if (file.endsWith(path.join('admin', 'index.html'))) { res.writeHead(200, { 'Content-Type': type }); res.end(fs.readFileSync(file, 'utf8').replace('</body>', `${banner}</body>`)); return; }
  res.writeHead(200, { 'Content-Type': type }); fs.createReadStream(file).pipe(res);
}

await seed();
http.createServer((req, res) => respond(req, res).catch(error => { console.error(error); res.writeHead(500); res.end('Preview error.'); }))
  .listen(port, '127.0.0.1', () => console.log(`Console preview with test data: http://127.0.0.1:${port}/__preview/sign-in`));
