// Links that used to be answered here and are now answered at another address: the owner's
// sign-in, documents and payment links already sent to customers, booking changes, and the
// addresses that the phone line, the card company and the mail service call. The website
// holds none of that. It only passes people and calls on, to the two addresses below, and
// says so plainly while an address is not set.
//
// The owner's own links send his browser on. A link that a customer holds is answered here:
// the page is fetched and shown at this website's address, because a customer never sees or
// is sent to the office's address (Douglas Talley, December 24 2026).
//   OFFICE_URL    everything but the console, for example https://office.example.com
//   CONSOLE_URL   /admin, its api, and the FlipSpeak app's question
const CONSOLE = /^\/(admin(\/|$)|api\/(admin|flipspeak)\/)/;
const MOVED = /^\/((admin|owner)(\/|$)|api\/(admin|owner|frontdesk|assistant|stripe|flipspeak)\/|api\/receptionist-agent(\/|$))/;
const CUSTOMER = /^\/api\/frontdesk\//;
const DROP = ['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port'];
const MAX_BODY = 4500000;

function target(value) {
  try {
    const url = new URL(String(value || '').trim());
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : '';
  } catch { return ''; }
}
// vercel.json hands the old path over as ?moved=/owner/... beside the link's own query.
export function oldAddress(requestUrl) {
  const url = new URL(requestUrl), named = url.searchParams.get('moved');
  if (named === null) return { path: url.pathname, search: url.search };
  const kept = url.search.slice(1).split('&').filter(part => part && !/^moved(=|$)/.test(part));
  return { path: named.startsWith('/') ? named : `/${named}`, search: kept.length ? `?${kept.join('&')}` : '' };
}

const sentence = { 404: 'There is no page at this address.', 503: 'Its new address is not ready yet.', 502: 'It did not open just now. Please try again in a few minutes.' };
const page = (status, title = status === 502 ? 'This page did not open' : 'This page has moved') => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Legacy AI</title><link rel="stylesheet" href="/fonts/inter.css"><style>body{margin:0;background:#f7f5ef;color:#182721;font:18px/1.6 Inter,system-ui,sans-serif}main{max-width:560px;margin:0 auto;padding:18vh 24px}h1{font-size:30px;line-height:1.2;margin:0 0 14px}a{color:#244337}</style></head><body><main><h1>${title}</h1><p>${sentence[status]} For help with a quote, an invoice or an appointment, call <a href="tel:+18124123454">812-412-3454</a>.</p><p><a href="/">Go to the Legacy AI website</a></p></main></body></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
const say = (status, error) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

export function createMovedLinks({ env = process.env, fetcher = fetch, log = entry => console.info(JSON.stringify(entry)) } = {}) {
  return async request => {
    const { path, search } = oldAddress(request.url);
    if (!MOVED.test(path) || path.includes('//') || path.includes('\\') || /(^|\/)\.\.?(\/|$)/.test(path)) return page(404);
    const base = target(CONSOLE.test(path) ? env.CONSOLE_URL : env.OFFICE_URL);
    const read = request.method === 'GET' || request.method === 'HEAD';
    if (!base || base === new URL(request.url).origin) return read && !path.startsWith('/api/admin') ? page(503) : say(503, 'This address has moved and its new address is not set yet.');
    const to = `${base}${path}${search}`;
    // The owner's browser is sent on, and sees the new address from then on.
    if (read && !CUSTOMER.test(path)) return new Response(null, { status: 307, headers: { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
    // The phone line, the card company and the mail service do not follow a redirect, so
    // their calls are carried over, byte for byte, with the proof of who sent them. So is
    // everything a customer opens or presses.
    if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return say(413, 'Too large.');
    const headers = new Headers(request.headers);
    for (const name of DROP) headers.delete(name);
    for (const name of [...headers.keys()]) if (name.startsWith('x-vercel-')) headers.delete(name);
    try {
      const body = read ? new ArrayBuffer(0) : await request.arrayBuffer();
      if (body.byteLength > MAX_BODY) return say(413, 'Too large.');
      const answer = await fetcher(to, { method: request.method, headers, body: body.byteLength ? body : undefined, redirect: 'manual', signal: AbortSignal.timeout(55000) });
      const back = new Headers(answer.headers);
      for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) back.delete(name);
      // A step to another page of the same office stays at this website's address too.
      const next = back.get('location');
      if (next?.startsWith(`${base}/`)) back.set('location', next.slice(base.length));
      if (read) back.set('X-Robots-Tag', 'noindex, nofollow');
      return new Response([204, 304].includes(answer.status) ? null : answer.body, { status: answer.status, headers: back });
    } catch (error) {
      log({ event: 'moved_link_failed', path, name: String(error?.name || 'Error').slice(0, 40) });
      return read ? page(502) : say(502, 'The new address did not answer. Please try again.');
    }
  };
}
