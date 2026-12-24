// Addresses that used to be answered here and are now answered somewhere else. The website
// holds none of what was behind them. There are three kinds, and anything not listed here is
// answered by the website itself, so nothing new can slip through:
//
//   a customer's link     the website's own plain page, always. It asks nobody and passes
//                         nothing on. A customer never sees or reaches the office, not even
//                         behind this website (Douglas Talley, December 24 2026).
//   his own bookmark      his browser is sent to the new address.
//   a service's call      the phone line, the card company, the mail service and the FlipSpeak
//                         app cannot follow a new address by themselves, so their calls are
//                         carried over until each one has it.
//
//   OFFICE_URL    everything but the console, for example https://office.example.com
//   CONSOLE_URL   /admin, its api, and the FlipSpeak app's question
//
// scripts/website-only.mjs tries this file in every build and stops it if a customer's link,
// or anything else not listed, is passed on.
const CONSOLE = /^\/(admin(\/|$)|api\/(admin|flipspeak)\/)/;
const MOVED = /^\/((admin|owner)(\/|$)|api\/(admin|owner|frontdesk|assistant|stripe|flipspeak)\/|api\/receptionist-agent(\/|$))/;
const HIS_OWN = /^\/((admin|owner)(\/|$)|api\/(admin|owner)\/|api\/frontdesk\/(blog-post|contact-audit|content|dispatch|followups|invoices|jobs|monitor|owner|prospects|revenue|review-response|subscriptions|testimonials|upsells)$)/;
const SERVICE = /^\/api\/(receptionist-agent(\/|$)|frontdesk\/(booking|competitors-watch|import-contacts|intake|message|owner|reply|sms|tenants|texting)$|assistant\/notify$|stripe\/webhook$|flipspeak\/access$)/;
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

const PHONE = '<a href="tel:+18124123454">812-412-3454</a>';
const TEXT = {
  404: ['This page has moved', `There is no page at this address. For help with a quote, an invoice or an appointment, call ${PHONE}.`],
  409: ['This page has moved', 'Nothing was saved. Open it again from your bookmark.'],
  410: ['This link has ended', `Reply to the email it came in, or call ${PHONE}, and we’ll send it to you again.`],
  503: ['This page has moved', `Its new address is not ready yet. For help with a quote, an invoice or an appointment, call ${PHONE}.`],
};
const page = status => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${TEXT[status][0]} | Legacy AI</title><link rel="stylesheet" href="/fonts/inter.css"><style>body{margin:0;background:#f7f5ef;color:#182721;font:18px/1.6 Inter,system-ui,sans-serif}main{max-width:560px;margin:0 auto;padding:18vh 24px}h1{font-size:30px;line-height:1.2;margin:0 0 14px}a{color:#244337}</style></head><body><main><h1>${TEXT[status][0]}</h1><p>${TEXT[status][1]}</p><p><a href="/">Go to the Legacy AI website</a></p></main></body></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' } });
const say = (status, error) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

export function createMovedLinks({ env = process.env, fetcher = fetch, log = entry => console.info(JSON.stringify(entry)) } = {}) {
  return async request => {
    const { path, search } = oldAddress(request.url);
    if (!MOVED.test(path) || path.includes('//') || /[\\%]/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path)) return page(404);
    const read = request.method === 'GET' || request.method === 'HEAD';
    const sendOn = read && HIS_OWN.test(path);
    // Every service posts, except that the phone line may also read its own address, with its password.
    const carry = SERVICE.test(path) && (request.method === 'POST' || request.method === 'GET' && path.startsWith('/api/receptionist-agent') && request.headers.has('authorization'));
    // Everything else is a customer's link, a form on an old page, or an address nobody uses.
    if (!sendOn && !carry) {
      log({ event: 'old_link_ended', path: path.slice(0, 80), method: request.method });
      if (/\bjson\b/i.test(request.headers.get('content-type') || '')) return say(410, 'This address has ended.');
      return HIS_OWN.test(path) ? page(409) : page(410);
    }
    const base = target(CONSOLE.test(path) ? env.CONSOLE_URL : env.OFFICE_URL);
    if (!base || base === new URL(request.url).origin) return sendOn && !path.startsWith('/api/admin') ? page(503) : say(503, 'This address has moved and its new address is not set yet.');
    const to = `${base}${path}${search}`;
    if (sendOn) return new Response(null, { status: 307, headers: { Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
    // A service's call goes over byte for byte, with the proof of who sent it.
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
      return new Response([204, 304].includes(answer.status) ? null : answer.body, { status: answer.status, headers: back });
    } catch (error) {
      log({ event: 'moved_call_failed', path, name: String(error?.name || 'Error').slice(0, 40) });
      return say(502, 'The new address did not answer. Please try again.');
    }
  };
}
