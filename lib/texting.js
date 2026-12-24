import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { loadCompanyRecord, trustedCompanyName, activeSlug } from './company-record.js';
import { secretMatches } from './assistant.js';
import { readOwnerSetting, writeOwnerSetting } from './owner-settings.js';
import { DEFAULT_HOURS, hourLabel, nextTextTime, readablePhone, textHours, textablePhone, textingAllowed, withinTextHours, wordingVersion } from './texting-rules.js';

// Texts to customers, sent straight through this install's own SignalWire project. One place
// decides whether a text may go out, so no feature can text someone on its own:
//   1. both switches are on (lib/texting-rules.js textingAllowed) and the line is set up;
//   2. the person agreed, that agreement is on record, and they have not said STOP since;
//   3. it is within the hours the owner picked (9 AM to 8 PM Indiana time until they pick);
//   4. this exact text was not sent before.
// While the switches are off nothing is queued either, so turning texting on later can never
// release a pile of old messages.

const ID = /^[A-Za-z0-9_-]{1,120}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const STATUS_RANK = { queued: 1, sending: 2, sent: 3, failed: 4, undelivered: 4, delivered: 5 };
const rankOf = status => Object.hasOwn(STATUS_RANK, status) ? STATUS_RANK[status] : 0;
const codeOf = value => /^\d{1,10}$/.test(String(value ?? '')) ? String(value) : null;
const PER_PERSON = 6, PER_DAY = 200, DAY = 86400000;
export const STATUS_PATH = '/api/frontdesk/texting';

// The hours the owner picked for customer texts, or the ones every install starts with.
const HOURS_SETTING = 'texting_hours';
export async function readTextHours(db) {
  const saved = await readOwnerSetting(db, HOURS_SETTING);
  try { return textHours(JSON.parse(saved)) || DEFAULT_HOURS; } catch { return DEFAULT_HOURS; }
}

export function textingSetup(env = process.env) {
  const host = String(env.SIGNALWIRE_SPACE_HOST || '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  let origin = '';
  try { const url = new URL(env.FRONTDESK_PUBLIC_ORIGIN || ''); if (url.protocol === 'https:') origin = url.origin; } catch { /* not set up */ }
  const setup = { host, origin, project: String(env.SIGNALWIRE_PROJECT_ID || '').trim(), token: String(env.SIGNALWIRE_API_TOKEN || '').trim(), signingKey: String(env.SIGNALWIRE_SIGNING_KEY || '').trim(), from: String(env.FRONTDESK_SMS_FROM || '').trim() };
  return /^[a-z0-9-]+\.signalwire\.com$/i.test(host) && origin && UUID.test(setup.project) && setup.token && setup.signingKey && PHONE.test(setup.from) ? setup : null;
}

const SCHEMA = [
  // Every yes and every STOP, kept as they happened and never edited. The newest one decides.
  // 'lifted' is a START from a number that said STOP but never agreed: its own texts are
  // answered again, and that is all.
  `CREATE TABLE IF NOT EXISTS legacy_text_consent (id bigserial PRIMARY KEY, phone text NOT NULL, state text NOT NULL CHECK (state IN ('given','withdrawn','lifted')), source text NOT NULL, ref text NOT NULL, wording text NOT NULL DEFAULT '', wording_version text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now(), UNIQUE (source, ref, state))`,
  'CREATE INDEX IF NOT EXISTS legacy_text_consent_phone ON legacy_text_consent(phone, id DESC)',
  `CREATE TABLE IF NOT EXISTS legacy_text_outbox (id uuid PRIMARY KEY, dedupe_key text NOT NULL UNIQUE, kind text NOT NULL, phone text NOT NULL, body text NOT NULL, state text NOT NULL DEFAULT 'queued', reason text NOT NULL DEFAULT '', not_before timestamptz NOT NULL, expires_at timestamptz, attempt_at timestamptz, token uuid, message_id text UNIQUE, message_status text, status_rank integer NOT NULL DEFAULT 0, error_code text, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS legacy_text_outbox_due ON legacy_text_outbox(not_before) WHERE state='queued'`,
  'CREATE INDEX IF NOT EXISTS legacy_text_outbox_attempts ON legacy_text_outbox(attempt_at) WHERE attempt_at IS NOT NULL',
  'ALTER TABLE legacy_text_consent ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE legacy_text_outbox ENABLE ROW LEVEL SECURITY',
];

// The company's name and public phone for the words of a text, from that company's own
// settings. No name means no text. Without a public phone on file, the number the texts come
// from stands in, so HELP always gives a way to reach the company.
export async function textingCompany({ getDb, env = process.env }) {
  const record = await loadCompanyRecord({ getDb, env });
  const slug = activeSlug(env);
  let config = {};
  try { config = (await getDb().execute(sql`SELECT config FROM legacy_tenants WHERE slug=${slug}`)).rows[0]?.config || {}; } catch { /* no trade settings yet */ }
  // The same order the Book Online page uses, so the page, the agreement and the text all match.
  const fallback = trustedCompanyName(record);
  return fallback ? { name: String(config.business?.legal_name || '').trim() || fallback, phone: String(config.routing?.public_phone || '').trim() || readablePhone(env.FRONTDESK_SMS_FROM) } : { name: '', phone: '' };
}

export function createTexting({ getDb, env = process.env, fetcher = fetch, now = Date.now, log = entry => console.info(JSON.stringify(entry)) } = {}) {
  const allowed = textingAllowed(env), setup = allowed ? textingSetup(env) : null;
  const on = Boolean(setup);
  const iso = (at = now()) => new Date(at).toISOString();
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= (async () => { for (const statement of SCHEMA) await db().execute(sql.raw(statement)); })().catch(error => { ready = null; throw error; });

  // Adds one line to the record. The same event told twice (a retried form or webhook) is
  // one line. Times are the database's own, so two servers cannot disagree on the order.
  async function recordConsent({ phone, state, source, ref, wording = '' }) {
    const to = textablePhone(phone);
    if (!to || !['given', 'withdrawn', 'lifted'].includes(state) || !source || !ref) return false;
    await ensure();
    await db().execute(sql`INSERT INTO legacy_text_consent(phone,state,source,ref,wording,wording_version) VALUES (${to},${state},${String(source).slice(0, 40)},${String(ref).slice(0, 200)},${wording},${wording ? wordingVersion(wording) : ''}) ON CONFLICT (source, ref, state) DO NOTHING`);
    return true;
  }

  // Where a number stands: 'given', 'withdrawn' or 'none'. A STOP kept with the incoming texts
  // counts even if writing it to the record above failed.
  async function consentState(phone) {
    const to = textablePhone(phone);
    if (!to) return 'none';
    await ensure();
    const latest = (await db().execute(sql`SELECT state, at FROM legacy_text_consent WHERE phone=${to} ORDER BY id DESC LIMIT 1`)).rows[0];
    if (latest?.state !== 'given') return latest?.state === 'withdrawn' ? 'withdrawn' : 'none';
    if ((await db().execute(sql`SELECT to_regclass('legacy_frontdesk_sms') IS NOT NULL AS present`)).rows[0]?.present) {
      const word = (await db().execute(sql`SELECT lower(btrim(body)) AS keyword FROM legacy_frontdesk_sms WHERE sender=${to} AND received_at > (SELECT at FROM legacy_text_consent WHERE phone=${to} ORDER BY id DESC LIMIT 1)
        AND lower(btrim(body)) IN ('stop','stopall','unsubscribe','cancel','end','quit','revoke','opt out','start','unstop') ORDER BY received_at DESC, message_id DESC LIMIT 1`)).rows[0];
      if (word && !['start', 'unstop'].includes(word.keyword)) return 'withdrawn';
    }
    return 'given';
  }

  // Words sent by text: STOP ends it, START brings back an agreement that was made before.
  // Returns what now holds, for the reply.
  async function takeKeyword({ phone, keyword, ref }) {
    if (keyword === 'stop') { await recordConsent({ phone, state: 'withdrawn', source: 'text_reply', ref }); return 'withdrawn'; }
    if (keyword !== 'start') return '';
    await ensure();
    const to = textablePhone(phone);
    const before = (await db().execute(sql`SELECT wording FROM legacy_text_consent WHERE phone=${to} AND state='given' ORDER BY id DESC LIMIT 1`)).rows[0];
    if (!before) { if (await consentState(phone) === 'withdrawn') await recordConsent({ phone, state: 'lifted', source: 'text_reply', ref }); return 'none'; }
    await recordConsent({ phone, state: 'given', source: 'text_reply', ref, wording: before.wording });
    return consentState(phone);
  }

  const settle = (id, state, reason, extra = {}) => db().execute(sql`UPDATE legacy_text_outbox SET state=${state}, reason=${reason}, error_code=${extra.code ?? null}, updated_at=${iso()}::timestamptz WHERE id=${id}::uuid`);
  const recordStatus = (id, token, { sid, status, code }) => db().execute(sql`UPDATE legacy_text_outbox SET message_id=${sid}, state='accepted', reason='', message_status=${status}, status_rank=${rankOf(status)}, error_code=${codeOf(code)}, updated_at=${iso()}::timestamptz
    WHERE id=${id}::uuid AND token=${token}::uuid AND (message_id IS NULL OR message_id=${sid}) AND status_rank < ${rankOf(status)} RETURNING id`);

  const dropLate = (id = null) => db().execute(sql`UPDATE legacy_text_outbox SET state='skipped', reason='too_late', updated_at=${iso()}::timestamptz WHERE state='queued' AND expires_at <= ${iso()}::timestamptz AND (${id}::uuid IS NULL OR id=${id}::uuid) RETURNING id`);

  // Sends one queued text. The claim is saved before the carrier is asked, and a text that was
  // claimed is never sent again: when the answer is lost, one missing text is better than two.
  async function dispatch(id) {
    const token = randomUUID();
    const row = (await db().execute(sql`UPDATE legacy_text_outbox SET state='sending', token=${token}::uuid, attempt_at=${iso()}::timestamptz, updated_at=${iso()}::timestamptz WHERE id=${id}::uuid AND state='queued' AND (expires_at IS NULL OR expires_at > ${iso()}::timestamptz) RETURNING phone, body, kind`)).rows[0];
    // Not claimed: another run has it, or its moment passed while the ones before it went out.
    if (!row) return (await dropLate(id)).rows.length ? { state: 'skipped', reason: 'too_late' } : { state: 'already' };
    const skip = async reason => { await settle(id, 'skipped', reason); log({ event: 'customer_text_skipped', kind: row.kind, reason }); return { state: 'skipped', reason }; };
    try {
      // Read again at the last moment: a STOP may have come in while this text waited.
      if (await consentState(row.phone) !== 'given') return await skip('no_permission');
      const used = (await db().execute(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE phone=${row.phone})::int AS person FROM legacy_text_outbox WHERE id<>${id}::uuid AND state<>'skipped' AND attempt_at > ${iso(now() - DAY)}::timestamptz`)).rows[0];
      if (used.person >= PER_PERSON) return await skip('person_limit');
      if (used.total >= PER_DAY) return await skip('daily_limit');
    } catch (error) { await settle(id, 'skipped', 'not_checked').catch(() => {}); log({ event: 'customer_text_skipped', kind: row.kind, reason: 'not_checked', name: String(error?.name || '').slice(0, 40) }); return { state: 'skipped', reason: 'not_checked' }; }
    let state = 'unknown', reason = 'no_answer', code = null;
    try {
      const response = await fetcher(`https://${setup.host}/api/laml/2010-04-01/Accounts/${setup.project}/Messages.json`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${setup.project}:${setup.token}`).toString('base64')}` },
        body: new URLSearchParams({ From: setup.from, To: row.phone, Body: row.body, MaxPrice: '0.05', ValidityPeriod: '3600', StatusCallback: `${setup.origin}${STATUS_PATH}?${new URLSearchParams({ id, token })}` }),
      });
      const answer = await response.json().catch(() => ({}));
      if (response.ok && ID.test(answer.sid || '') && rankOf(answer.status)) {
        await recordStatus(id, token, { sid: answer.sid, status: answer.status, code: answer.error_code });
        return { state: 'accepted' };
      }
      code = codeOf(answer.code);
      if (!response.ok) { state = response.status >= 400 && response.status < 500 ? 'refused' : 'unknown'; reason = `http_${response.status}`; }
      else reason = 'unreadable_answer';
    } catch { /* what happened is not known, and it stays recorded that way */ }
    // The carrier's own callback may already have proved it was accepted.
    await db().execute(sql`UPDATE legacy_text_outbox SET state=${state}, reason=${reason}, error_code=${code}, updated_at=${iso()}::timestamptz WHERE id=${id}::uuid AND message_id IS NULL`);
    // 21610: the carrier already holds a STOP for this number, so ours says so too.
    if (code === '21610') await recordConsent({ phone: row.phone, state: 'withdrawn', source: 'carrier', ref: id }).catch(() => {});
    log({ event: 'customer_text_not_accepted', kind: row.kind, state, reason, code });
    return { state, reason };
  }

  // The one way a feature texts a customer. `key` names this exact text (a booking and its
  // time, a job and its step), so asking twice sends once. `sameDay` marks a text that only
  // makes sense now ("on the way"): outside texting hours it is not sent, rather than sent late.
  // Never throws: a text that cannot go out must not undo a booking or a job.
  async function send({ key, kind, phone, body, expiresAt = null, sameDay = false }) {
    if (!on) return { state: 'off' };
    try {
      const to = textablePhone(phone);
      if (!to) return { state: 'skipped', reason: 'no_phone' };
      if (!body) return { state: 'skipped', reason: 'no_words' };
      if (await consentState(to) !== 'given') return { state: 'skipped', reason: 'no_permission' };
      const time = now();
      const hours = await readTextHours(db());
      if (sameDay && !withinTextHours(time, hours)) return { state: 'skipped', reason: 'outside_hours', hours };
      const at = nextTextTime(time, hours);
      if (expiresAt && Date.parse(expiresAt) <= at) return { state: 'skipped', reason: 'too_late' };
      const id = randomUUID();
      const added = await db().execute(sql`INSERT INTO legacy_text_outbox(id,dedupe_key,kind,phone,body,not_before,expires_at,created_at,updated_at) VALUES (${id}::uuid,${key},${kind},${to},${body},${iso(at)}::timestamptz,${expiresAt ? iso(Date.parse(expiresAt)) : null}::timestamptz,${iso(time)}::timestamptz,${iso(time)}::timestamptz) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`);
      if (!added.rows.length) return { state: 'already' };
      return at > time ? { state: 'queued', at: iso(at), hours } : await dispatch(id);
    } catch (error) { log({ event: 'customer_text_failed', kind, name: String(error?.name || 'Error').slice(0, 40) }); return { state: 'failed' }; }
  }

  // Sends what waited for the first texting hour. A text whose moment has passed is dropped,
  // not sent late. While texting is off it answers without touching the database.
  async function flush({ limit = 100 } = {}) {
    if (!on) return { on, sent: 0 };
    await ensure();
    if (!withinTextHours(now(), await readTextHours(db()))) return { on, sent: 0 };
    await dropLate();
    // A run cut off mid-send leaves its text claimed: named as unknown, never sent again.
    await db().execute(sql`UPDATE legacy_text_outbox SET state='unknown', reason='interrupted', updated_at=${iso()}::timestamptz WHERE state='sending' AND message_id IS NULL AND attempt_at < ${iso(now() - 600000)}::timestamptz`);
    const due = (await db().execute(sql`SELECT id FROM legacy_text_outbox WHERE state='queued' AND not_before <= ${iso()}::timestamptz ORDER BY not_before, created_at LIMIT ${limit}`)).rows;
    let sent = 0;
    for (const row of due) if ((await dispatch(row.id)).state === 'accepted') sent++;
    return { on: true, sent };
  }

  return { on, allowed, recordConsent, consentState, takeKeyword, send, flush, recordStatus };
}

// The owner's own choice of texting hours. GET reads it, POST { opens, closes } changes it, in
// whole hours of the day (0 to 24). A change counts for the next text; nothing else moves.
export function createTextHoursHandler({ getDb, requireOwner } = {}) {
  const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  const shown = hours => ({ ...hours, label: `${hourLabel(hours.opens)} to ${hourLabel(hours.closes)}`, timezone: 'America/Indiana/Indianapolis' });
  return async request => {
    try {
      await requireOwner(request);
      if (request.method === 'GET') return json({ hours: shown(await readTextHours(getDb())) });
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 2000) return json({ error: 'Too large.' }, 413);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON request.' }, 400); }
      const hours = textHours(body);
      if (!hours) return json({ error: 'Pick a first hour that comes before the last hour, on the same day.' }, 400);
      await writeOwnerSetting(getDb(), HOURS_SETTING, JSON.stringify(hours));
      return json({ hours: shown(await readTextHours(getDb())) });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 401 || status === 403 ? error.message : request.method === 'GET' ? 'The texting hours could not be loaded.' : 'The texting hours could not be saved.' }, status);
    }
  };
}

// GET: the schedule that sends what waited for the morning. POST: SignalWire saying what
// became of a text, believed only with SignalWire's own signature over this exact address.
export function createTextingHandler({ getDb, env = process.env, ...rest }) {
  const texting = createTexting({ getDb, env, ...rest });
  const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  return async request => {
    try {
      const url = new URL(request.url);
      if (request.method === 'GET') {
        if (!env.CRON_SECRET || !secretMatches(request.headers.get('authorization')?.replace(/^Bearer /, ''), env.CRON_SECRET)) return json({ error: 'Not authorized.' }, 401);
        return json(await texting.flush());
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      // Read without the switches: a text sent just before texting was turned off still reports back.
      const setup = textingSetup(env);
      if (!setup) return json({ error: 'Texting is not set up.' }, 503);
      if (Number(request.headers.get('content-length') || 0) > 16000) return json({ error: 'Too large.' }, 413);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 16000) return json({ error: 'Too large.' }, 413);
      const input = new URLSearchParams(raw);
      if ([...input.keys()].some(key => input.getAll(key).length !== 1)) return json({ error: 'Duplicate fields.' }, 400);
      // Loaded only here, so a booking or a job page never waits for the phone library.
      const { validateRequest } = await import('@signalwire/sdk');
      const signature = request.headers.get('x-signalwire-signature') || request.headers.get('x-twilio-signature') || '';
      if (!validateRequest(setup.signingKey, signature, `${setup.origin}${STATUS_PATH}${url.search}`, [...input])) return json({ error: 'Invalid signature.' }, 401);
      const id = url.searchParams.get('id') || '', token = url.searchParams.get('token') || '', sid = input.get('MessageSid') || '', status = input.get('MessageStatus') || '';
      if (!UUID.test(id) || !UUID.test(token) || !ID.test(sid) || !rankOf(status)) return json({ error: 'Invalid message status.' }, 400);
      await texting.recordStatus(id, token, { sid, status, code: input.get('ErrorCode') });
      return new Response('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', { headers: { 'Content-Type': 'text/xml', 'Cache-Control': 'no-store' } });
    } catch { return json({ error: 'The texting request could not be completed.' }, 503); }
  };
}
