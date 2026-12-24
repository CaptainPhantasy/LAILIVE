import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { readBounded } from './owner-login.js';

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

// Created once per database handle: invoice approvals and every webhook call
// read the settings, and repeated DDL would take table locks each time.
const schemaReady = new WeakMap();
export function ensurePaymentSettingsSchema(db) {
  let pending = schemaReady.get(db);
  if (!pending) {
    pending = createPaymentSettingsSchema(db).catch(error => { schemaReady.delete(db); throw error; });
    schemaReady.set(db, pending);
  }
  return pending;
}
async function createPaymentSettingsSchema(db) {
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
    // Once the panel has been used, it alone decides: no silent fall back to
    // environment keys after the owner switched payments off or removed a key.
    if (saved) {
      if (!['on', 'paused'].includes(saved.state)) return null;
      const secretKey = unseal(env, saved.secret_sealed), webhookSecret = unseal(env, saved.webhook_sealed);
      return secretKey && webhookSecret ? { secretKey, webhookSecret, mode: saved.mode, source: 'settings', creating: saved.state === 'on' } : null;
    }
  } catch { return null; }
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim(), webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (KEY_PATTERN.test(secretKey) && /^whsec_[A-Za-z0-9+/=]+$/.test(webhookSecret)) return { secretKey, webhookSecret, mode: modeOf(secretKey), source: 'environment', creating: true };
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

// Each check is an empty create request: Stripe checks the key's permission
// first, so "missing parameter" (400) proves the key may write there, while 403
// names the missing permission. Nothing is created.
const CHECKS = [
  ['links', 'create pay links', '/payment_links', 'Payment Links'],
  ['prices', 'create prices', '/prices', 'Prices'],
  ['products', 'create products', '/products', 'Products'],
  ['webhooks', 'set up payment notices', '/webhook_endpoints', 'Webhook Endpoints'],
];
const writeAllowed = result => result.status === 400 && !/permission/i.test(String(result.data?.error?.message || ''));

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
  async function closeWebhook(saved, ...secrets) {
    if (!saved?.webhook_id) return true;
    for (const secret of secrets.filter(Boolean)) {
      const closed = await stripe(fetcher, secret, 'DELETE', `/webhook_endpoints/${encodeURIComponent(saved.webhook_id)}`).catch(() => ({ ok: false }));
      if (closed.ok || closed.status === 404) return true;
    }
    return false;
  }
  // Before a key goes away, every pay link still open under it is closed (on open
  // invoices and on any closed invoice whose link was left open), so no customer
  // can pay through a link LAILIVE could no longer hear about.
  // A revoked key cannot close anything; that is reported, never a lock-out.
  async function retire(saved, oldSecret, newSecret) {
    let open = [];
    try { open = (await db().execute(sql`SELECT document, stripe_link_id FROM legacy_invoices WHERE stripe_link_url IS NOT NULL`)).rows; } catch { /* no invoices yet */ }
    let stillOpen = 0;
    for (const invoice of open) {
      const closed = oldSecret ? await stripe(fetcher, oldSecret, 'POST', `/payment_links/${encodeURIComponent(invoice.stripe_link_id)}`, { active: 'false' }).catch(() => ({ ok: false })) : { ok: false };
      if (closed.ok) await db().execute(sql`UPDATE legacy_invoices SET stripe_link_url=NULL WHERE document=${invoice.document}::uuid`);
      else stillOpen += 1;
    }
    const webhookClosed = await closeWebhook(saved, oldSecret, newSecret);
    const notes = [];
    if (open.length) notes.push(`${open.length - stillOpen} pay link${open.length - stillOpen === 1 ? '' : 's'} on invoices ${open.length - stillOpen === 1 ? 'was' : 'were'} closed.`);
    if (stillOpen) notes.push(`${stillOpen} could not be closed because the old key no longer works; close ${stillOpen === 1 ? 'it' : 'them'} in Stripe under Payment Links.`);
    if (!webhookClosed) notes.push('The old payment notices could not be removed from Stripe; delete the LAILIVE endpoint there under Developers, then Webhooks.');
    await audit(db(), actor, 'key_retired', `${saved.key_hint} links_closed=${open.length - stillOpen} links_open=${stillOpen} webhook_closed=${webhookClosed}`);
    return notes.join(' ');
  }

  const actions = {
    async save(input) {
      const candidate = String(input.key || '').trim();
      if (/^pk_/.test(candidate)) return json({ error: 'That is a publishable key (pk_). Paste the secret or restricted key instead (rk_ or sk_).' }, 400);
      if (!KEY_PATTERN.test(candidate)) return json({ error: 'That does not look like a Stripe secret key. It starts with rk_test_, rk_live_, sk_test_ or sk_live_.' }, 400);
      const saved = await row(db());
      // A key being replaced: its links and payment notices are retired and its ending kept in the log.
      let retired = '';
      if (saved?.secret_sealed) {
        retired = await retire(saved, unseal(env, saved.secret_sealed), candidate);
        await audit(db(), actor, 'key_replaced', saved.key_hint);
      }
      await db().execute(sql`INSERT INTO legacy_payment_settings(provider,secret_sealed,key_hint,mode,state,checks,tested_at,webhook_id,webhook_sealed,enabled_at,updated_at,updated_by) VALUES ('stripe',${seal(env, candidate)},${keyHint(candidate)},${modeOf(candidate)},'saved',NULL,NULL,NULL,NULL,NULL,now(),${actor})
        ON CONFLICT (provider) DO UPDATE SET secret_sealed=excluded.secret_sealed,key_hint=excluded.key_hint,mode=excluded.mode,state='saved',checks=NULL,tested_at=NULL,webhook_id=NULL,webhook_sealed=NULL,enabled_at=NULL,test_link_id=NULL,test_paid_at=NULL,updated_at=now(),updated_by=excluded.updated_by`);
      await audit(db(), actor, 'key_added', keyHint(candidate));
      const tested = await actions.test();
      if (!retired) return tested;
      const body = await tested.json();
      return json({ ...body, result: { ...body.result, summary: `${body.result.summary} ${retired}` } });
    },
    async test() {
      const { saved: tested, secret } = await key();
      const checks = [];

      for (const [id, what, path, label] of CHECKS) {
        const result = await stripe(fetcher, secret, 'POST', path, {}).catch(() => ({ ok: false, status: 0, data: {} }));
        const allowed = writeAllowed(result);
        checks.push({ id, label, ok: allowed, message: allowed ? `Allowed to ${what}.` : plainFailure(result, what) });
        if (result.status === 401) break;
      }
      const passed = checks.length === CHECKS.length && checks.every(check => check.ok);
      const mode = modeOf(secret);
      const summary = passed ? `Connected to Stripe in ${mode} mode. Everything Easy Street needs is allowed.` : checks.find(check => !check.ok).message;
      // Recorded only against the key that was tested, in case it was replaced
      // meanwhile; an on or paused state is kept as it stands at write time.
      await db().execute(sql`UPDATE legacy_payment_settings SET checks=${JSON.stringify({ passed, summary, items: checks })}::jsonb, tested_at=now(), state=CASE WHEN state IN ('on','paused') THEN state WHEN ${passed} THEN 'tested' ELSE 'failed' END, updated_at=now() WHERE provider='stripe' AND secret_sealed=${tested.secret_sealed}`);
      await audit(db(), actor, passed ? 'test_passed' : 'test_failed', summary.slice(0, 200));
      return json({ ...(await view()), result: { passed, summary } });
    },
    async enable() {
      const { saved, secret } = await key();
      if (!saved.checks?.passed) return json({ error: 'Run the test first. Payments switch on only after it passes.' }, 409);
      if (saved.state === 'on') return json(await view());
      if (saved.state === 'paused' && saved.webhook_id && unseal(env, saved.webhook_sealed)) {
        await db().execute(sql`UPDATE legacy_payment_settings SET state='on', enabled_at=now(), updated_at=now(), updated_by=${actor} WHERE provider='stripe' AND secret_sealed=${saved.secret_sealed}`);
        await audit(db(), actor, 'switched_on', `${saved.key_hint} ${saved.mode}`);
        return json(await view());
      }
      const created = await stripe(fetcher, secret, 'POST', '/webhook_endpoints', { url: `${origin()}/api/stripe/webhook`, enabled_events: WEBHOOK_EVENTS, description: 'LAILIVE invoice payments' }).catch(() => ({ ok: false, status: 0, data: {} }));
      if (!created.ok || !/^we_/.test(created.data?.id || '') || !/^whsec_/.test(created.data?.secret || '')) return json({ error: plainFailure(created, 'set up payment notices') }, 502);
      const stored = await db().execute(sql`UPDATE legacy_payment_settings SET webhook_id=${created.data.id}, webhook_sealed=${seal(env, created.data.secret)}, state='on', enabled_at=now(), updated_at=now(), updated_by=${actor} WHERE provider='stripe' AND secret_sealed=${saved.secret_sealed} AND state <> 'on' RETURNING provider`);
      if (!stored.rows.length) {
        // The key changed (or someone else switched on) while Stripe answered.
        await stripe(fetcher, secret, 'DELETE', `/webhook_endpoints/${encodeURIComponent(created.data.id)}`).catch(() => {});
        return json({ error: 'The key changed while payments were being switched on. Reload and try again.' }, 409);
      }
      await audit(db(), actor, 'switched_on', `${saved.key_hint} ${saved.mode}`);
      return json(await view());
    },
    // Off means no pay links on new invoices. Payment notices stay registered,
    // so invoices already sent with a link are still recorded when paid.
    async disable() {
      const { saved } = await key();
      if (saved.state !== 'on') return json(await view());
      await db().execute(sql`UPDATE legacy_payment_settings SET state='paused', enabled_at=NULL, updated_at=now(), updated_by=${actor} WHERE provider='stripe' AND secret_sealed=${saved.secret_sealed}`);
      await audit(db(), actor, 'switched_off', saved.key_hint);
      return json(await view());
    },
    async remove() {
      const saved = await row(db());
      if (!saved?.secret_sealed) return json(await view());
      const retired = await retire(saved, unseal(env, saved.secret_sealed));
      await db().execute(sql`UPDATE legacy_payment_settings SET secret_sealed=NULL, key_hint=NULL, mode=NULL, state='none', checks=NULL, tested_at=NULL, webhook_id=NULL, webhook_sealed=NULL, enabled_at=NULL, test_link_id=NULL, test_paid_at=NULL, updated_at=now(), updated_by=${actor} WHERE provider='stripe'`);
      await audit(db(), actor, 'key_removed', saved.key_hint);
      return json({ ...(await view()), ...(retired ? { result: { passed: true, summary: `The key is removed. ${retired}` } } : {}) });
    },
    // Test mode only: a $1.00 single-use link the owner pays with Stripe's test
    // card; the webhook marks it received, proving the whole loop.
    async test_link() {
      const { saved, secret } = await key();
      if (saved.mode !== 'test') return json({ error: 'The $1 check runs in test mode only, so no real money moves. Use a test key for it.' }, 409);
      if (saved.state !== 'on') return json({ error: 'Switch payments on first, so Easy Street can hear the test payment.' }, 409);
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
      if (Number(request.headers.get('content-length') || 0) > 4000) return json({ error: 'Too large.' }, 413);
      const raw = await readBounded(request, 4000);
      if (raw === null) return json({ error: 'Too large.' }, 413);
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
