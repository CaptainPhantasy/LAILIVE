import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { answer, fail, json, readChange, readCookie } from './http.js';
import { ensureStore, logEvent } from './store.js';
import { consoleOrigin, passkeyDomain } from './settings.js';

// The administrator's sign-in. Passkeys only: there is no password to guess, reuse or steal.
//
//   First time     a set-up phrase he made up and typed into the host's settings
//                  (CONSOLE_SETUP_CODE) allows one passkey to be added. Each phrase works once.
//   Every day      Face ID, Touch ID or a security key such as a YubiKey, whichever has been
//                  added. One passkey is enough; a second is a spare he can add any day. The
//                  session lasts 12 hours, is kept here, and can be ended from any other one.
//   Lost devices   a one-time recovery code, or a new set-up phrase in the host's settings.
//                  Either one only allows a new passkey to be added.
//   Opening a client, and changing how sign-in works, ask for the passkey again.
export const COOKIE = '__Host-easy-street-console';
export const SESSION_MS = 12 * 3600_000;
const ENROL_MS = 10 * 60_000;
const CHALLENGE_MS = 5 * 60_000;
// Wrong set-up phrases allowed in an hour: from one address, and from everywhere together.
const MAX_ATTEMPTS = 10, MAX_ATTEMPTS_ANYWHERE = 200;
const MIN_PHRASE = 16;
const RECOVERY_CODES = 8;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const same = (a, b) => { const [x, y] = [hash(a), hash(b)].map(value => Buffer.from(value)); return timingSafeEqual(x, y); };
const normalize = code => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const stamp = ms => new Date(ms).toISOString();
const cookie = (value, seconds) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${seconds}`;
const newRecoveryCode = () => { const raw = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''); return raw.match(/.{4}/g).join('-'); };
const cleanName = value => String(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, 60);

export function createSignIn({ getDb, env = process.env, now = Date.now, webauthn }) {
  const db = () => getDb();
  const phrase = () => String(env.CONSOLE_SETUP_CODE || '').trim();
  const phraseHash = () => hash(`setup:${phrase()}`);

  // ---------- Sessions ----------
  async function startSession(kind, setupHash = null) {
    const token = randomBytes(32).toString('base64url');
    const ms = kind === 'full' ? SESSION_MS : ENROL_MS;
    await db().execute(sql`DELETE FROM console_sessions WHERE expires_at < ${stamp(now())}::timestamptz`);
    await db().execute(sql`INSERT INTO console_sessions(id_hash,kind,setup_hash,created_at,expires_at) VALUES (${hash(token)},${kind},${setupHash},${stamp(now())}::timestamptz,${stamp(now() + ms)}::timestamptz)`);
    return cookie(token, ms / 1000);
  }
  async function session(request) {
    const token = readCookie(request, COOKIE);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    await ensureStore(db());
    const row = (await db().execute(sql`SELECT id_hash, kind, setup_hash, expires_at FROM console_sessions WHERE id_hash=${hash(token)} AND expires_at > ${stamp(now())}::timestamptz`)).rows[0];
    return row ? { hash: row.id_hash, kind: row.kind, setupHash: row.setup_hash, expiresAt: new Date(row.expires_at).toISOString() } : null;
  }
  /** Every console page and service except sign-in itself goes through this. */
  async function requireAdministrator(request) {
    const current = await session(request);
    if (current?.kind !== 'full') throw fail(401, 'Sign in to the console.');
    return current;
  }

  // ---------- Guess limits: the set-up phrase is the one thing here a person made up ----------
  async function reserveAttempt(request) {
    const from = hash(`from:${(request.headers.get('x-forwarded-for') || '').split(',')[0].trim()}`);
    const id = await db().transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(867530902)`);
      await tx.execute(sql`DELETE FROM console_attempts WHERE at < ${stamp(now() - 3600_000)}::timestamptz`);
      return (await tx.execute(sql`INSERT INTO console_attempts(at,from_hash) SELECT ${stamp(now())}::timestamptz, ${from} WHERE (SELECT count(*) FROM console_attempts WHERE from_hash=${from}) < ${MAX_ATTEMPTS} AND (SELECT count(*) FROM console_attempts) < ${MAX_ATTEMPTS_ANYWHERE} RETURNING id`)).rows[0]?.id ?? null;
    });
    if (id === null) throw fail(429, 'Too many tries. Wait an hour, then try again.');
    return id;
  }
  const releaseAttempt = id => db().execute(sql`DELETE FROM console_attempts WHERE id=${id}`);

  // ---------- Challenges: each passkey touch answers one question, once ----------
  async function ask(purpose, sessionHash, challenge) {
    const id = randomUUID();
    await db().execute(sql`DELETE FROM console_challenges WHERE expires_at < ${stamp(now())}::timestamptz`);
    await db().execute(sql`INSERT INTO console_challenges(id,challenge,purpose,session_hash,expires_at) VALUES (${id}::uuid,${challenge},${purpose},${sessionHash},${stamp(now() + CHALLENGE_MS)}::timestamptz)`);
    return id;
  }
  async function spend(id, purpose, sessionHash) {
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
    return (await db().execute(sql`DELETE FROM console_challenges WHERE id=${id}::uuid AND purpose=${purpose} AND session_hash=${sessionHash} AND expires_at > ${stamp(now())}::timestamptz RETURNING challenge`)).rows[0]?.challenge || null;
  }
  const relying = () => ({ expectedOrigin: consoleOrigin(env), expectedRPID: passkeyDomain(env) });

  async function touchOptions(purpose, sessionHash) {
    const keys = (await db().execute(sql`SELECT id, transports FROM console_passkeys`)).rows;
    if (!keys.length) throw fail(409, 'No passkey has been added yet.');
    const options = await webauthn.generateAuthenticationOptions({ rpID: passkeyDomain(env), userVerification: 'required', allowCredentials: sessionHash ? keys.map(key => ({ id: key.id, transports: key.transports || [] })) : [] });
    return { id: await ask(purpose, sessionHash, options.challenge), options };
  }
  /** Checks one passkey touch for one purpose. A touch given for one thing never counts for another. */
  async function checkTouch({ id, response } = {}, purpose, sessionHash) {
    const refused = () => fail(403, 'That passkey was not accepted. Try again.');
    const challenge = await spend(id, purpose, sessionHash);
    if (!challenge) throw fail(403, 'That took too long or was already used. Try again.');
    const key = (await db().execute(sql`SELECT id, public_key, counter, transports FROM console_passkeys WHERE id=${String(response?.id || '')}`)).rows[0];
    if (!key) throw refused();
    let result;
    try {
      result = await webauthn.verifyAuthenticationResponse({ response, expectedChallenge: challenge, ...relying(), requireUserVerification: true, credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.public_key, 'base64url')), counter: Number(key.counter), transports: key.transports || [] } });
    } catch { throw refused(); }
    if (!result.verified) throw refused();
    await db().execute(sql`UPDATE console_passkeys SET counter=${result.authenticationInfo.newCounter}, last_used_at=${stamp(now())}::timestamptz WHERE id=${key.id}`);
  }
  const confirm = (body, purpose, current) => checkTouch(body?.confirm, purpose, current.hash);

  async function replaceRecoveryCodes() {
    const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
    await db().transaction(async tx => {
      await tx.execute(sql`DELETE FROM console_recovery_codes`);
      for (const code of codes) await tx.execute(sql`INSERT INTO console_recovery_codes(code_hash) VALUES (${hash(normalize(code))})`);
    });
    return codes;
  }

  async function overview(current) {
    const [passkeys, codes, usedPhrase] = await Promise.all([
      db().execute(sql`SELECT id, name, synced, created_at, last_used_at FROM console_passkeys ORDER BY created_at`),
      db().execute(sql`SELECT count(*)::int AS n FROM console_recovery_codes WHERE used_at IS NULL`),
      phrase() ? db().execute(sql`SELECT 1 AS yes FROM console_setup_phrases WHERE phrase_hash=${phraseHash()}`) : { rows: [{}] },
    ]);
    const base = { signedIn: current?.kind === 'full', adding: current?.kind === 'enrol', setUp: passkeys.rows.length > 0, phraseReady: phrase().length >= MIN_PHRASE && !usedPhrase.rows.length, phraseTooShort: phrase().length > 0 && phrase().length < MIN_PHRASE };
    if (current?.kind !== 'full') return base;
    const events = (await db().execute(sql`SELECT at, kind, detail FROM console_events ORDER BY id DESC LIMIT 20`)).rows;
    const others = (await db().execute(sql`SELECT count(*)::int AS n FROM console_sessions WHERE kind='full' AND id_hash <> ${current.hash} AND expires_at > ${stamp(now())}::timestamptz`)).rows[0].n;
    return { ...base, expiresAt: current.expiresAt, otherSessions: Number(others), recoveryCodesLeft: Number(codes.rows[0].n), passkeys: passkeys.rows.map(key => ({ id: key.id, name: key.name, synced: key.synced, addedAt: new Date(key.created_at).toISOString(), lastUsedAt: key.last_used_at ? new Date(key.last_used_at).toISOString() : null })), events: events.map(event => ({ at: new Date(event.at).toISOString(), kind: event.kind, detail: event.detail })) };
  }

  const actions = {
    async 'sign-in-options'() { return json(await touchOptions('sign-in', '')); },
    async 'sign-in'(body) {
      await checkTouch(body, 'sign-in', '');
      await logEvent(db(), 'signed_in');
      return json({ ok: true }, 200, { 'Set-Cookie': await startSession('full') });
    },
    // Neither of these signs anyone in. Each only allows a passkey to be added in the next ten minutes.
    async 'use-setup-phrase'(body, current, request) {
      if (phrase().length < MIN_PHRASE) throw fail(409, `No set-up phrase is ready. Put one of at least ${MIN_PHRASE} characters in the hosting settings as CONSOLE_SETUP_CODE first.`);
      const attempt = await reserveAttempt(request);
      if (!same(String(body.phrase || '').trim(), phrase())) throw fail(403, 'That is not the set-up phrase.');
      if ((await db().execute(sql`SELECT 1 AS yes FROM console_setup_phrases WHERE phrase_hash=${phraseHash()}`)).rows.length) throw fail(409, 'That set-up phrase has already been used. Put a new one in the hosting settings to add a passkey this way again.');
      await releaseAttempt(attempt);
      return json({ ok: true }, 200, { 'Set-Cookie': await startSession('enrol', phraseHash()) });
    },
    async 'use-recovery-code'(body) {
      const used = (await db().execute(sql`UPDATE console_recovery_codes SET used_at=${stamp(now())}::timestamptz WHERE code_hash=${hash(normalize(body.code))} AND used_at IS NULL RETURNING code_hash`)).rows[0];
      // No limit on tries: sixteen random characters cannot be guessed, and a limit would let a
      // stranger lock him out by typing wrong ones.
      if (!used) throw fail(403, 'That recovery code is not right, or it was already used.');
      await logEvent(db(), 'recovery_code_used');
      return json({ ok: true }, 200, { 'Set-Cookie': await startSession('enrol') });
    },
    async 'add-passkey-options'(body, current) {
      if (!current) throw fail(401, 'Sign in to the console.');
      if (current.kind === 'full') await confirm(body, 'add-passkey', current);
      const keys = (await db().execute(sql`SELECT id, transports FROM console_passkeys`)).rows;
      const options = await webauthn.generateRegistrationOptions({ rpName: 'Easy Street console', rpID: passkeyDomain(env), userID: new Uint8Array(Buffer.from('easy-street-administrator')), userName: 'Easy Street administrator', userDisplayName: 'Easy Street administrator', attestationType: 'none', ...(body.securityKey === true ? { preferredAuthenticatorType: 'securityKey' } : {}), excludeCredentials: keys.map(key => ({ id: key.id, transports: key.transports || [] })), authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
      return json({ id: await ask('enrol', current.hash, options.challenge), options });
    },
    async 'add-passkey'(body, current) {
      if (!current) throw fail(401, 'Sign in to the console.');
      const challenge = await spend(body.id, 'enrol', current.hash);
      if (!challenge) throw fail(403, 'That took too long or was already used. Try again.');
      let result;
      try { result = await webauthn.verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge, ...relying(), requireUserVerification: true }); } catch { result = null; }
      if (!result?.verified) throw fail(400, 'That passkey could not be added. Try again.');
      const { credential, credentialBackedUp } = result.registrationInfo;
      // The set-up phrase is spent in the same step that stores the passkey it allowed, so two
      // people holding it cannot both get in.
      await db().transaction(async tx => {
        // One recovery code or phrase allows one passkey: taking the session away comes first, so a second answer finds none.
        if (current.kind === 'enrol' && !(await tx.execute(sql`DELETE FROM console_sessions WHERE id_hash=${current.hash} RETURNING id_hash`)).rows.length) throw fail(409, 'A passkey was already added with that code.');
        if (current.setupHash && !(await tx.execute(sql`INSERT INTO console_setup_phrases(phrase_hash) VALUES (${current.setupHash}) ON CONFLICT DO NOTHING RETURNING phrase_hash`)).rows.length) throw fail(409, 'That set-up phrase has already been used.');
        await tx.execute(sql`INSERT INTO console_passkeys(id,public_key,counter,transports,name,synced) VALUES (${credential.id},${Buffer.from(credential.publicKey).toString('base64url')},${credential.counter},${JSON.stringify(credential.transports || [])}::jsonb,${cleanName(body.name) || 'Passkey'},${Boolean(credentialBackedUp)})`);
      });
      await logEvent(db(), 'passkey_added', cleanName(body.name) || 'Passkey');
      const left = Number((await db().execute(sql`SELECT count(*)::int AS n FROM console_recovery_codes WHERE used_at IS NULL`)).rows[0].n);
      const recoveryCodes = left ? null : await replaceRecoveryCodes();
      return json({ ok: true, recoveryCodes }, 200, current.kind === 'enrol' ? { 'Set-Cookie': await startSession('full') } : {});
    },
    async 'touch-options'(body, current) {
      if (current?.kind !== 'full') throw fail(401, 'Sign in to the console.');
      const purpose = String(body.purpose || '');
      if (!/^(add-passkey|remove-passkey|new-recovery-codes|(?:open|address):[a-z0-9-]{2,40})$/.test(purpose)) throw fail(400, 'Bad request.');
      return json(await touchOptions(purpose, current.hash));
    },
    async 'remove-passkey'(body, current) {
      if (current?.kind !== 'full') throw fail(401, 'Sign in to the console.');
      await confirm(body, 'remove-passkey', current);
      const removed = (await db().execute(sql`DELETE FROM console_passkeys WHERE id=${String(body.passkey || '')} AND (SELECT count(*) FROM console_passkeys) > 1 RETURNING name`)).rows[0];
      if (!removed) throw fail(409, 'That is the only passkey left. Add another one before removing it.');
      // Whoever holds the removed device is signed out too.
      await db().execute(sql`DELETE FROM console_sessions WHERE id_hash <> ${current.hash}`);
      await logEvent(db(), 'passkey_removed', removed.name);
      return json({ ok: true });
    },
    async 'new-recovery-codes'(body, current) {
      if (current?.kind !== 'full') throw fail(401, 'Sign in to the console.');
      await confirm(body, 'new-recovery-codes', current);
      const recoveryCodes = await replaceRecoveryCodes();
      await logEvent(db(), 'recovery_codes_replaced');
      return json({ ok: true, recoveryCodes });
    },
    async 'sign-out'(body, current) {
      if (current) await db().execute(sql`DELETE FROM console_sessions WHERE id_hash=${current.hash}`);
      return json({ ok: true }, 200, { 'Set-Cookie': cookie('', 0) });
    },
    async 'sign-out-others'(body, current) {
      if (current?.kind !== 'full') throw fail(401, 'Sign in to the console.');
      await db().execute(sql`DELETE FROM console_sessions WHERE id_hash <> ${current.hash}`);
      await logEvent(db(), 'other_sessions_ended');
      return json({ ok: true });
    },
  };

  const handler = answer('Sign-in', async request => {
    await ensureStore(db());
    const current = await session(request);
    if (request.method === 'GET') return json(await overview(current));
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET, POST' });
    const body = await readChange(request, env);
    const run = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
    if (!run) throw fail(400, 'Reload the console: this page is out of date.');
    return run(body, current, request);
  });

  return { handler, requireAdministrator, confirm };
}
