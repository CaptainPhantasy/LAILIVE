import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { frontdeskSecret } from './frontdesk.js';
import { secretMatches } from './assistant.js';
import { createBookingCalendarProvider } from './booking-live-provider.js';

export const BOOKING_ZONE = 'America/Indianapolis';
const MINUTE = 60000, DAY = 86400000, DURATION = 60 * MINUTE, BUFFER = 30 * MINUTE;
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const hash = value => createHash('sha256').update(value).digest('hex');
const clean = (value, max) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
const unavailable = (reason = 'Calendar booking is temporarily unavailable. Take a request for the owner; no appointment is confirmed.') => ({ available: false, booked: false, reason });
const parts = timestamp => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: BOOKING_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(timestamp).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
const localDate = timestamp => { const p = parts(timestamp); return `${p.year}-${p.month}-${p.day}`; };
function localNoon(day) {
  let timestamp = Date.parse(`${day}T12:00:00Z`);
  const p = parts(timestamp);
  timestamp += (12 - Number(p.hour)) * 60 * MINUTE;
  return timestamp;
}
// The window appointments may start in: weekdays (0 Sunday .. 6 Saturday) and
// local minutes after midnight. A one-hour appointment starts on the hour or
// half hour and ends by `end`. The default is the engine's original window,
// weekday starts from noon to 3pm, which every caller without a schedule keeps
// (the live booking webhook among them). Darla's code agent passes the hours
// her profile or company record states (lib/booking-hours.js).
export const DEFAULT_SCHEDULE = Object.freeze({ days: Object.freeze([1, 2, 3, 4, 5]), start: 12 * 60, end: 16 * 60 });
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function validStart(value, now, schedule = DEFAULT_SCHEDULE) {
  const timestamp = typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(timestamp) || timestamp <= now || timestamp > now + 30 * DAY) return null;
  const p = parts(timestamp);
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  if (!schedule.days.includes(WEEKDAYS.indexOf(p.weekday)) || minutes < schedule.start || minutes + DURATION / MINUTE > schedule.end || !['00', '30'].includes(p.minute) || Number(p.second) || timestamp % 1000) return null;
  return timestamp;
}
const clashes = (start, end, busy) => busy.some(period => start < Date.parse(period.end) + BUFFER && end + BUFFER > Date.parse(period.start));
const label = start => new Date(start).toLocaleString('en-US', { timeZone: BOOKING_ZONE, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// How far ahead a booking may start. A request past it is refused, not failed.
export const BOOKING_WINDOW_DAYS = 23;

export function createLiveBooking({ getDb, env = process.env, provider = createBookingCalendarProvider({ env }), now = Date.now } = {}) {
  // Legacy AI's own deployment keeps its event wording. A client's events are
  // titled with the client's name, which the caller passes from trusted setup.
  const own = String(env.TENANT_SLUG || 'legacy-ai').trim().toLowerCase() === 'legacy-ai';
  let ready;
  const ensure = () => ready ||= (async () => {
    const db = getDb();
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_booking_locks (calendar_id text PRIMARY KEY)`));
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_live_bookings (request_id text PRIMARY KEY, calendar_id text NOT NULL, event_id text NOT NULL, fingerprint text NOT NULL, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(calendar_id,event_id))`));
    await db.execute(sql.raw(`ALTER TABLE legacy_live_bookings ADD COLUMN IF NOT EXISTS checked_at timestamptz`));
    // Set when a correction ended unconfirmed: the stored details may no
    // longer be what the event holds, so the event is read before answering.
    await db.execute(sql.raw(`ALTER TABLE legacy_live_bookings ADD COLUMN IF NOT EXISTS unverified boolean NOT NULL DEFAULT false`));
    await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_booking_limits (bucket text PRIMARY KEY, count integer NOT NULL DEFAULT 0)`));
    for (const table of ['legacy_booking_locks', 'legacy_live_bookings', 'legacy_booking_limits']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
  })().catch(error => { ready = null; throw error; });
  // Once confirmed, Google Calendar is authoritative: a manual cancellation or
  // reschedule must free the original slot. Only unresolved writes need a local
  // hold in addition to the fresh provider free/busy check.
  const active = async (db = getDb()) => (await db.execute(sql`SELECT starts_at, ends_at FROM legacy_live_bookings WHERE calendar_id=${provider.calendarId} AND status IN ('pending','uncertain') AND ends_at > ${new Date(now() - DAY).toISOString()}::timestamptz`)).rows.map(row => ({ start: new Date(row.starts_at).toISOString(), end: new Date(row.ends_at).toISOString() }));
  const rate = async callId => {
    await ensure();
    const key = hash(`${callId}:${localDate(now())}`);
    const result = await getDb().execute(sql`INSERT INTO legacy_booking_limits(bucket,count) VALUES (${key},1) ON CONFLICT(bucket) DO UPDATE SET count=legacy_booking_limits.count+1 WHERE legacy_booking_limits.count < 60 RETURNING count`);
    return result.rows.length > 0;
  };
  const eventMatches = (event, expected) => event?.kind === 'calendar#event' && event.id === expected.id && event.status === 'confirmed'
    && Date.parse(event.start?.dateTime) === Date.parse(expected.start.dateTime) && Date.parse(event.end?.dateTime) === Date.parse(expected.end.dateTime)
    && (expected.attendees.length ? event.attendees?.some(person => person.email?.toLowerCase() === expected.attendees[0].email) : !event.attendees?.length)
    && event.extendedProperties?.private?.legacyBooking === expected.extendedProperties.private.legacyBooking;
  const stamp = () => new Date(now()).toISOString();
  const fingerprintOf = ({ start, name, email, phone, need }) => {
    const needText = clean(need, 500);
    return hash(JSON.stringify({ start, customerName: clean(name, 120), customerEmail: clean(email, 254).toLowerCase(), callback: clean(phone, 40), ...(needText ? { need: needText } : {}) }));
  };
  async function mark(requestId, status) { await getDb().execute(sql`UPDATE legacy_live_bookings SET status=${status},updated_at=${stamp()}::timestamptz WHERE request_id=${requestId}`); }
  // An attempt may still be writing until its deadline; after that the
  // calendar is given SETTLE_MS more before its silence counts as an answer.
  const ATTEMPT_MS = 45000, SETTLE_MS = 20000;
  // Reads one record's event. `event` when the calendar holds it (cancelled or
  // not); `absent` only when a complete listing of its hour lacks it; `unknown`
  // when neither read worked. A failed read is never taken as absence.
  async function lookup(row, budget = 20000) {
    const deadline = Date.now() + budget;
    try { const found = await provider.get(row.event_id, { deadline }); if (found?.kind === 'calendar#event' && found.id === row.event_id) return { event: found }; } catch { /* try the listing */ }
    if (typeof provider.list !== 'function') return { unknown: true };
    try {
      const items = await provider.list(new Date(row.starts_at).toISOString(), new Date(row.ends_at).toISOString(), { deadline });
      const found = items.find(item => item?.id === row.event_id);
      return found ? { event: { kind: 'calendar#event', ...found } } : { absent: true };
    } catch { return { unknown: true }; }
  }
  // Settles a record whose attempt left no answer: booked when its event is
  // there and is this request's; failed (and released) when the calendar
  // proves it absent after the attempt can no longer land; held when a
  // different event sits under its id; otherwise pending, or unknown once the
  // wait is over and the calendar still cannot be read. A record whose event
  // the calendar now shows moved, cancelled or otherwise changed is the
  // owner's doing: it stays held for the visitor, and stops holding the hour,
  // because the calendar's own busy times cover wherever the event is now.
  async function settleRow(row, budget) {
    if (row.status === 'released') return { state: 'held' };
    const found = await lookup(row, budget);
    if (found.event) {
      const event = found.event, moved = { ...row, starts_at: event.start?.dateTime, ends_at: event.end?.dateTime };
      // Moved by the owner: still this booking, at the calendar's new time.
      if (!eventMatchesRow(event, row) && event.status === 'confirmed' && event.extendedProperties?.private?.legacyBooking === row.fingerprint
        && Number.isFinite(Date.parse(moved.starts_at)) && Number.isFinite(Date.parse(moved.ends_at)) && eventMatchesRow(event, moved)) {
        const updated = await getDb().execute(sql`UPDATE legacy_live_bookings SET status='confirmed',starts_at=${moved.starts_at}::timestamptz,ends_at=${moved.ends_at}::timestamptz,updated_at=${stamp()}::timestamptz WHERE request_id=${row.request_id} AND status IN ('pending','uncertain') RETURNING request_id`);
        return updated.rows.length ? { state: 'booked', event, start: Date.parse(moved.starts_at) } : { state: 'pending' };
      }
      if (!eventMatchesRow(event, row)) {
        await getDb().execute(sql`UPDATE legacy_live_bookings SET status='released',updated_at=${stamp()}::timestamptz WHERE request_id=${row.request_id} AND status IN ('pending','uncertain')`);
        return { state: 'held' };
      }
      await getDb().execute(sql`UPDATE legacy_live_bookings SET status='confirmed',updated_at=${stamp()}::timestamptz WHERE request_id=${row.request_id} AND status IN ('pending','uncertain')`);
      return { state: 'booked', event: found.event, start: Date.parse(new Date(row.starts_at).toISOString()) };
    }
    const quiet = now() - Date.parse(new Date(row.updated_at).toISOString()) >= (row.status === 'pending' ? ATTEMPT_MS : 0) + SETTLE_MS;
    if (!quiet) return { state: 'pending' };
    if (!found.absent) return { state: 'unknown' };
    const released = await getDb().execute(sql`UPDATE legacy_live_bookings SET status='failed',updated_at=${stamp()}::timestamptz WHERE request_id=${row.request_id} AND status=${row.status} AND fingerprint=${row.fingerprint} RETURNING request_id`);
    return { state: released.rows.length ? 'failed' : 'pending' };
  }
  function receipt(event, start, replay = false, invited = true) {
    return { booked: true, eventId: event.id, start: new Date(start).toISOString(), end: new Date(start + DURATION).toISOString(), timeZone: BOOKING_ZONE, label: label(start), invitationRequested: invited, invitationDelivered: null, replay,
      response: invited
        ? `The appointment is reserved for ${label(start)}, Indiana time, for one hour. Google Calendar was asked to invite the confirmed email address. Inbox delivery and acceptance have not been verified.`
        : `The appointment is reserved for ${label(start)}, Indiana time, for one hour. No email invitation was sent; the callback number is on the calendar event.` };
  }
  // Reconciliation reads the calendar; it never writes one. The stored row does
  // not keep the attendee email, so identity is proven by the event id, the
  // exact stored times, and the private fingerprint only this reservation carries.
  const eventMatchesRow = (event, row) => event?.kind === 'calendar#event' && event.id === row.event_id && event.status === 'confirmed'
    && Date.parse(event.start?.dateTime) === Date.parse(new Date(row.starts_at).toISOString())
    && Date.parse(event.end?.dateTime) === Date.parse(new Date(row.ends_at).toISOString())
    && event.extendedProperties?.private?.legacyBooking === row.fingerprint;
  const confirmedReceipt = (eventId, start, end, alreadyConfirmed) => ({ booked: true, reconciled: true, status: 'confirmed', alreadyConfirmed, eventId, start: new Date(start).toISOString(), end: new Date(end).toISOString(), timeZone: BOOKING_ZONE, label: label(start), invitationRequested: true, invitationDelivered: null,
    response: `The appointment is confirmed for ${label(start)}, Indiana time, for one hour. This was read back from ${own ? 'the dedicated Legacy AI calendar' : 'the company\'s booking calendar'}; no new event was created.` });
  return {
    configured: provider.configured,
    // `schedule` comes only from Darla's code agent, never from tool arguments.
    async availability({ fromDate, days = 7 } = {}, { schedule = DEFAULT_SCHEDULE } = {}) {
      const deadline = Date.now() + 45000;
      if (!provider.configured) return unavailable();
      const first = fromDate || localDate(now());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(first) || !Number.isFinite(Date.parse(first)) || localDate(localNoon(first)) !== first || first < localDate(now()) || localNoon(first) > now() + BOOKING_WINDOW_DAYS * DAY) return { ...unavailable(`Choose a date within the next ${BOOKING_WINDOW_DAYS} days.`), outOfRange: true };
      const count = Number.isInteger(days) ? Math.min(7, Math.max(1, days)) : 7;
      try {
        await ensure();
        // A record left unsettled (its visitor gone, or held for the owner)
        // would keep its hour off the page indefinitely: settle the oldest few
        // that are past their wait, so one the calendar proves absent is
        // released and one whose event is there is confirmed.
        try {
          // Only records that still hold an hour (the same window active()
          // counts), least recently tried first, each try stamped so one that
          // cannot settle moves to the back. Bounded so the times still load.
          const stale = (await getDb().execute(sql`SELECT * FROM legacy_live_bookings WHERE calendar_id=${provider.calendarId} AND status IN ('pending','uncertain') AND ends_at > ${new Date(now() - DAY).toISOString()}::timestamptz AND updated_at < ${new Date(now() - SETTLE_MS).toISOString()}::timestamptz ORDER BY checked_at NULLS FIRST, updated_at LIMIT 3`)).rows;
          const sweepEnds = Date.now() + 8000;
          for (const row of stale) {
            if (Date.now() > sweepEnds) break;
            await getDb().execute(sql`UPDATE legacy_live_bookings SET checked_at=${stamp()}::timestamptz WHERE request_id=${row.request_id}`);
            await settleRow(row, 4000).catch(() => {});
          }
        } catch { /* the holds stay as they are */ }
        const start = localNoon(first) + (Math.min(schedule.start, 12 * 60) - 12 * 60) * MINUTE, finish = localNoon(first) + count * DAY;
        const periods = await provider.busy(new Date(start - BUFFER).toISOString(), new Date(finish + BUFFER).toISOString(), { deadline });
        const busy = [...periods, ...await active()];
        const slots = [];
        for (let day = 0; day < count; day++) {
          const noon = localNoon(new Date(Date.parse(`${first}T12:00:00Z`) + day * DAY).toISOString().slice(0, 10));
          // Starts are on the hour or half hour, from the first one at or after opening.
          for (let minutes = Math.ceil(schedule.start / 30) * 30; minutes + DURATION / MINUTE <= schedule.end; minutes += 30) {
            const timestamp = noon + (minutes - 12 * 60) * MINUTE;
            if (!validStart(new Date(timestamp).toISOString(), now(), schedule) || clashes(timestamp, timestamp + DURATION, busy)) continue;
            slots.push({ start: new Date(timestamp).toISOString(), end: new Date(timestamp + DURATION).toISOString(), label: label(timestamp) });
          }
        }
        return { available: true, booked: false, timeZone: BOOKING_ZONE, durationMinutes: 60, bufferMinutes: 30, slots, response: slots.length ? 'Offer only these available slots. A slot is not reserved until book_appointment succeeds.' : 'There are no available slots in this period. Check another date or take a request for the owner.' };
      } catch { return unavailable(); }
    },
    // `schedule` and `allowPhoneOnly` come only from Darla's code agent, never
    // from tool arguments: the webhook below passes neither.
    // `company` comes from the caller's trusted setup, never from a model's
    // tool arguments; `need` is the visitor's own words, put on the event.
    // `correctable` comes only from the Book Online page, whose key is one
    // random id per summary the visitor confirmed: there a same-key retry with
    // other details is her own correction. The chat and the phone key by
    // conversation and time, where other details may be another person.
    async reserve({ slotStart, name, email, phone, requestId, approved } = {}, { schedule = DEFAULT_SCHEDULE, allowPhoneOnly = false, company = '', need = '', correctable = false } = {}) {
      const deadline = Date.now() + 45000;
      if (!provider.configured) return unavailable();
      const start = validStart(slotStart, now(), schedule), customerName = clean(name, 120), customerEmail = clean(email, 254).toLowerCase(), callback = clean(phone, 40);
      const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail), phoneOk = allowPhoneOnly && !customerEmail && callback.replace(/\D/g, '').length >= 7;
      if (!start || !customerName || !(emailOk || phoneOk) || approved !== true || !/^[A-Za-z0-9_:.\-]{1,180}$/.test(requestId || '')) return { conflict: !start, ...unavailable(allowPhoneOnly ? 'A valid available time, name, email or callback number, call identity and explicit booking approval are required. No appointment was reserved.' : 'A valid available time, name, email, call identity and explicit booking approval are required. No appointment was reserved.') };
      const business = clean(company, 120), needText = clean(need, 500);
      // Every detail the visitor gives is in the fingerprint, so a retry that
      // changes any of them is a change, never a silent replay of the old.
      // The need counts only where the visitor typed it herself (the page):
      // in the chat the model words it afresh on every call.
      const end = start + DURATION, fingerprint = fingerprintOf({ start, name, email, phone, need: correctable ? need : '' });
      const id = hash(`${provider.calendarId}:${requestId}`);
      const summary = own ? `Legacy AI consultation — ${customerName}` : `${business ? `${business} appointment` : 'Appointment'}: ${customerName}`;
      const description = `${own ? 'Appointment booked with Darla.' : `Booked online${business ? ` with ${business}` : ''}.`}\nName: ${customerName}${callback ? `\nCallback: ${callback}` : ''}${needText ? `\nNeed: ${needText}` : ''}`;
      const event = { id, summary, description, start: { dateTime: new Date(start).toISOString(), timeZone: BOOKING_ZONE }, end: { dateTime: new Date(end).toISOString(), timeZone: BOOKING_ZONE }, attendees: emailOk ? [{ email: customerEmail, displayName: customerName, responseStatus: 'needsAction' }] : [], guestsCanInviteOthers: false, guestsCanSeeOtherGuests: false, extendedProperties: { private: { legacyBooking: fingerprint } } };
      const unsettled = 'The booking outcome could not be verified. Do not promise a reservation or create a second booking; the owner must check this request.';
      // One request id is one booking record. Each round claims it, or finds
      // it and settles what happened to its earlier attempt before answering.
      // A record the calendar proves never landed is released and booked
      // again in the same press (round two); nothing else writes twice.
      for (let round = 0; round < 2; round++) {
        let claim, insertStarted = false;
        try {
          await ensure();
          // The transaction serializes new claims for this calendar. Its durable
          // pending row then excludes the slot throughout the external API call,
          // including process termination and ambiguous provider responses.
          claim = await getDb().transaction(async tx => {
            await tx.execute(sql`INSERT INTO legacy_booking_locks(calendar_id) VALUES (${provider.calendarId}) ON CONFLICT DO NOTHING`);
            await tx.execute(sql`SELECT calendar_id FROM legacy_booking_locks WHERE calendar_id=${provider.calendarId} FOR UPDATE`);
            const prior = (await tx.execute(sql`SELECT * FROM legacy_live_bookings WHERE request_id=${requestId}`)).rows[0];
            // A conflict or a proven failure booked nothing: release the record
            // so the slot frees when the calendar does, and attempt afresh.
            if (prior && prior.calendar_id === provider.calendarId && ['conflict', 'failed'].includes(prior.status)) await tx.execute(sql`DELETE FROM legacy_live_bookings WHERE request_id=${requestId}`);
            else if (prior) return { prior };
            if (clashes(start, end, await active(tx))) return { conflict: true };
            await tx.execute(sql`INSERT INTO legacy_live_bookings(request_id,calendar_id,event_id,fingerprint,starts_at,ends_at,status,updated_at) VALUES (${requestId},${provider.calendarId},${id},${fingerprint},${event.start.dateTime}::timestamptz,${event.end.dateTime}::timestamptz,'pending',${stamp()}::timestamptz)`);
            return { created: true };
          });
          // `conflict`, `detailsChanged`, `uncertain`, `pending` and `unknown`
          // let a page word the outcome without reading the agent's reason.
          if (claim.conflict) return { ...unavailable('That time is no longer available. Check availability again.'), conflict: true };
          if (claim.prior) {
            // A record whose last correction ended unconfirmed is checked
            // against its event like any change, even with the stored details.
            const prior = claim.prior, changed = prior.fingerprint !== fingerprint || prior.unverified === true;
            const held = () => ({ ...unavailable('This booking request already has different details. Do not change or duplicate it; check the original request.'), detailsChanged: true, priorStart: new Date(prior.starts_at).toISOString(), priorStatus: prior.status });
            if (prior.calendar_id !== provider.calendarId) return held();
            if (changed && correctable && Date.parse(new Date(prior.starts_at).toISOString()) !== start) return held();
            // The earlier attempt is settled first: one the calendar proves
            // never landed is released, and these details book as a first try.
            let state = 'booked', existing = null;
            let at = Date.parse(new Date(prior.starts_at).toISOString());
            if (prior.status !== 'confirmed') ({ state, event: existing, start: at = at } = await settleRow(prior));
            if (state === 'failed') continue;
            if (state === 'pending') return { ...unavailable(unsettled), uncertain: true, pending: true };
            // The chat and the phone key by conversation and time: other
            // details there are another person, never a correction. The hour
            // is taken by the earlier booking, or held while it is unsettled.
            if (changed && !correctable) return state === 'booked'
              ? { ...unavailable('That time is already taken by the appointment booked earlier in this conversation. Do not change or replace it; offer another time, or take a message for the owner if that appointment needs changing.'), conflict: true }
              : { ...unavailable(unsettled), uncertain: true, unknown: true };
            if (state !== 'booked') return changed ? held() : { ...unavailable(unsettled), uncertain: true, unknown: true };
            if (!changed) return receipt(existing || { id: prior.event_id }, at, true, emailOk);
            // Moved by the owner since: the correction is not applied to another time.
            if (at !== start) return held();
            // The visitor corrected a detail on the same request and time after
            // a try whose answer was lost: correct that one event in place,
            // never add a second. An event that is not the first try's is held.
            if (!correctable || typeof provider.patch !== 'function') return held();
            const settleCorrected = async found => {
              await getDb().execute(sql`UPDATE legacy_live_bookings SET fingerprint=${fingerprint},status='confirmed',unverified=false,updated_at=${stamp()}::timestamptz WHERE request_id=${requestId}`);
              return { ...receipt(found, start, false, emailOk), corrected: true };
            };
            if (!existing) {
              const found = await lookup(prior);
              // Already corrected by an earlier press whose answer was lost.
              if (eventMatches(found.event, event)) return settleCorrected(found.event);
              // This booking's own event (its id and times, confirmed) with an
              // earlier correction whose answer was lost is still hers to
              // correct; anything else is held.
              const ownPrint = found.event?.extendedProperties?.private?.legacyBooking;
              if (!found.event || !eventMatchesRow(found.event, { ...prior, fingerprint: ownPrint || prior.fingerprint })) return held();
            }
            // A correction whose answer is lost is read back; one that cannot
            // be written or read back is settled as held: the owner is told
            // once and no further press is asked for.
            let corrected = null;
            try { corrected = await provider.patch(id, { summary: event.summary, description: event.description, attendees: event.attendees, extendedProperties: event.extendedProperties }, { deadline }); } catch { /* read back below */ }
            if (!eventMatches(corrected, event)) corrected = (await lookup(prior)).event;
            if (!eventMatches(corrected, event)) {
              await getDb().execute(sql`UPDATE legacy_live_bookings SET unverified=true WHERE request_id=${requestId}`);
              return { ...held(), correctionFailed: true };
            }
            await getDb().execute(sql`UPDATE legacy_live_bookings SET fingerprint=${fingerprint},status='confirmed',unverified=false,updated_at=${stamp()}::timestamptz WHERE request_id=${requestId}`);
            return { ...receipt(corrected, start, false, emailOk), corrected: true };
          }
          // Check again immediately before writing, so manual Calendar changes
          // made since the offered availability are respected.
          const busy = await provider.busy(new Date(start - BUFFER).toISOString(), new Date(end + BUFFER).toISOString(), { deadline });
          if (clashes(start, end, busy)) { await mark(requestId, 'conflict'); return { ...unavailable('That time is no longer available. Check availability again.'), conflict: true }; }
          insertStarted = true;
          let inserted = null;
          try { inserted = await provider.insert(event, { deadline }); } catch { /* settled below */ }
          if (!eventMatches(inserted, event)) {
            // The answer was lost or unreadable: settle against the calendar
            // before answering. Only the event itself can confirm it.
            const found = await lookup({ event_id: id, starts_at: event.start.dateTime, ends_at: event.end.dateTime });
            if (!eventMatches(found.event, event)) { await mark(requestId, 'uncertain'); return { ...unavailable(unsettled), uncertain: true, pending: true }; }
            inserted = found.event;
          }
          await mark(requestId, 'confirmed');
          return receipt(inserted, start, false, emailOk);
        } catch {
          if (claim?.created && !insertStarted) {
            // Nothing reached the provider; release the hold so the slot is retryable.
            try { await getDb().execute(sql`DELETE FROM legacy_live_bookings WHERE request_id=${requestId}`); } catch { /* the pending hold survives for reconciliation */ }
          } else if (claim?.created) { try { await mark(requestId, 'uncertain'); } catch { /* pending remains an active durable hold */ } }
          const unsure = Boolean(claim?.prior || (claim?.created && insertStarted));
          return { ...unavailable(unsettled), uncertain: unsure, ...(unsure ? { pending: true } : {}) };
        }
      }
      return { ...unavailable(unsettled), uncertain: true, unknown: true };
    },
    // What happened to request X: the page asks this after an answer it did
    // not get. It settles the record against the calendar and never writes an
    // event. `state` is booked, pending (ask again shortly), failed (nothing
    // was booked; Confirm may try again), unknown (the owner must check), or
    // none (no such request was ever recorded).
    // `expect` is the details the asker last confirmed for this key: a record
    // that holds other details is not their booking yet, whatever its state.
    async settle({ requestId, expect } = {}) {
      if (!/^[A-Za-z0-9_:.\-]{1,180}$/.test(requestId || '') || !provider.configured) return { state: 'unknown' };
      let row;
      try { await ensure(); row = (await getDb().execute(sql`SELECT * FROM legacy_live_bookings WHERE request_id=${requestId}`)).rows[0]; } catch { return { state: 'pending' }; }
      if (!row) return { state: 'none' };
      if (row.calendar_id !== provider.calendarId) return { state: 'unknown' };
      const start = Date.parse(new Date(row.starts_at).toISOString());
      const wanted = expect && fingerprintOf({ ...expect, start: Date.parse(expect.slotStart) });
      let theirs = !expect || wanted === row.fingerprint;
      if ((!theirs || row.unverified) && ['confirmed', 'pending', 'uncertain'].includes(row.status)) {
        // A correction whose answer was lost may be on the calendar already:
        // the event itself decides, read by its id.
        let found = {};
        try { found = await lookup(row); } catch { /* not settled */ }
        const target = wanted || row.fingerprint;
        if (eventMatchesRow(found.event, { ...row, fingerprint: target })) {
          await getDb().execute(sql`UPDATE legacy_live_bookings SET fingerprint=${target},status='confirmed',unverified=false,updated_at=${stamp()}::timestamptz WHERE request_id=${requestId} AND fingerprint=${row.fingerprint}`);
          return { state: 'booked', ...receipt(found.event, start, true) };
        }
        // The event holds other details than the ones last confirmed.
        if (row.unverified) theirs = false;
      }
      // A correction may still be on its way to the calendar while the
      // visitor's own press is running: pending until it can no longer land.
      const inFlight = expect?.updatedAt && now() - Date.parse(new Date(expect.updatedAt).toISOString()) < ATTEMPT_MS + SETTLE_MS;
      const notYet = () => inFlight ? { state: 'pending' } : { state: 'unknown', correctionFailed: true, start: new Date(start).toISOString(), label: label(start) };
      if (row.status === 'confirmed') return theirs ? { state: 'booked', ...receipt({ id: row.event_id }, start, true) } : notYet();
      if (['conflict', 'failed'].includes(row.status)) return { state: 'failed' };
      let settled;
      try { settled = await settleRow(row); } catch { return { state: 'pending' }; }
      if (settled.state === 'booked') return theirs ? { state: 'booked', ...receipt(settled.event, settled.start ?? start, true) } : notYet();
      return { state: settled.state === 'held' ? 'unknown' : settled.state, start: new Date(start).toISOString(), label: label(start) };
    },
    // Finish an in-flight reservation without touching the calendar: read the
    // stored event and confirm the row only when the calendar proves it.
    async reconcile({ requestId } = {}) {
      const deadline = Date.now() + 45000;
      if (!/^[A-Za-z0-9_:.\-]{1,180}$/.test(requestId || '')) return { booked: false, reconciled: false, status: 'invalid', reason: 'A valid booking request identifier is required. Nothing was changed.' };
      if (!provider.configured) return { ...unavailable(), reconciled: false, status: 'unavailable' };
      try { await ensure(); } catch { return { ...unavailable('The stored reservations could not be read. Nothing was changed.'), reconciled: false, status: 'unavailable' }; }
      let row;
      try { row = (await getDb().execute(sql`SELECT * FROM legacy_live_bookings WHERE request_id=${requestId}`)).rows[0]; }
      catch { return { ...unavailable('The stored reservations could not be read. Nothing was changed.'), reconciled: false, status: 'unavailable' }; }
      if (!row) return { booked: false, reconciled: false, status: 'not_found', reason: 'No stored reservation matches that request. Nothing was changed.' };
      if (row.calendar_id !== provider.calendarId) return { booked: false, reconciled: false, status: row.status, reason: 'That reservation belongs to a different calendar. Nothing was changed.' };
      const start = Date.parse(new Date(row.starts_at).toISOString()), end = Date.parse(new Date(row.ends_at).toISOString());
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { booked: false, reconciled: false, status: row.status, reason: 'The stored reservation times are not valid. Nothing was changed.' };
      if (row.status === 'confirmed') return confirmedReceipt(row.event_id, start, end, true);
      let event;
      try { event = await provider.get(row.event_id, { deadline }); }
      catch { return { booked: false, reconciled: false, status: row.status, uncertain: true, reason: 'The calendar event could not be read. The stored reservation is unchanged; the owner must check this request.' }; }
      if (!eventMatchesRow(event, row)) return { booked: false, reconciled: false, status: row.status, mismatch: true, reason: 'The calendar event does not match the stored reservation. Nothing was changed; the owner must check this request.' };
      await mark(requestId, 'confirmed');
      return confirmedReceipt(row.event_id, start, end, false);
    },
    rate,
  };
}

export function createLiveBookingHandler({ getDb, env = process.env, provider, now = Date.now, booking = createLiveBooking({ getDb, env, provider, now }) } = {}) {
  return async request => {
    try {
      if (request.method !== 'POST') return json({ error: 'POST required.' }, 405);
      if (!frontdeskSecret(request).some(value => secretMatches(value, env.RECEPTIONIST_WEBHOOK_SECRET))) return json({ error: 'Not authorized.' }, 401);
      if (Number(request.headers.get('content-length') || 0) > 16000) return json({ error: 'Too large.' }, 413);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 16000) return json({ error: 'Too large.' }, 413);
      const input = JSON.parse(raw), callId = clean(input.call_id || input.call?.call_id, 120);
      if (!/^[A-Za-z0-9_:.\-]{1,120}$/.test(callId)) return json({ response: 'A verified call identifier is required. No appointment was reserved.' }, 400);
      if (!['check_availability', 'book_appointment', 'reconcile_booking'].includes(input.function)) return json({ response: 'Unknown booking function.' }, 400);
      if (!booking.configured) return json({ response: JSON.stringify(unavailable()) });
      if (!await booking.rate(callId)) return json({ response: 'Too many booking requests on this call. No additional booking was attempted.' }, 429);
      const args = Array.isArray(input.argument?.parsed) ? input.argument.parsed[0] : input.argument?.parsed;
      if (!args || typeof args !== 'object' || Array.isArray(args)) return json({ response: 'Valid booking arguments are required.' }, 400);
      const result = input.function === 'check_availability' ? await booking.availability({ fromDate: args.fromDate })
        : input.function === 'reconcile_booking' ? await booking.reconcile({ requestId: clean(args.requestId, 180) })
        : await booking.reserve({ ...args, requestId: `${callId}:${hash(String(args.slotStart || '')).slice(0, 16)}` });
      return json({ response: JSON.stringify(result) });
    } catch { return json({ response: 'The booking action could not be verified. No reservation is confirmed.' }, 503); }
  };
}
