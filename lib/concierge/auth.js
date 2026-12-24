import { createRemoteJWKSet, jwtVerify } from 'jose';
import { HttpError } from './contracts.js';
import { authBase, ownerEmail } from './config.js';
import { ownerSession } from '../owner-login.js';
import { doorSettings, visitIsOpen } from '../administrator-visits.js';

// An administrator's session is only as good as its visit: once the owner ends it, the hour
// is up, or the door's settings are cleared, the next request is refused.
async function administratorVisitOpen(session, env) {
  if (!doorSettings(env).open) return false;
  const { getDb } = await import('./database.js');
  return visitIsOpen(getDb(), session.visit);
}

export function createOwnerAuth({ baseURL = authBase, email = ownerEmail, keys, env = process.env, visitOpen = administratorVisitOpen } = {}) {
  const base = baseURL.replace(/\/$/, '');
  // Neon signs iss/aud with the origin; its JWKS stays under the full auth path.
  const origin = base ? new URL(base).origin : '';
  const keySet = base ? keys || createRemoteJWKSet(new URL(`${base}/.well-known/jwks.json`), { timeoutDuration: 5000 }) : null;
  return async request => {
    // The signed cookie from /api/owner/login opens the workspace on its own. The Neon token
    // below stays supported so an existing session keeps working, but nothing here depends on
    // it: the door no longer needs Google to be reachable.
    const session = ownerSession(request, env.RECEPTIONIST_SESSION_SECRET);
    if (session?.subject === 'administrator') {
      let open;
      try { open = await visitOpen(session, env); } catch { throw new HttpError(503, 'Your visit could not be checked just now. Try again in a minute.'); }
      if (!open) throw new HttpError(401, 'This administrator visit has ended. Open the company again from the console.');
      return { subject: 'administrator', email, visit: session.visit };
    }
    if (session) return { subject: session.subject || 'owner', email };
    const token = request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/)?.[1];
    if (!token || !keySet) throw new HttpError(401, 'Sign in to the owner workspace.');
    let payload;
    try { ({ payload } = await jwtVerify(token, keySet, { issuer: origin, audience: origin, algorithms: ['RS256', 'ES256', 'EdDSA'], requiredClaims: ['sub', 'exp', 'iat'] })); }
    catch { throw new HttpError(401, 'Your owner session could not be verified. Sign in again.'); }
    const verified = payload.emailVerified === true || payload.email_verified === true;
    if (typeof payload.sub !== 'string' || !payload.sub.trim() || !verified || typeof payload.email !== 'string' || payload.email.toLowerCase() !== email.toLowerCase()) throw new HttpError(403, 'This account is not authorized for the owner workspace.');
    return { subject: payload.sub, email: payload.email };
  };
}
