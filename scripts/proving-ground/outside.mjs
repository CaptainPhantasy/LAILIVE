// The proving ground's edge of the world. Every outbound HTTP request the application
// makes goes through here instead of the network:
//   - mail (Resend, the Zapier owner webhook) is captured for a human to read, never sent;
//   - requests to the app's own public origin are answered by the local server;
//   - the AI Gateway is reached only when AI_GATEWAY_API_KEY is already in the environment;
//   - everything else (SignalWire, Stripe, Hostinger, Zapier, Pinecone, ElevenLabs, any
//     other host) gets a clear "not connected in proving ground" answer and a log line.
// Application code that skips fetch (node:tls, node:https, node:http2, node:dns) is held
// to the same edge by guard(): a connection or a name lookup for anything but this
// machine is refused before a socket opens, and logged beside the fetch calls.
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

export const PUBLIC_ORIGIN = 'https://proving-ground.invalid';
export const OWNER_WEBHOOK = 'https://hooks.proving-ground.invalid/owner-notify';
export const AI_REFUSAL = 'AI not connected in this proving ground';

const SERVICES = [
  [/(^|\.)resend\.com$/, 'Resend'],
  [/(^|\.)signalwire\.com$/, 'SignalWire'],
  [/(^|\.)stripe\.com$/, 'Stripe'],
  [/(^|\.)hostinger\.com$/, 'Hostinger'],
  [/(^|\.)zapier\.com$/, 'Zapier'],
  [/(^|\.)pinecone\.io$/, 'Pinecone'],
  [/(^|\.)elevenlabs\.io$/, 'ElevenLabs'],
  [/(^|\.)googleapis\.com$/, 'Google'],
  [/(^|\.)neon\.tech$/, 'Neon Auth'],
  [/(^|\.)vercel\.(com|sh)$/, 'Vercel'],
];
const AI_HOSTS = /(^|\.)ai-gateway\.vercel\.sh$|^gateway\.ai\.vercel\.(com|sh)$/;
const serviceName = host => SERVICES.find(([pattern]) => pattern.test(host))?.[1] || host;
const bare = host => String(host || 'localhost').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
const isLoopback = host => { const name = bare(host); return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || name === '::ffff:127.0.0.1' || /^127(\.\d{1,3}){3}$/.test(name) || name === '0.0.0.0' || name === '::'; };
const DNS_QUERIES = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'];

// `answers` lets a second local install stand in for one named address (with-console.mjs):
// it gets the address and the request, and returns a Response, or null to fall through.
export function createOutside({ realFetch = globalThis.fetch, localOrigin, env = process.env, log = console.log, answers = null } = {}) {
  const mail = [];
  const calls = [];
  const idempotent = new Map();
  let seq = 0;
  const note = entry => { const row = { n: ++seq, at: new Date().toISOString(), ...entry }; calls.push(row); if (calls.length > 2000) calls.shift(); log(`[outside] ${row.outcome}: ${row.service} ${row.method} ${row.url}`); return row; };
  const capture = message => { const row = { id: mail.length + 1, at: new Date().toISOString(), ...message }; mail.push(row); log(`[mail captured, not sent] to ${row.to.join(', ')} · ${row.subject}`); return row; };
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

  async function fetchStub(input, init = {}) {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = String(init.method || request?.method || 'GET').toUpperCase();
    const shown = `${url.origin}${url.pathname}`;
    const bodyText = async () => { const body = init.body ?? (request ? await request.clone().text() : ''); return typeof body === 'string' ? body : body ? await new Response(body).text() : ''; };
    const header = name => new Headers(init.headers || request?.headers || {}).get(name) || '';

    const local = answers ? await answers(url, { method, headers: init.headers || request?.headers || {}, body: ['GET', 'HEAD'].includes(method) ? undefined : await bodyText(), realFetch }) : null;
    if (local) { note({ service: 'local install', method, url: shown, outcome: 'answered locally' }); return local; }
    if (localOrigin && (url.origin === PUBLIC_ORIGIN || url.origin === new URL(localOrigin).origin)) {
      note({ service: 'this app', method, url: shown, outcome: 'answered locally' });
      return realFetch(`${localOrigin}${url.pathname}${url.search}`, { ...init, ...(request && !init.method ? { method: request.method, headers: request.headers, body: ['GET', 'HEAD'].includes(method) ? undefined : await bodyText() } : {}) });
    }
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails' && method === 'POST') {
      const raw = await bodyText();
      let payload; try { payload = JSON.parse(raw); } catch { return json({ name: 'validation_error', message: 'Invalid JSON.' }, 422); }
      const key = header('idempotency-key'), digest = createHash('sha256').update(raw).digest('hex');
      // Resend's rule: a repeated key with the same message answers as the first send did;
      // the same key on a different message is refused.
      if (key && idempotent.has(key)) {
        const first = idempotent.get(key);
        note({ service: 'Resend', method, url: shown, outcome: first.digest === digest ? 'duplicate mail suppressed by idempotency key' : 'refused: idempotency key reused for a different message' });
        return first.digest === digest ? json({ id: first.id }) : json({ name: 'invalid_idempotent_request', message: 'Same idempotency key used with a different request payload.' }, 409);
      }
      const row = capture({ via: 'Resend', from: payload.from || '', to: [].concat(payload.to || []), subject: payload.subject || '', text: payload.text || '', html: payload.html || '', replyTo: payload.reply_to || '', attachments: (payload.attachments || []).map(file => ({ filename: file.filename || 'attachment', ...(file.path ? { path: file.path } : {}), ...(file.content ? { content: file.content } : {}) })), idempotencyKey: key });
      const id = randomUUID();
      if (key) idempotent.set(key, { digest, id });
      note({ service: 'Resend', method, url: shown, outcome: `mail #${row.id} captured, not sent` });
      return json({ id });
    }
    if (`${url.origin}${url.pathname}` === OWNER_WEBHOOK && method === 'POST') {
      let payload = {}; try { payload = JSON.parse(await bodyText()); } catch { /* an unreadable hook body is still recorded */ }
      const row = capture({ via: 'Zapier owner webhook', from: '', to: String(payload.to || '').split(',').map(value => value.trim()).filter(Boolean), subject: payload.subject || '', text: payload.body || '', html: payload.html || '', replyTo: payload.replyTo || '', attachments: payload.attachment_url ? [{ filename: payload.attachment_name || 'attachment', path: payload.attachment_url }] : [], idempotencyKey: '' });
      note({ service: 'Zapier', method, url: shown, outcome: `mail #${row.id} captured, not sent` });
      return json({ status: 'success' });
    }
    if (AI_HOSTS.test(url.hostname)) {
      if (env.AI_GATEWAY_API_KEY) { note({ service: 'AI Gateway', method, url: shown, outcome: 'passed through (key supplied in the environment)' }); return realFetch(input, init); }
      note({ service: 'AI Gateway', method, url: shown, outcome: `blocked: ${AI_REFUSAL}`, ai: true });
      return json({ error: { message: AI_REFUSAL, type: 'proving_ground_not_connected' } }, 503);
    }
    const service = serviceName(url.hostname);
    const message = `${service} is not connected in proving ground`;
    note({ service, method, url: shown, outcome: `blocked: ${message}` });
    return json({ error: message, message, name: 'proving_ground_not_connected' }, 503);
  }

  // The same boundary for the transports fetch does not cover. Every TCP connection in
  // Node (tls, https, http, http2, and fetch itself) starts at net.Socket.connect, and
  // every name lookup at node:dns, so those two places are where it is enforced.
  // Allowed: this machine, and the AI Gateway when a key was supplied. Returns the undo.
  function guard() {
    const allowed = host => isLoopback(host) || Boolean(env.AI_GATEWAY_API_KEY && AI_HOSTS.test(bare(host)));
    const refusal = (host, method, url, code) => {
      const service = serviceName(bare(host));
      const message = `${service} is not connected in proving ground`;
      note({ service, method, url, outcome: `blocked: ${message}` });
      return Object.assign(new Error(message), { code, hostname: bare(host) });
    };
    const undo = [];
    const swap = (object, name, make) => { const original = object?.[name]; if (typeof original !== 'function') return; object[name] = make(original); undo.push(() => { object[name] = original; }); };

    swap(net.Socket.prototype, 'connect', original => function connect(...args) {
      // net.connect() hands over one pre-parsed array; callers pass (options), (port, host) or (path).
      const first = Array.isArray(args[0]) ? args[0][0] : args[0];
      const target = first && typeof first === 'object' ? first : typeof first === 'number' || /^\d+$/.test(String(first)) ? { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' } : { path: first };
      if (target.path || allowed(target.host)) return original.apply(this, args);
      const error = refusal(target.host, 'CONNECT', `tcp://${bare(target.host)}:${target.port}`, 'ECONNREFUSED');
      process.nextTick(() => this.destroy(error));
      return this;
    });
    // Both forms of each DNS call: callback (node:dns) and promise (node:dns/promises).
    const refuseLookup = (original, promised, method) => function lookup(host, ...rest) {
      if (typeof host !== 'string' || net.isIP(bare(host)) || allowed(host)) return original.call(this, host, ...rest);
      const error = refusal(host, 'DNS', `dns://${bare(host)}`, 'ENOTFOUND');
      if (promised) return Promise.reject(error);
      const callback = rest.at(-1);
      if (typeof callback === 'function') process.nextTick(callback, error);
      return {};
    };
    for (const [target, promised] of [[dns, false], [dns.promises, true], [dns.Resolver?.prototype, false], [dns.promises?.Resolver?.prototype, true]]) {
      for (const name of ['lookup', ...DNS_QUERIES]) swap(target, name, original => refuseLookup(original, promised, name));
    }
    // Modules that wrote `import { lookup } from 'node:dns/promises'` see the replacement too.
    syncBuiltinESMExports();
    return () => { while (undo.length) undo.pop()(); syncBuiltinESMExports(); };
  }
  return { fetch: fetchStub, mail, calls, guard };
}
