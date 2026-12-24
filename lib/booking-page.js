import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { createLiveBooking } from './booking-live.js';
import { describeBookingHours } from './booking-hours.js';
import { ownerRecipients, mailOwners } from './company-record.js';
import { createNoticeLedger } from './owner-notice-ledger.js';
import { companyFacts } from './silent-closer.js';
import { createTexting } from './texting.js';
import { TEXTS, consentWording, hourLabel, readablePhone, textablePhone, textingSignupShown, wordingVersion } from './texting-rules.js';
import { PRIVACY_PATH, TERMS_PATH } from './texting-terms.js';

// Book Online: the page a client links to from its website (/book/ on its own
// deployment). It shows only the times the client's real calendar has free and
// books one with the same engine Darla uses on the phone. The visitor sees a
// summary and presses Confirm before anything is written.

const hash = value => createHash('sha256').update(String(value)).digest('hex');
const oneLine = text => String(text || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);

export const bookingRequest = z.object({
  requestId: z.string().uuid(),
  slotStart: z.string().max(40),
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().max(40).optional().default(''),
  need: z.string().trim().max(500).optional().default(''),
  // The texting box beside the phone number: never required, and it starts unticked. The
  // version names the exact sentence the visitor saw.
  textConsent: z.boolean().optional().default(false),
  textVersion: z.string().max(40).optional().default(''),
  confirmed: z.literal(true),
}).strict();

export function createBookingPage({ getDb, mail, env = process.env, now = Date.now, booking = createLiveBooking({ getDb, env, now }), log = entry => console.info(JSON.stringify(entry)), texting = createTexting({ getDb, env, now, log }) } = {}) {
  const owners = ownerRecipients({ getDb, env, now });
  const ledger = createNoticeLedger({ getDb });
  const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const today = () => new Date(now()).toLocaleDateString('en-CA', { timeZone: 'America/Indianapolis' });

  // The page posts from its own deployment; anything else is refused.
  const sameSite = request => {
    const origin = request.headers.get('origin');
    if (!origin) return request.method === 'GET';
    const own = new URL(request.url).origin;
    const extra = String(env.FRONTDESK_PUBLIC_ORIGIN || '').replace(/\/$/, '');
    return origin === own || (extra && origin === extra);
  };
  const limited = async request => {
    const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
    try { return ip ? !await booking.rate(`book-ip:${hash(ip).slice(0, 24)}`) : false; } catch { return false; }
  };

  // The page's own record of each booking key: the details the visitor last
  // confirmed, so a later "what happened" check can tell the owner who it was.
  let ready;
  const ensure = () => ready ||= getDb().execute(sql`CREATE TABLE IF NOT EXISTS legacy_book_requests (request_id text PRIMARY KEY, slot_start text NOT NULL, name text NOT NULL, email text NOT NULL, phone text NOT NULL DEFAULT '', need text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now())`)
    .then(() => getDb().execute(sql`ALTER TABLE legacy_book_requests ADD COLUMN IF NOT EXISTS text_consent boolean NOT NULL DEFAULT false`))
    .then(() => getDb().execute(sql`ALTER TABLE legacy_book_requests ENABLE ROW LEVEL SECURITY`)).catch(error => { ready = null; throw error; });
  const remember = async input => { await ensure(); await getDb().execute(sql`INSERT INTO legacy_book_requests(request_id,slot_start,name,email,phone,need,text_consent,updated_at) VALUES (${input.requestId},${input.slotStart},${input.name},${input.email},${input.phone || ''},${input.need || ''},${input.textConsent === true},${new Date(now()).toISOString()}::timestamptz) ON CONFLICT (request_id) DO UPDATE SET slot_start=EXCLUDED.slot_start,name=EXCLUDED.name,email=EXCLUDED.email,phone=EXCLUDED.phone,need=EXCLUDED.need,text_consent=EXCLUDED.text_consent,updated_at=${new Date(now()).toISOString()}::timestamptz`); };
  const recall = async requestId => { await ensure(); const row = (await getDb().execute(sql`SELECT * FROM legacy_book_requests WHERE request_id=${requestId}`)).rows[0]; return row && { requestId, slotStart: row.slot_start, name: row.name, email: row.email, phone: row.phone, need: row.need, textConsent: row.text_consent === true, updatedAt: row.updated_at }; };
  // Records a ticked texting box, in the exact words the page showed. Words that have changed
  // since the page was opened, or a number that cannot be texted, record nothing: the booking
  // goes ahead and no text is ever sent on it. Unticking the box on a corrected booking takes
  // that booking's yes back.
  const keepConsent = async (input, company) => {
    const phone = textablePhone(input.phone), wording = consentWording(company);
    const agreed = input.textConsent && textingSignupShown(env) && Boolean(phone) && input.textVersion === wordingVersion(wording);
    const before = await recall(input.requestId).catch(() => null);
    const was = before?.textConsent ? textablePhone(before.phone) : '', is = agreed ? phone : '';
    // Only a change is written, each as its own entry. The same Confirm sent again changes
    // nothing, so it can never undo a STOP that came in between.
    if (was !== is) {
      const ref = `${input.requestId}:${randomUUID()}`;
      if (was) await texting.recordConsent({ phone: was, state: 'withdrawn', source: 'book_online', ref });
      if (is) await texting.recordConsent({ phone: is, state: 'given', source: 'book_online', ref, wording });
    }
    return agreed;
  };
  const label = at => new Date(at).toLocaleString('en-US', { timeZone: 'America/Indianapolis', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  // A booking on the calendar with the details first typed, which could not be
  // corrected to the ones the visitor confirmed since.
  const correctionHeld = at => ({ state: 'held', kind: 'correction', when: at, lead: `Your booking for ${label(at)} is on our calendar with the details you first entered, but we couldn't update it with your changes.`, why: 'It is on your calendar with the details first typed. They then corrected their details, and the calendar could not be updated, so the invitation may still go to the first address.' });

  // One answer per recorded outcome, for a Confirm and for a later check of
  // the same key alike. The visitor is told only what the record says, and
  // the owner is emailed at most once per outcome (claimed in the ledger).
  const answer = async (outcome, input, facts) => {
    const callUs = facts.phone ? `, or call us at ${facts.phone}` : '';
    const notify = async (key, message) => {
      try {
        const state = await ledger.claim(key);
        if (state === 'delivered') return true;
        if (state !== 'claimed') return false;
        const delivered = await mailOwners(owners, mail, message);
        await ledger.settle(key, delivered);
        if (!delivered) log({ event: 'booking_page_notice_failed', key: key.split(':')[0] });
        return delivered;
      } catch (error) { log({ event: 'booking_page_notice_failed', error: String(error?.message || error).slice(0, 120) }); return false; }
    };
    const details = `${input.name} <${input.email}>${input.phone ? `, ${input.phone}` : ''}`;
    if (outcome.state === 'booked') {
      // Keyed by the request and every detail, so a booking corrected in place
      // tells the owner its corrected details once.
      await notify(`book:${hash(`${input.requestId}|${input.name}|${input.email}|${input.phone || ''}|${input.need || ''}`).slice(0, 32)}`, { subject: `Online booking${outcome.corrected ? ' (details corrected)' : ''}: ${oneLine(input.name)}, ${outcome.label}`, body: `${details} booked ${outcome.label} from your Book Online page. It is on your calendar.${input.need ? `\n\nWhat they need: ${input.need}` : ''}` });
      const text = input.textConsent ? await texting.send({ key: `book:${hash(`${input.requestId}|${outcome.start}|${textablePhone(input.phone)}`).slice(0, 32)}`, kind: 'booking_confirmation', phone: input.phone, body: TEXTS.booked(facts.name, outcome.label, facts.phone || readablePhone(env.FRONTDESK_SMS_FROM)), expiresAt: outcome.start }) : null;
      return json({ booked: true, label: outcome.label, start: outcome.start, invitationRequested: Boolean(outcome.invitationRequested), ...(text?.state === 'queued' ? { text: 'later', textAfter: hourLabel(text.hours.opens) } : text?.state === 'accepted' ? { text: 'now' } : {}) });
    }
    if (outcome.state === 'conflict') return json({ booked: false, error: 'That time is no longer available. Choose another one.' }, 409);
    if (outcome.state === 'pending') return json({ booked: false, pending: true, error: 'Checking that booking with the calendar.' }, 202);
    if (outcome.state === 'failed') return json({ booked: false, failed: true, error: `That booking didn't go through, and nothing was booked. Press Confirm booking to try again${callUs}.` });
    if (outcome.state === 'unreachable') return json({ booked: false, error: `Our calendar can't be reached right now. Please try again in a moment${callUs}.` }, 503);
    // Held: the record cannot be settled without the owner. He is asked once;
    // the visitor hears that he was only when that email went.
    const when = outcome.when ? label(outcome.when) : 'the time first chosen';
    // Once per request and kind of hold, so a later, different hold (a failed
    // correction after an unconfirmed first try) still reaches the owner.
    const asked = await notify(`check:${hash(`${input.requestId}|${outcome.kind || 'unknown'}`).slice(0, 32)}`, { subject: `Online booking to check: ${oneLine(input.name)}, ${when}`, body: `${input.name} tried to book ${when} from your Book Online page. ${outcome.why}\n\nTheir details:\n${details}${input.need ? `\nWhat they need: ${input.need}` : ''}\n\nCheck the calendar for ${when} and contact them to confirm.` });
    const next = asked
      ? `We've asked the owner to check ${when} and confirm it with you, so please don't book another time${facts.phone ? `. You can also call us at ${facts.phone}` : ''}.`
      : `${facts.phone ? `Please call us at ${facts.phone}` : 'Please contact us'} to confirm it, and don't book another time.`;
    return json({ booked: false, held: true, error: `${outcome.lead} ${next}` }, outcome.status || 409);
  };

  return async request => {
    if (!sameSite(request)) return json({ error: 'Booking is only available on this site.' }, 403);
    let facts;
    try { facts = await companyFacts({ getDb, env }); } catch { return json({ error: 'Booking is unavailable right now.' }, 503); }
    const bookingOn = Boolean(facts.schedule && booking.configured);
    const company = { name: facts.name, color: facts.color, phone: facts.phone, hours: facts.hoursText && facts.schedule ? describeBookingHours(facts.schedule) : '' };
    const wording = consentWording(facts.name);
    const signup = textingSignupShown(env) ? { texting: { wording, version: wordingVersion(wording), terms: TERMS_PATH, privacy: PRIVACY_PATH, started: texting.on === true } } : {};

    // "What happened to key X": the page asks this after a Confirm whose
    // answer it did not get. It settles the record and never books.
    const asked = request.method === 'GET' ? new URL(request.url).searchParams.get('request') : null;
    if (asked !== null) {
      if (!bookingRequest.shape.requestId.safeParse(asked).success) return json({ error: 'Unknown booking.' }, 400);
      if (!booking.configured) return json({ booked: false, error: 'Online booking is not available right now.' }, 409);
      let input;
      try { input = await recall(asked); } catch { return json({ booked: false, pending: true }, 202); }
      if (!input) return answer({ state: 'failed' }, { requestId: asked }, facts);
      const settled = await booking.settle({ requestId: `web:${asked}`, expect: input });
      if (settled.correctionFailed) return answer(correctionHeld(settled.start), input, facts);
      if (settled.state === 'none') return answer({ state: 'failed' }, input, facts);
      if (settled.state === 'unknown') return answer({ state: 'held', when: settled.start || input.slotStart, lead: 'We could not complete that booking.', why: 'The calendar could not confirm whether it went through, so it may or may not be on your calendar.', status: 503 }, input, facts);
      return answer(settled, input, facts);
    }

    if (request.method === 'GET') {
      if (!bookingOn) return json({ company, bookingOn: false, slots: [] });
      if (await limited(request)) return json({ company, bookingOn: true, slots: [], error: 'Too many requests from here today. Please call us instead.' }, 429);
      const from = new URL(request.url).searchParams.get('from') || today();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ error: 'Choose a date.' }, 400);
      const result = await booking.availability({ fromDate: from }, { schedule: facts.schedule });
      if (!result.available) return json({ company, bookingOn: true, slots: [], error: result.reason ? 'No times can be shown right now.' : undefined });
      return json({ company, ...signup, bookingOn: true, timeZone: result.timeZone, slots: result.slots.map(slot => ({ start: slot.start, label: slot.label })) });
    }

    if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
    if (!bookingOn) return json({ booked: false, error: 'Online booking is not available right now.' }, 409);
    if (await limited(request)) return json({ booked: false, error: 'Too many requests from here today. Please call us instead.' }, 429);
    let input;
    try { const raw = await request.text(); if (raw.length > 8000) throw new Error(); input = bookingRequest.parse(JSON.parse(raw)); }
    catch { return json({ booked: false, error: 'Enter your name and a full email address, and confirm the time.' }, 400); }
    try { input.textConsent = await keepConsent(input, facts.name); }
    catch (error) { input.textConsent = false; log({ event: 'booking_page_text_consent_failed', name: String(error?.name || 'Error').slice(0, 40) }); }
    try { await remember(input); } catch { return json({ booked: false, error: 'Booking is unavailable right now. Please try again in a moment.' }, 503); }
    const result = await booking.reserve({ slotStart: input.slotStart, name: input.name, email: input.email, phone: input.phone || undefined, approved: true, requestId: `web:${input.requestId}` }, { schedule: facts.schedule, company: facts.name, need: input.need, correctable: true });
    // The engine's reasons are written for Darla's phone agent; the visitor
    // reads the page's own words, chosen by the recorded outcome.
    if (result.booked) return answer({ state: 'booked', ...result }, input, facts);
    if (result.conflict) return answer({ state: 'conflict' }, input, facts);
    if (result.correctionFailed) return answer(correctionHeld(result.priorStart), input, facts);
    if (result.detailsChanged) return answer({ state: 'held', kind: 'changed', when: result.priorStart, lead: `Your first try may already have booked ${result.priorStart ? label(result.priorStart) : 'the time first chosen'}.`, why: 'The first try could not be confirmed and may already be on your calendar with the details first typed; they then changed their details. Nothing new was booked.' }, input, facts);
    if (result.unknown) return answer({ state: 'held', when: input.slotStart, lead: 'We could not complete that booking.', why: 'The calendar could not confirm whether it went through, so it may or may not be on your calendar.', status: 503 }, input, facts);
    if (result.uncertain) return answer({ state: 'pending' }, input, facts);
    // Nothing reached the calendar: it could not be read or written.
    return answer({ state: 'unreachable' }, input, facts);
  };
}
