import { readBounded } from '../../lib/owner-login.js';
import { consoleOrigin } from './settings.js';

export const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, extra });

export function readCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const at = part.indexOf('=');
    if (at !== -1 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** A change must come from the console's own page. Browsers always say where a POST came from. */
export function fromConsolePage(request, env = process.env) {
  if (request.method === 'GET') return;
  const origin = consoleOrigin(env);
  if (!origin) throw fail(503, 'The console does not know its own address yet.');
  if (request.headers.get('origin') !== origin) throw fail(403, 'That request did not come from the console page.');
}

/** The change itself: from the right page, JSON, a sane size. */
export async function readChange(request, env, limit = 40000) {
  fromConsolePage(request, env);
  if (!String(request.headers.get('content-type') || '').startsWith('application/json')) throw fail(415, 'JSON required.');
  const raw = await readBounded(request, limit);
  if (raw === null) throw fail(413, 'Too large.');
  let body; try { body = JSON.parse(raw || '{}'); } catch { throw fail(400, 'Bad request.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Bad request.');
  return body;
}

/** Runs a handler and turns a failure into one plain sentence. Details go to the log only. */
export const answer = (what, run) => async request => {
  try { return await run(request); }
  catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    if (status === 500) console.error(JSON.stringify({ event: 'console_failed', what, error: String(error?.message || error).slice(0, 200) }));
    return json({ error: status === 500 ? `${what} did not go through. Nothing was changed. Try again in a minute.` : error.message, ...(error?.extra || {}) }, status);
  }
};
