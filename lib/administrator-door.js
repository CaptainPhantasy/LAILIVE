import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { activeSlug, loadCompanyRecord } from './company-record.js';
import { doorSettings, ensureVisits, endVisit } from './administrator-visits.js';
import { signOwnerToken } from './owner-documents-core.js';
import { OWNER_COOKIE, ownerSession, readBounded } from './owner-login.js';
import { readInstallChecks } from './platform-health.js';
import { versionInfo } from './version.js';

// The administrator's door into this one install.
//
// The platform console is a separate install at its own address. It holds no key to this
// one. When the administrator presses Open there, the console's server asks this install
// for a pass, proving who it is with a short-lived identity token its host signs for it
// (Vercel OIDC). The token names this company at this address as the only place it is
// good for, so nobody who receives it can use it on another company's install.
//
//   1. POST /api/administrator/visit   (console server, identity token)
//      writes the visit first, then answers with a one-time code. No record, no code.
//   2. POST /api/administrator/enter   (the administrator's browser, code in the form body)
//      spends the code and starts a one-hour session marked "administrator".
//   3. The owner reads every visit on /company/ and can end one that is still open.
//
// The door is closed until both CONSOLE_PROJECT_ID and CONSOLE_ISSUER are set. Clearing
// either one closes it again at once, for new visits and for one already under way.

export const PASS_MS = 60_000;
export const VISIT_MS = 60 * 60_000;
// What a token must be made out to: this company, at this address. With the address in it, a
// token sent to a mistyped or hostile address is refused by the real install.
export const audienceFor = (slug, host) => `easy-street:${slug}:${String(host || '').toLowerCase()}`;
export function installHosts(env = process.env) {
  const hosts = [];
  try { if (env.FRONTDESK_PUBLIC_ORIGIN) hosts.push(new URL(env.FRONTDESK_PUBLIC_ORIGIN).host); } catch { /* a bad setting names no address */ }
  if (env.VERCEL_PROJECT_PRODUCTION_URL) hosts.push(String(env.VERCEL_PROJECT_PRODUCTION_URL).trim());
  return [...new Set(hosts.map(host => host.toLowerCase()))];
}

const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const fail = (status, message) => Object.assign(new Error(message), { status });
const hash = value => createHash('sha256').update(String(value)).digest('hex');
const iso = value => value ? new Date(value).toISOString() : null;

// Who is asking: only the console's own production deployment, and only with a token made
// out to this company's install.
export function createConsoleVerifier({ env = process.env, jwks } = {}) {
  let keys = jwks, from = '';
  return async request => {
    const { open, projectId, issuer } = doorSettings(env);
    if (!open) throw fail(404, 'Not found.');
    if (!jwks && from !== issuer) { keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), { timeoutDuration: 5000 }); from = issuer; }
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get('authorization') || '')?.[1];
    if (!token) throw fail(401, 'Not allowed.');
    const audience = installHosts(env).map(host => audienceFor(activeSlug(env), host));
    if (!audience.length) throw fail(503, 'This install does not know its own address yet.');
    let payload;
    try { ({ payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'iat'], maxTokenAge: '2h' })); }
    catch { throw fail(401, 'Not allowed.'); }
    // A token made out to several audiences could be replayed elsewhere, so only one is accepted.
    if (Array.isArray(payload.aud) && payload.aud.length !== 1) throw fail(401, 'Not allowed.');
    if (payload.project_id !== projectId || payload.environment !== 'production') throw fail(401, 'Not allowed.');
    return payload;
  };
}

/** POST {reason?}: records the visit, then returns a code that opens it once within a minute. */
export function createVisitHandler({ getDb, verifyConsole, now = Date.now } = {}) {
  return async request => {
    try {
      await verifyConsole(request);
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
      const raw = await readBounded(request, 2000);
      if (raw === null) return json({ error: 'Too large.' }, 413);
      let body; try { body = JSON.parse(raw || '{}'); } catch { return json({ error: 'Bad request.' }, 400); }
      const reason = String(typeof body?.reason === 'string' ? body.reason : '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const db = getDb();
      await ensureVisits(db);
      const code = randomBytes(32).toString('base64url');
      const at = now();
      const saved = (await db.execute(sql`INSERT INTO legacy_administrator_visits(id,reason,code_hash,code_expires_at,asked_at) VALUES (${randomUUID()}::uuid,${reason},${hash(code)},${new Date(at + PASS_MS).toISOString()}::timestamptz,${new Date(at).toISOString()}::timestamptz) RETURNING id`)).rows[0];
      if (!saved) throw new Error('The visit was not recorded.');
      return json({ code, enter: '/api/administrator/enter', expiresAt: new Date(at + PASS_MS).toISOString() });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 503;
      if (status === 503) console.error(JSON.stringify({ event: 'administrator_visit_not_recorded', error: String(error?.message || error).slice(0, 200) }));
      return json({ error: status === 503 ? 'The visit could not be recorded, so nothing was opened. Try again in a minute.' : error.message }, status);
    }
  };
}

const plainPage = (title, text, status) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{margin:0;background:#f7f5ef;color:#182721;font:400 1rem/1.55 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}main{max-width:34rem;padding:24px}h1{font-size:1.5rem;line-height:1.2;margin:0 0 12px}p{margin:0}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`, {
  status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" },
});

/** The administrator's browser posts the code here as a form field; it never travels in an address. */
export function createEnterHandler({ getDb, env = process.env, now = Date.now } = {}) {
  return async request => {
    if (!doorSettings(env).open) return plainPage('Page not found', 'There is nothing at this address.', 404);
    if (request.method !== 'POST') return plainPage('Open this company from the console', 'This address only accepts a fresh pass from the console. Go back to the console and press Open.', 405);
    try {
      if (!String(request.headers.get('content-type') || '').startsWith('application/x-www-form-urlencoded')) return plainPage('That pass could not be read', 'Go back to the console and press Open again.', 415);
      const raw = await readBounded(request, 2000);
      const code = raw === null ? '' : new URLSearchParams(raw).get('code') || '';
      if (String(env.RECEPTIONIST_SESSION_SECRET || '').length < 24) return plainPage('Sign-in is not set up here', 'This company\'s install has no session setting yet, so nobody can sign in to it.', 503);
      const db = getDb();
      await ensureVisits(db);
      const at = now(), ends = at + VISIT_MS;
      // One statement spends the code: a second try, a late one or a made-up one finds no row.
      const visit = /^[A-Za-z0-9_-]{43}$/.test(code) ? (await db.execute(sql`UPDATE legacy_administrator_visits SET entered_at=${new Date(at).toISOString()}::timestamptz, ends_at=${new Date(ends).toISOString()}::timestamptz, code_hash=NULL WHERE code_hash=${hash(code)} AND entered_at IS NULL AND ended_at IS NULL AND code_expires_at > ${new Date(at).toISOString()}::timestamptz RETURNING id`)).rows[0] : null;
      if (!visit) return plainPage('That pass is no longer good', 'A pass works once and lasts one minute. Go back to the console and press Open again.', 403);
      const token = signOwnerToken({ subject: 'administrator', scope: 'owner-workspace', visit: visit.id, exp: ends }, env.RECEPTIONIST_SESSION_SECRET);
      return new Response(null, { status: 303, headers: {
        Location: '/owner/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
        'Set-Cookie': `${OWNER_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${VISIT_MS / 1000}`,
      } });
    } catch (error) {
      console.error(JSON.stringify({ event: 'administrator_enter_failed', error: String(error?.message || error).slice(0, 200) }));
      return plainPage('This company could not be opened', 'Nothing was changed. Go back to the console and press Open again in a minute.', 503);
    }
  };
}

/** The console's question "is this install well?": version and checks. No customer, no count, no amount. */
export function createInstallStatusHandler({ getDb, verifyConsole, env = process.env, now = Date.now } = {}) {
  return async request => {
    try {
      await verifyConsole(request);
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET' });
      const [health, record] = await Promise.all([readInstallChecks(getDb(), now()), loadCompanyRecord({ getDb, env })]);
      return json({ slug: activeSlug(env), companyDetails: record.source === 'record' ? 'saved' : record.source === 'unverified' ? 'unreadable' : 'not saved', running: versionInfo(env), ...health });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 503;
      return json({ error: status === 503 ? 'This install could not read its own checks.' : error.message }, status);
    }
  };
}

const visitView = (row, now) => {
  const ends = row.ends_at ? new Date(row.ends_at).getTime() : null;
  const state = !row.entered_at ? 'not used' : row.ended_at ? 'ended' : ends > now ? 'open' : 'ended';
  return { id: row.id, reason: row.reason, askedAt: iso(row.asked_at), enteredAt: iso(row.entered_at), endedAt: iso(row.ended_at || (state === 'ended' ? row.ends_at : null)), endedBy: row.ended_by || (state === 'ended' ? 'time' : null), endsAt: iso(row.ends_at), state };
};

/** GET: the visits, newest first, for the owner or the administrator. POST {action:'end', id}: ends an open one. */
export function createVisitsHandler({ getDb, requireOwner, env = process.env, now = Date.now } = {}) {
  return async request => {
    try {
      const who = await requireOwner(request);
      const administrator = who.subject === 'administrator';
      const db = getDb();
      await ensureVisits(db);
      if (request.method === 'GET') {
        // A pass that was asked for a moment ago and not used yet is shown once it has run out.
        const rows = (await db.execute(sql`SELECT id, reason, asked_at, entered_at, ends_at, ended_at, ended_by FROM legacy_administrator_visits WHERE entered_at IS NOT NULL OR code_expires_at < ${new Date(now()).toISOString()}::timestamptz ORDER BY asked_at DESC LIMIT 100`)).rows;
        return json({ visits: rows.map(row => visitView(row, now())), viewer: administrator ? 'administrator' : 'owner', doorOpen: doorSettings(env).open });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, POST' });
      if (!String(request.headers.get('content-type') || '').startsWith('application/json')) return json({ error: 'JSON required.' }, 415);
      const raw = await readBounded(request, 1000);
      let body; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      if (body?.action !== 'end') return json({ error: 'Unknown action.' }, 400);
      if (administrator && ownerSession(request, env.RECEPTIONIST_SESSION_SECRET, now())?.visit !== body.id) return json({ error: 'You can only end your own visit.' }, 403);
      const ended = await endVisit(db, body.id, administrator ? 'administrator' : 'owner', now());
      return ended ? json({ ok: true }) : json({ error: 'That visit has already ended.' }, 409);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 500 ? 'The administrator visits could not be read. Try again in a minute.' : error.message }, status);
    }
  };
}
