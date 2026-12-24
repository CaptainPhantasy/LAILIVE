// The console's own address. Passkeys and every "is this request from our own page" check
// hang on it, so it comes from the host's settings and never from the request.
export function consoleOrigin(env = process.env) {
  const own = String(env.CONSOLE_ORIGIN || '').trim().replace(/\/+$/, '');
  const value = own || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '');
  try {
    const url = new URL(value);
    const local = url.protocol === 'http:' && url.hostname === 'localhost' && !env.VERCEL;
    return url.origin === value && (url.protocol === 'https:' || local) ? url.origin : '';
  } catch { return ''; }
}
export const passkeyDomain = env => { const origin = consoleOrigin(env); return origin ? new URL(origin).hostname : ''; };
