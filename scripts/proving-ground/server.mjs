// The proving ground: a local, signed-in copy of the whole legacyai.space application
// with labelled test data, for working through every owner surface the way the owner
// would, without touching production.
//
//   npm run proving-ground            (http://127.0.0.1:4390, loopback only)
//
// What is real: every page in dist/, both app bundles, every api/**/*.js function and
// all of lib/, loaded unchanged and routed the way vercel.json routes them.
// What is swapped, at the edges only:
//   - the `pg` package, for an in-memory PGlite (pg-shim.mjs), so the real database
//     module and the real SQL run against a database that vanishes on exit;
//   - the outside network (outside.mjs): mail is captured, other services answer
//     "not connected in proving ground", nothing leaves the machine, whether the
//     code used fetch or a native socket or DNS lookup;
//   - secrets: random per run, so a cookie or link minted here works nowhere else.
// See PROVING-GROUND.md.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, scryptSync } from 'node:crypto';
import { apiRoutes, matchApi, headersFor, cronPaths, staticFile } from './routes.mjs';
import { createOutside, PUBLIC_ORIGIN, OWNER_WEBHOOK, AI_REFUSAL } from './outside.mjs';
import { provingPage, badge, mailFrame } from './page.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const shim = pathToFileURL(path.join(here, 'pg-shim.mjs')).href;

// Settings that would let application code reach a real account. They are removed
// before any application module loads, whatever the shell that started this had set.
const SCRUBBED = ['DATABASE_URL', 'RESEND_API_KEY', 'RESEND_FROM', 'OWNER_NOTIFY_WEBHOOK_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'SIGNALWIRE_API_TOKEN', 'SIGNALWIRE_PROJECT_ID', 'SIGNALWIRE_SPACE_HOST', 'SIGNALWIRE_SIGNING_KEY', 'SIGNALWIRE_RECEPTIONIST_ADDRESS_ID', 'RECEPTIONIST_SIGNALWIRE_ENABLED', 'HOSTINGER_MAIL_API_TOKEN', 'HOSTINGER_MAIL_WEBHOOK_SECRET', 'OWNER_INTAKE_MAILBOX_ID', 'ELEVENLABS_API_KEY', 'ELEVENLABS_AGENT_ID', 'ZAPIER_MCP_URL', 'BOOKING_ZAPIER_MCP_URL', 'MISSED_CALL_WEBHOOK_URL', 'VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'VERCEL_OIDC_TOKEN', 'NEON_AUTH_BASE_URL', 'FRONTDESK_OWNER_PIN_HASH', 'FRONTDESK_PIN_SETUP_HASH', 'PAYMENT_CREDENTIALS_KEY', 'PLATFORM_ADMIN_SUBJECTS', 'MONITOR_SITE', 'VALUE_REPORT_TEST_TO', 'FRONTDESK_CUSTOMER_SMS_ENABLED', 'FRONTDESK_VTEXT_ENABLED', 'DARLA_LIVE_AGENT_ENABLED', 'MISSED_CALL_DEMO_ENABLED', 'CONSOLE_PROJECT_ID', 'CONSOLE_ISSUER', 'CONSOLE_ORIGIN', 'CONSOLE_SETUP_CODE', 'VERCEL_PROJECT_PRODUCTION_URL'];
const secret = () => randomBytes(24).toString('hex');
// Not a credential: an unsigned token in the shape the AI SDK expects, used only when no
// AI key was supplied. It lets each AI route get as far as its Gateway request, which
// outside.mjs refuses and logs, so the person sees the "not connected" notice on the
// page instead of that route's own "missing configuration" error.
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const notConnectedToken = () => `${part({ alg: 'none' })}.${part({ sub: 'proving-ground-not-connected', exp: Math.floor(Date.now() / 1000) + 10 * 365 * 86400 })}.proving-ground`;

// `settings` are applied after the scrub: with-console.mjs uses them to name a made-up company.
export async function start({ port = 4390, log = console.log, seed = true, settings = {}, answers = null } = {}) {
  for (const name of SCRUBBED) delete process.env[name];
  for (const name of Object.keys(process.env)) if (/_SECRET$/.test(name)) delete process.env[name];
  const secrets = { session: secret(), webhook: secret(), cron: secret(), mailWebhook: secret() };
  Object.assign(process.env, {
    DATABASE_URL: 'postgres://proving-ground.invalid/in-memory',
    RECEPTIONIST_SESSION_SECRET: secrets.session,
    RECEPTIONIST_WEBHOOK_SECRET: secrets.webhook,
    CRON_SECRET: secrets.cron,
    HOSTINGER_MAIL_WEBHOOK_SECRET: secrets.mailWebhook,
    TENANT_SLUG: 'legacy-ai',
    FRONTDESK_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    // Not a key: it only makes the mailer take its Resend path, which outside.mjs captures.
    RESEND_API_KEY: 'proving-ground-capture-only',
    OWNER_NOTIFY_WEBHOOK_URL: OWNER_WEBHOOK,
    // The hourly monitor checks this copy, not the production site.
    MONITOR_SITE: PUBLIC_ORIGIN,
    ...settings,
  });
  const aiConnected = Boolean(process.env.AI_GATEWAY_API_KEY);
  if (!aiConnected) process.env.VERCEL_OIDC_TOKEN = notConnectedToken();
  registerHooks({ resolve: (specifier, context, next) => specifier === 'pg' ? { url: shim, shortCircuit: true } : next(specifier, context) });

  const server = http.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const localOrigin = `http://127.0.0.1:${server.address().port}`;
  const outside = createOutside({ localOrigin, log, answers });
  globalThis.fetch = outside.fetch;
  const unguard = outside.guard();
  // Vercel keeps a function alive for work handed to waitUntil(); so does this.
  const background = new Set();
  globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: promise => { background.add(promise); Promise.resolve(promise).catch(error => log(`[background work failed] ${error?.message || error}`)).finally(() => background.delete(promise)); } }) };

  const config = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const routes = apiRoutes(root);
  const dist = path.join(root, 'dist');
  const { build } = await import('esbuild');
  // The same bundles build-vercel.mjs writes into the deployment.
  const bundles = {};
  for (const [served, entry] of [['/owner/app.js', 'src/owner/app.js'], ['/admin/app.js', 'src/admin/app.js'], ['/company/app.js', 'src/company/app.js'], ['/receptionist/signalwire-browser.js', 'dist/receptionist/signalwire-browser.js']]) {
    bundles[served] = Buffer.from((await build({ entryPoints: [path.join(root, entry)], bundle: true, minify: true, write: false, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'silent' })).outputFiles[0].contents);
  }
  const loaded = new Map();
  const load = file => { if (!loaded.has(file)) loaded.set(file, import(pathToFileURL(file).href)); return loaded.get(file); };
  const toPublic = value => String(value).split(localOrigin).join(PUBLIC_ORIGIN);
  const toLocal = value => String(value).split(PUBLIC_ORIGIN).join(localOrigin);

  // One application request, as the deployment would see it: a public https URL,
  // the function chosen by file path, a web Request in and a web Response out.
  async function dispatch({ method = 'GET', target, headers = {}, body }) {
    const url = new URL(target, PUBLIC_ORIGIN);
    const route = matchApi(routes, url.pathname);
    if (!route) return null;
    const requestHeaders = new Headers(headers);
    requestHeaders.set('host', new URL(PUBLIC_ORIGIN).host);
    requestHeaders.set('x-forwarded-proto', 'https');
    if (!requestHeaders.has('x-forwarded-for')) requestHeaders.set('x-forwarded-for', '127.0.0.1');
    for (const name of ['origin', 'referer']) if (requestHeaders.has(name)) requestHeaders.set(name, toPublic(requestHeaders.get(name)));
    const hasBody = !['GET', 'HEAD'].includes(method) && body !== undefined && body !== null;
    const request = new Request(url, { method, headers: requestHeaders, ...(hasBody ? { body, duplex: 'half' } : {}) });
    const module = await load(route.file);
    const entry = module.default;
    if (typeof entry?.fetch === 'function') return entry.fetch(request);
    if (typeof module[method] === 'function') return module[method](request);
    if (typeof entry === 'function') {
      if (entry.length < 2) return entry(request);
      throw new Error(`${path.relative(root, route.file)} exports a Node (req, res) handler, which the proving ground does not route yet.`);
    }
    return new Response('Method Not Allowed', { status: 405 });
  }
  const withSecret = (as, headers = {}) => ({ ...headers, ...(as === 'cron' ? { authorization: `Bearer ${secrets.cron}` } : as === 'frontdesk' ? { 'x-frontdesk-secret': secrets.webhook } : as === 'mail-webhook' ? { authorization: `Bearer ${secrets.mailWebhook}` } : {}) });
  const cronRuns = [];
  async function runCron(target) {
    const allowed = cronPaths(config);
    const pathname = new URL(target, PUBLIC_ORIGIN).pathname;
    if (!allowed.includes(pathname)) return { status: 400, body: `Not a scheduled path. Scheduled paths: ${allowed.join(', ')}` };
    const before = outside.mail.length;
    // Vercel Cron calls with GET and the CRON_SECRET bearer token.
    const response = await dispatch({ method: 'GET', target, headers: withSecret('cron') });
    const run = { at: new Date().toISOString(), target, status: response.status, body: toLocal(await response.text()).slice(0, 4000), mail: outside.mail.slice(before).map(message => message.id) };
    cronRuns.unshift(run); cronRuns.length = Math.min(cronRuns.length, 40);
    return run;
  }

  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.pdf': 'application/pdf', '.ico': 'image/x-icon' };
  const readBody = async req => { const chunks = []; for await (const chunk of req) chunks.push(chunk); return Buffer.concat(chunks); };
  const send = (res, status, headers, body) => { res.writeHead(status, headers); res.end(body); };
  const sendJson = (res, value, status = 200) => send(res, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(value, null, 1));
  const textual = type => /^(text\/|application\/(json|xml|javascript|[a-z.+-]*\+json|[a-z.+-]*\+xml))/i.test(type || '');

  async function proving(req, res, url) {
    const sub = url.pathname.replace(/^\/__proving\/?/, '');
    if (sub === '' && req.method === 'GET') return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, provingPage({ mail: outside.mail, calls: outside.calls, crons: cronPaths(config), cronRuns, toLocal, ai: aiConnected }));
    if (sub === 'mail' && req.method === 'GET') return sendJson(res, outside.mail.map(({ html, attachments, ...rest }) => ({ ...rest, text: toLocal(rest.text), hasHtml: Boolean(html), html: `/__proving/mail/${rest.id}/html`, attachments: attachments.map((file, index) => ({ filename: file.filename, url: `/__proving/mail/${rest.id}/attachment/${index}` })) })));
    if (sub === 'outside' && req.method === 'GET') { const after = Number(url.searchParams.get('after') || 0); return sendJson(res, { last: outside.calls.at(-1)?.n || 0, calls: outside.calls.filter(call => call.n > after) }); }
    const mailMatch = sub.match(/^mail\/(\d+)\/(html|attachment\/(\d+))$/);
    if (mailMatch && req.method === 'GET') {
      const message = outside.mail[Number(mailMatch[1]) - 1];
      if (!message) return send(res, 404, { 'Content-Type': 'text/plain' }, 'No such captured mail.');
      if (mailMatch[2] === 'html') return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src * data:; style-src 'unsafe-inline'; font-src *", 'Cache-Control': 'no-store' }, mailFrame(toLocal(message.html || `<pre>${message.text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`)));
      const file = message.attachments[Number(mailMatch[3])];
      if (!file) return send(res, 404, { 'Content-Type': 'text/plain' }, 'No such attachment.');
      const name = String(file.filename).replace(/[^\w.-]+/g, '-');
      if (file.content) return send(res, 200, { 'Content-Type': TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream', 'Content-Disposition': `inline; filename="${name}"` }, Buffer.from(file.content, 'base64'));
      // The mail service would fetch this address and attach the file; here the same
      // address is fetched from this server when a person opens the attachment.
      const response = await outside.fetch(file.path);
      const bytes = Buffer.from(await response.arrayBuffer());
      return send(res, response.ok ? 200 : 502, { 'Content-Type': response.headers.get('content-type') || 'application/octet-stream', 'Content-Disposition': `inline; filename="${name}"`, 'Cache-Control': 'no-store' }, bytes);
    }
    if (sub === 'cron' && req.method === 'POST') {
      const form = new URLSearchParams((await readBody(req)).toString('utf8'));
      const query = String(form.get('query') || '').replace(/^\?/, '');
      const run = await runCron(`${form.get('path') || ''}${query ? `?${query}` : ''}`);
      if ((req.headers.accept || '').includes('application/json')) return sendJson(res, run, run.status === 400 ? 400 : 200);
      return send(res, 303, { Location: '/__proving/#scheduled' }, '');
    }
    // For the other readiness lanes: call an application route with a server-held
    // secret (cron bearer, front desk secret, mail webhook bearer) without ever
    // showing the secret to the caller.
    if (sub === 'call' && req.method === 'POST') {
      let input; try { input = JSON.parse((await readBody(req)).toString('utf8')); } catch { return sendJson(res, { error: 'JSON body required: { path, method, as, headers, body }.' }, 400); }
      const body = input.body === undefined ? undefined : typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
      const headers = withSecret(input.as, { ...(body !== undefined && typeof input.body !== 'string' ? { 'content-type': 'application/json' } : {}), ...(input.headers || {}) });
      const before = outside.mail.length;
      const response = await dispatch({ method: String(input.method || (body === undefined ? 'GET' : 'POST')).toUpperCase(), target: String(input.path || ''), headers, body });
      if (!response) return sendJson(res, { error: 'No application route matches that path.' }, 404);
      return sendJson(res, { status: response.status, headers: Object.fromEntries(response.headers), body: toLocal(await response.text()), mail: outside.mail.slice(before).map(message => message.id) });
    }
    return send(res, 404, { 'Content-Type': 'text/plain' }, 'Not a proving ground page.');
  }

  async function respond(req, res) {
    const url = new URL(req.url, localOrigin);
    if (url.pathname === '/__proving' || url.pathname.startsWith('/__proving/')) return proving(req, res, url);
    const extra = headersFor(config, url.pathname);
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
      const response = await dispatch({ method: req.method, target: `${url.pathname}${url.search}`, headers: Object.fromEntries(Object.entries(req.headers).filter(([name]) => !['connection', 'content-length', 'transfer-encoding', 'keep-alive'].includes(name)).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])), body });
      if (!response) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }, 'The page could not be found\n\nNOT_FOUND\n');
      const headers = {};
      for (const [name, value] of response.headers) if (!['set-cookie', 'content-length', 'content-encoding', 'transfer-encoding'].includes(name)) headers[name] = name === 'location' ? toLocal(value) : value;
      const cookies = response.headers.getSetCookie?.() || [];
      let bytes = Buffer.from(await response.arrayBuffer());
      const type = response.headers.get('content-type') || '';
      if (textual(type) && bytes.length) {
        let text = toLocal(bytes.toString('utf8'));
        if (/^text\/html/i.test(type)) text = badge(text);
        bytes = Buffer.from(text, 'utf8');
      }
      return send(res, response.status, { ...extra, ...headers, ...(cookies.length ? { 'Set-Cookie': cookies } : {}) }, req.method === 'HEAD' ? undefined : bytes);
    }
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, { 'Content-Type': 'text/plain', ...extra }, 'Method Not Allowed');
    if (bundles[url.pathname]) return send(res, 200, { 'Content-Type': TYPES['.js'], ...extra }, bundles[url.pathname]);
    // build-vercel.mjs leaves design.css out of the deployment.
    const file = url.pathname === '/design.css' ? null : staticFile(dist, url.pathname);
    if (!file) return send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }, 'The page could not be found\n\nNOT_FOUND\n');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    if (type.startsWith('text/html')) return send(res, 200, { 'Content-Type': type, ...extra }, badge(fs.readFileSync(file, 'utf8')));
    res.writeHead(200, { 'Content-Type': type, ...extra });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
  // One connection per request. Node's server drops an unused kept-alive connection after
  // five seconds; a caller on the same busy machine (a test, a lane's script) that reused
  // it just then got "read ECONNRESET". On loopback a fresh connection costs nothing.
  server.on('request', (req, res) => res.setHeader('Connection', 'close'));
  server.on('request', (req, res) => respond(req, res).catch(error => { log(`[proving ground error] ${req.method} ${req.url}: ${error?.stack || error}`); if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Proving ground error. See the server terminal.'); }));

  const { pglite } = await import(shim);
  for (const file of fs.readdirSync(path.join(root, 'migrations')).filter(name => name.endsWith('.sql')).sort()) await pglite.exec(fs.readFileSync(path.join(root, 'migrations', file), 'utf8'));
  // The owner's sign-in, set the way lib/owner-login.js stores it ("salt:scrypt hex").
  const password = `${randomBytes(9).toString('base64url')}-test`;
  const salt = randomBytes(16).toString('hex');
  await pglite.exec('CREATE TABLE IF NOT EXISTS legacy_owner_login (id text PRIMARY KEY, password_hash text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())');
  await pglite.query('INSERT INTO legacy_owner_login (id, password_hash) VALUES ($1, $2)', ['owner', `${salt}:${scryptSync(password, salt, 32).toString('hex')}`]);
  let seeded = null;
  if (seed) {
    const { seedTestData } = await import('./seed.mjs');
    seeded = await seedTestData({ dispatch, withSecret, pglite, log, password });
    for (const message of outside.mail) message.seed = true;
  }
  const idle = async () => { while (background.size) await Promise.allSettled([...background]); };
  const close = async () => { await idle(); await new Promise(resolve => server.close(resolve)); server.closeAllConnections?.(); unguard(); };
  return { server, origin: localOrigin, password, outside, dispatch, withSecret, runCron, pglite, seeded, idle, close, aiConnected, AI_REFUSAL };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ground = await start({ port: Number(process.argv[2] || process.env.PROVING_GROUND_PORT || 4390) });
  console.log('');
  console.log('Proving ground is up. Test data only; nothing here reaches production or a real inbox.');
  console.log(`  Owner workspace   ${ground.origin}/owner/`);
  console.log(`  Company details   ${ground.origin}/company/`);
  console.log(`  Platform console  ${ground.origin}/admin/`);
  console.log(`  Captured mail     ${ground.origin}/__proving/`);
  console.log(`  Test owner password (this run only): ${ground.password}`);
  console.log(`  AI: ${ground.aiConnected ? 'connected through AI_GATEWAY_API_KEY from this shell' : `not connected. AI actions answer "${AI_REFUSAL}".`}`);
  console.log('');
}
