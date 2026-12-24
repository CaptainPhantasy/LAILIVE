import { audienceFor } from '../../lib/administrator-door.js';
import { answer, fail, json, readChange } from './http.js';
import { clientBySlug } from './clients.js';
import { ensureStore, logEvent } from './store.js';

// Talking to one client's install. The console holds no key to it: for each question the
// host signs a short-lived identity token made out to that one client at that one address.
const TIMEOUT_MS = 6000;
const MAX_BYTES = 200_000;

async function readCapped(response) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const parts = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); throw new Error('The answer was too large.'); }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

export function createInstallCaller({ identityToken, fetcher = fetch }) {
  return async function call(client, path, { method = 'GET', body } = {}) {
    if (!client.address) throw fail(409, `${client.company.name} has no install yet. Add its address once it is set up.`);
    const token = await identityToken(audienceFor(client.slug, new URL(client.address).host));
    let response, data;
    try {
      response = await fetcher(`${client.address}${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      data = JSON.parse(await readCapped(response));
    } catch { data = null; }
    const name = client.company.name;
    if (!response) throw fail(502, `${name}'s install did not answer. It may be down, or the address may be wrong.`);
    if (response.status === 404) throw fail(502, `${name}'s install does not let this console in yet. Its console settings are missing, or it runs an older version.`);
    if (response.status === 401) throw fail(502, `${name}'s install refused this console. Check that its short name and address match the ones saved here.`);
    if (!response.ok || !data || typeof data !== 'object') throw fail(502, `${name}'s install could not do that just now. Try again in a minute.`);
    return data;
  };
}

const text = (value, max = 200) => String(value ?? '').slice(0, max);
const time = value => { const at = new Date(value); return value && !Number.isNaN(at.getTime()) ? at.toISOString() : null; };
// Only these fields are passed on, whatever an install sends, so a broken or hostile
// install cannot put anything else on this page.
export function cleanStatus(data) {
  const list = value => (Array.isArray(value) ? value.slice(0, 50) : []);
  const checks = list(data.checks).map(row => ({ kind: text(row?.kind, 40), target: text(row?.target), ok: row?.ok === true, detail: text(row?.detail, 300), at: time(row?.at) }));
  return {
    running: { version: text(data.running?.version, 30), commit: text(data.running?.commit, 40), environment: text(data.running?.environment, 20) },
    companyDetails: text(data.companyDetails, 20),
    checks, failing: checks.filter(row => !row.ok).length,
    incidents: list(data.incidents).map(row => ({ kind: text(row?.kind, 40), target: text(row?.target), detail: text(row?.detail, 300), since: time(row?.since) })),
    lastRun: time(data.lastRun),
  };
}

/** GET ?client=short-name: asks that install how it is, right now. Nothing is stored here. */
export function createHealthHandler({ getDb, requireAdministrator, call }) {
  return answer('The health check', async request => {
    await requireAdministrator(request);
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET' });
    await ensureStore(getDb());
    const client = await clientBySlug(getDb(), new URL(request.url).searchParams.get('client'));
    if (!client) throw fail(404, 'That client is no longer in the list. Reload the console.');
    const data = await call(client, '/api/administrator/status');
    if (data.slug !== client.slug) throw fail(502, `The install at that address says it is "${text(data.slug, 40)}", not "${client.slug}". Check the address.`);
    return json(cleanStatus(data));
  });
}

/** POST {slug, reason, confirm}: a fresh passkey touch, then a one-time pass from that install. */
export function createOpenHandler({ getDb, requireAdministrator, confirm, call, env = process.env }) {
  return answer('Opening the client', async request => {
    const current = await requireAdministrator(request);
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    const body = await readChange(request, env);
    const client = await clientBySlug(getDb(), body.slug);
    if (!client) throw fail(404, 'That client is no longer in the list. Reload the console.');
    if (client.status === 'archived') throw fail(409, 'This client is archived. Restore it first.');
    await confirm(body, `open:${client.slug}`, current);
    const pass = await call(client, '/api/administrator/visit', { method: 'POST', body: { reason: text(body.reason) } });
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(pass.code || ''))) throw fail(502, `${client.company.name}'s install gave an answer this console does not understand. It may run an older version.`);
    await logEvent(getDb(), 'client_opened', client.company.name);
    return json({ enter: `${client.address}/api/administrator/enter`, code: pass.code });
  });
}
