import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

// Payment credentials, added and tested by the owner or the platform admin in
// LAILIVE itself, with no developer step. The Stripe key and the webhook
// signing secret are stored encrypted (AES-256-GCM) under a key derived from
// the server secret LAILIVE already has; they are never sent back in full and
// never logged. The audit log holds only key endings, actions and outcomes.
const STRIPE_API = 'https://api.stripe.com/v1';
const STRIPE_VERSION = '2025-03-31.basil';
const WEBHOOK_EVENTS = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const KEY_PATTERN = /^(rk|sk)_(test|live)_[A-Za-z0-9]{10,250}$/;

// The encryption key: PAYMENT_CREDENTIALS_KEY when set, otherwise derived from
// RECEPTIONIST_SESSION_SECRET with a purpose label, so no new setting is needed.
function vaultKey(env) {
  const source = String(env.PAYMENT_CREDENTIALS_KEY || env.RECEPTIONIST_SESSION_SECRET || '');
  if (source.length < 24) throw Object.assign(new Error('The server secret is missing, so payment keys cannot be stored safely.'), { status: 503 });
  return Buffer.from(hkdfSync('sha256', source, 'lailive-payment-credentials', 'aes-256-gcm v1', 32));
}
export function seal(env, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKey(env), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}
export function unseal(env, sealed) {
  const [version, iv, tag, body] = String(sealed || '').split('.');
  if (version !== 'v1' || !iv || !tag || !body) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', vaultKey(env), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch { return null; }
}
export const keyHint = key => `${String(key).slice(0, 8)}…${String(key).slice(-4)}`;
const modeOf = key => (/_live_/.test(key) ? 'live' : 'test');

export async function ensurePaymentSettingsSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_payment_settings (provider text PRIMARY KEY, secret_sealed text, key_hint text, mode text, state text NOT NULL DEFAULT 'none', checks jsonb, tested_at timestamptz, webhook_id text, webhook_sealed text, enabled_at timestamptz, test_link_id text, test_paid_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), updated_by text)`));
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_payment_audit (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), actor text NOT NULL, action text NOT NULL, detail text)`));
  for (const table of ['legacy_payment_settings', 'legacy_payment_audit']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}
const audit = (db, actor, action, detail = null) => db.execute(sql`INSERT INTO legacy_payment_audit(actor,action,detail) VALUES (${actor},${action},${detail})`).catch(() => {});
const row = async db => (await db.execute(sql`SELECT * FROM legacy_payment_settings WHERE provider='stripe'`)).rows[0];

// The Stripe settings the rest of LAILIVE uses: those switched on here, or the
// STRIPE_* environment variables for a deployment set up the older way.
export async function loadStripeConfig(db, env = process.env) {
  try {
    await ensurePaymentSettingsSchema(db);
    const saved = await row(db);
    if (saved?.state === 'on') {
      const secretKey = unseal(env, saved.secret_sealed), webhookSecret = unseal(env, saved.webhook_sealed);
      if (secretKey && webhookSecret) return { secretKey, webhookSecret, mode: saved.mode, source: 'settings' };
    }
  } catch { /* fall through to the environment */ }
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim(), webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (KEY_PATTERN.test(secretKey) && /^whsec_[A-Za-z0-9+/=]+$/.test(webhookSecret)) return { secretKey, webhookSecret, mode: modeOf(secretKey), source: 'environment' };
  return null;
}

async function stripe(fetcher, key, method, path, params) {
  const body = params ? new URLSearchParams(Object.entries(params).flatMap(([k, v]) => Array.isArray(v) ? v.map((item, i) => [`${k}[${i}]`, String(item)]) : [[k, String(v)]])) : undefined;
  const response = await fetcher(`${STRIPE_API}${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': STRIPE_VERSION, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }, ...(body ? { body: body.toString() } : {}), signal: AbortSignal.timeout(15000) });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

// Stripe's answer, in words a business owner can act on.
function plainFailure(result, what) {
  const message = String(result.data?.error?.message || '');
  if (result.status === 401) return 'Stripe did not accept this key. Check that it was copied whole and has not been deleted or rolled.';
  if (result.status === 403 || /permission/i.test(message)) return `This key is not allowed to ${what}. In Stripe, edit the key and set that to Write.`;
  if (result.status === 0 || !result.status) return 'Stripe could not be reached just now. Try the test again in a minute.';
  return `Stripe refused (${message || `status ${result.status}`}).`;
}

const CHECKS = [
  ['links', 'create pay links', '/payment_links?limit=1', 'Payment Links'],
  ['prices', 'create prices', '/prices?limit=1', 'Prices'],
  ['products', 'create products', '/products?limit=1', 'Products'],
  ['webhooks', 'set up payment notices', '/webhook_endpoints?limit=1', 'Webhook Endpoints'],
];

export function createPaymentSettingsHandler({ getDb, requireAuth, actor = 'owner', env = process.env, fetcher = fetch } = {}) {
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= ensurePaymentSettingsSchema(db()).catch(error => { ready = null; throw error; });
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;

  async function view() {
    const saved = await row(db());
    const fromEnv = !saved?.secret_sealed && KEY_PATTERN.test(String(env.STRIPE_SECRET_KEY || '').trim());
    const unreadable = Boolean(saved?.secret_sealed) && !unseal(env, saved.secret_sealed);
    const recent = (await db().execute(sql`SELECT at, actor, action, detail FROM legacy_payment_audit ORDER BY id DESC LIMIT 8`)).rows;
    return {
      provider: 'stripe',
      state: unreadable ? 'reenter' : saved?.state || (fromEnv ? 'environment' : 'none'),
      keyHint: saved?.key_hint || null,
      mode: saved?.mode || (fromEnv ? modeOf(String(env.STRIPE_SECRET_KEY)) : null),
      checks: saved?.checks || null,
      testedAt: saved?.tested_at || null,
      enabledAt: saved?.enabled_at || null,
      testPaidAt: saved?.test_paid_at || null,
      webhookUrl: `${origin()}/api/stripe/webhook`,
      recent,
    };
  }
  const key = async () => {
    const saved = await row(db());
    const secret = saved && unseal(env, saved.secret_sealed);
    if (!secret) throw Object.assign(new Error('Add a Stripe key first.'), { status: 409 });
    return { saved, secret };
  };
  async function closeWebhook(saved, secret) {
    if (!saved?.webhook_id || !secret) return true;
    const closed = await stripe(fetcher, secret, 'DELETE', `/webhook_endpoints/${encodeURIComponent(saved.webhook_id)}`).catch(() => ({ ok: false }));
    return closed.ok || closed.status === 404;
  }

  const actions = {
    async save(input) {
      const candidate = String(input.key || '').trim();
      if (/^pk_/.test(candidate)) return json({ error: 'That is a publishable key (pk_). Paste the secret or restricted key instead (rk_ or sk_).' }, 400);
      if (!KEY_PATTERN.test(candidate)) return json({ error: 'That does not look like a Stripe secret key. It starts with rk_test_, rk_live_, sk_test_ or sk_live_.' }, 400);
      const saved = await row(db());
      // A key being replaced: its payment notices are closed and its ending kept in the log.
      if (saved?.secret_sealed) {
        const old = unseal(env, saved.secret_sealed);
        if (!(await closeWebhook(saved, old))) return json({ error: 'The old key’s payment notices could not be closed in Stripe. Switch it off first, then replace it.' }, 502);
        await audit(db(), actor, 'key_replaced', saved.key_hint);
      }
      await db().execute(sql`INSERT INTO legacy_payment_settings(provider,secret_sealed,key_hint,mode,state,checks,tested_at,webhook_id,webhook_sealed,enabled_at,updated_at,updated_by) VALUES ('stripe',${seal(env, candidate)},${keyHint(candidate)},${modeOf(candidate)},'saved',NULL,NULL,NULL,NULL,NULL,now(),${actor})
        ON CONFLICT (provider) DO UPDATE SET secret_sealed=excluded.secret_sealed,key_hint=excluded.key_hint,mode=excluded.mode,state='saved',checks=NULL,tested_at=NULL,webhook_id=NULL,webhook_sealed=NULL,enabled_at=NULL,test_link_id=NULL,test_paid_at=NULL,updated_at=now(),updated_by=excluded.updated_by`);
      await audit(db(), actor, 'key_added', keyHint(candidate));
      return actions.test();
    },
    async test() {
      const { secret } = await key();
      const checks = [];
      for (const [id, what, path, label] of CHECKS) {
        const result = await stripe(fetcher, secret, 'GET', path).catch(() => ({ ok: false, status: 0, data: {} }));
        checks.push({ id, label, ok: result.ok, message: result.ok ? `Allowed to ${what}.` : plainFailure(result, what) });
        if (result.status === 401) break;
      }
      const passed = checks.length === CHECKS.length && checks.every(check => check.ok);
      const mode = modeOf(secret);
      const summary = passed ? `Connected to Stripe in ${mode} mode. Everything LAILIVE needs is allowed.` : checks.find(check => !check.ok).message;
      const saved = await row(db());
      await db().execute(sql`UPDATE legacy_payment_settings SET checks=${JSON.stringify({ passed, summary, items: checks })}::jsonb, tested_at=now(), state=${saved.state === 'on' ? 'on' : passed ? 'tested' : 'failed'}, updated_at=now() WHERE provider='stripe'`);
      await audit(db(), actor, passed ? 'test_passed' : 'test_failed', summary.slice(0, 200));
      return json({ ...(await view()), result: { passed, summary } });
    },
    async enable() {
      const { saved, secret } = await key();
      if (!saved.checks?.passed) return json({ error: 'Run the test first. Payments switch on only after it passes.' }, 409);
      if (saved.state === 'on') return json(await view());
      const created = await stripe(fetcher, secret, 'POST', '/webhook_endpoints', { url: `${origin()}/api/stripe/webhook`, enabled_events: WEBHOOK_EVENTS, description: 'LAILIVE invoice payments' }).catch(() => ({ ok: false, status: 0, data: {} }));
      if (!created.ok || !/^we_/.test(created.data?.id || '') || !/^whsec_/.test(created.data?.secret || '')) return json({ error: plainFailure(created, 'set up payment notices') }, 502);
      await db().execute(sql`UPDATE legacy_payment_settings SET webhook_id=${created.data.id}, webhook_sealed=${seal(env, created.data.secret)}, state='on', enabled_at=now(), updated_at=now(), updated_by=${actor} WHERE provider='stripe'`);
      await audit(db(), actor, 'switched_on', `${saved.key_hint} ${saved.mode}`);
      return json(await view());
    },
    async disable() {
      const { saved, secret } = await key();
      if (!(await closeWebhook(saved, secret))) return json({ error: 'Stripe could not close the payment notices just now. Try again in a minute.' }, 502);
      await db().execute(sql`UPDATE legacy_payment_settings SET webhook_id=NULL, webhook_sealed=NULL, state=${saved.checks?.passed ? 'tested' : 'saved'}, enabled_at=NULL, updated_at=now(), updated_by=${actor} WHERE provider='stripe'`);
      await audit(db(), actor, 'switched_off', saved.key_hint);
      return json(await view());
    },
    async remove() {
      const saved = await row(db());
      if (!saved?.secret_sealed) return json(await view());
      if (!(await closeWebhook(saved, unseal(env, saved.secret_sealed)))) return json({ error: 'Stripe could not close the payment notices just now. Try again in a minute.' }, 502);
      await db().execute(sql`UPDATE legacy_payment_settings SET secret_sealed=NULL, key_hint=NULL, mode=NULL, state='none', checks=NULL, tested_at=NULL, webhook_id=NULL, webhook_sealed=NULL, enabled_at=NULL, test_link_id=NULL, test_paid_at=NULL, updated_at=now(), updated_by=${actor} WHERE provider='stripe'`);
      await audit(db(), actor, 'key_removed', saved.key_hint);
      return json(await view());
    },
    // Test mode only: a $1.00 single-use link the owner pays with Stripe's test
    // card; the webhook marks it received, proving the whole loop.
    async test_link() {
      const { saved, secret } = await key();
      if (saved.mode !== 'test') return json({ error: 'The $1 check runs in test mode only, so no real money moves. Use a test key for it.' }, 409);
      if (saved.state !== 'on') return json({ error: 'Switch payments on first, so LAILIVE can hear the test payment.' }, 409);
      const price = await stripe(fetcher, secret, 'POST', '/prices', { currency: 'usd', unit_amount: 100, 'product_data[name]': 'LAILIVE payment check' });
      if (!price.ok) return json({ error: plainFailure(price, 'create prices') }, 502);
      const link = await stripe(fetcher, secret, 'POST', '/payment_links', { 'line_items[0][price]': price.data.id, 'line_items[0][quantity]': 1, 'payment_method_types[0]': 'card', 'metadata[lailive_test]': '1', 'restrictions[completed_sessions][limit]': 1 });
      if (!link.ok || !/^https:\/\//.test(link.data?.url || '')) return json({ error: plainFailure(link, 'create pay links') }, 502);
      await db().execute(sql`UPDATE legacy_payment_settings SET test_link_id=${link.data.id}, test_paid_at=NULL, updated_at=now() WHERE provider='stripe'`);
      await audit(db(), actor, 'test_link_made', link.data.id);
      return json({ ...(await view()), testLink: link.data.url });
    },
  };

  return async request => {
    try {
      await requireAuth(request);
      await ensure();
      if (request.method === 'GET') return json(await view());
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      if (!String(request.headers.get('content-type') || '').includes('application/json')) return json({ error: 'JSON required.' }, 415);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 4000) return json({ error: 'Too large.' }, 413);
      let input; try { input = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
      const run = Object.hasOwn(actions, input?.action) ? actions[input.action] : null;
      if (!run) return json({ error: 'Unknown action.' }, 400);
      return await run(input);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 500 ? 'The payment settings could not be updated.' : error.message }, status);
    }
  };
}

// Called by the webhook when the owner's $1 check is paid.
export async function recordTestPayment(db, linkId) {
  await ensurePaymentSettingsSchema(db);
  const updated = await db.execute(sql`UPDATE legacy_payment_settings SET test_paid_at=now() WHERE provider='stripe' AND test_link_id=${String(linkId || '')} RETURNING provider`);
  if (updated.rows.length) await audit(db, 'stripe', 'test_payment_received', String(linkId));
  return updated.rows.length > 0;
}
