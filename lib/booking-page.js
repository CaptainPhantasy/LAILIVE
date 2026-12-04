import { createHash } from 'node:crypto';
import { z } from 'zod';
import { createLiveBooking } from './booking-live.js';
import { describeBookingHours } from './booking-hours.js';
import { ownerRecipients, mailOwners } from './company-record.js';
import { createNoticeLedger } from './owner-notice-ledger.js';
import { companyFacts } from './silent-closer.js';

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
  confirmed: z.literal(true),
}).strict();

export function createBookingPage({ getDb, mail, env = process.env, now = Date.now, booking = createLiveBooking({ getDb, env, now }), log = entry => console.info(JSON.stringify(entry)) } = {}) {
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

  return async request => {
    if (!sameSite(request)) return json({ error: 'Booking is only available on this site.' }, 403);
    let facts;
    try { facts = await companyFacts({ getDb, env }); } catch { return json({ error: 'Booking is unavailable right now.' }, 503); }
    const bookingOn = Boolean(facts.schedule && booking.configured);
    const company = { name: facts.name, color: facts.color, phone: facts.phone, hours: facts.hoursText && facts.schedule ? describeBookingHours(facts.schedule) : '' };

    if (request.method === 'GET') {
      if (!bookingOn) return json({ company, bookingOn: false, slots: [] });
      if (await limited(request)) return json({ company, bookingOn: true, slots: [], error: 'Too many requests from here today. Please call us instead.' }, 429);
      const from = new URL(request.url).searchParams.get('from') || today();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ error: 'Choose a date.' }, 400);
      const result = await booking.availability({ fromDate: from }, { schedule: facts.schedule });
      if (!result.available) return json({ company, bookingOn: true, slots: [], error: result.reason ? 'No times can be shown right now.' : undefined });
      return json({ company, bookingOn: true, timeZone: result.timeZone, slots: result.slots.map(slot => ({ start: slot.start, label: slot.label })) });
    }

    if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
    if (!bookingOn) return json({ booked: false, error: 'Online booking is not available right now.' }, 409);
    if (await limited(request)) return json({ booked: false, error: 'Too many requests from here today. Please call us instead.' }, 429);
    let input;
    try { const raw = await request.text(); if (raw.length > 8000) throw new Error(); input = bookingRequest.parse(JSON.parse(raw)); }
    catch { return json({ booked: false, error: 'Enter your name and a full email address, and confirm the time.' }, 400); }
    const result = await booking.reserve({ slotStart: input.slotStart, name: input.name, email: input.email, phone: input.phone || undefined, approved: true, requestId: `web:${input.requestId}` }, { schedule: facts.schedule, company: facts.name, need: input.need });
    // The engine's reasons are written for Darla's phone agent; the visitor
    // reads the page's own words. Only a real conflict says the time is gone.
    if (!result.booked) {
      const callUs = facts.phone ? `, or call us at ${facts.phone}` : '';
      if (result.conflict) return json({ booked: false, error: 'That time is no longer available. Choose another one.' }, 409);
      const label = at => new Date(at).toLocaleString('en-US', { timeZone: 'America/Indianapolis', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      // Asks the owner, once per request, to check a booking the page could
      // not settle. True when that email reached him, now or on an earlier try.
      const askOwner = async (when, why) => {
        const key = `check:${hash(input.requestId).slice(0, 32)}`;
        try {
          const state = await ledger.claim(key);
          if (state === 'delivered') return true;
          if (state !== 'claimed') return false;
          const delivered = await mailOwners(owners, mail, { subject: `Online booking to check: ${oneLine(input.name)}, ${when}`, body: `${input.name} tried to book ${when} from your Book Online page. ${why}\n\nTheir details:\n${input.name} <${input.email}>${input.phone ? `, ${input.phone}` : ''}${input.need ? `\nWhat they need: ${input.need}` : ''}\n\nCheck the calendar for ${when} and contact them to confirm.` });
          await ledger.settle(key, delivered);
          return delivered;
        } catch (error) { log({ event: 'booking_page_check_notice_failed', error: String(error?.message || error).slice(0, 120) }); return false; }
      };
      // The visitor hears that the owner was asked only once he was.
      const settled = (when, asked) => asked
        ? `We've asked the owner to check ${when} and confirm it with you, so please don't book another time${facts.phone ? `. You can also call us at ${facts.phone}` : ''}.`
        : `${facts.phone ? `Please call us at ${facts.phone}` : 'Please contact us'} to confirm it, and don't book another time.`;
      if (result.detailsChanged) {
        // The first try may already be on the calendar with the earlier
        // details and could not be corrected. Nothing new is booked.
        const when = result.priorStart ? label(result.priorStart) : 'the time first chosen';
        const asked = await askOwner(when, 'The first try could not be confirmed and may already be on your calendar with the details first typed; they then changed their details. Nothing new was booked.');
        return json({ booked: false, held: true, error: `Your first try may already have booked ${when}. ${settled(when, asked)}` }, 409);
      }
      if (result.uncertain) {
        // A first unknown outcome is retried with the same details. A retry
        // that still cannot be verified stops asking for another press.
        if (!result.retried) return json({ booked: false, retrySame: true, error: `We could not confirm that booking. Please press Confirm booking again${callUs}.` }, 503);
        const when = label(input.slotStart);
        const asked = await askOwner(when, 'The booking could not be confirmed with the calendar after a retry, so it may or may not be on your calendar.');
        return json({ booked: false, held: true, error: `We could not complete that booking. ${settled(when, asked)}` }, 503);
      }
      // Nothing reached the calendar: it could not be read or written.
      return json({ booked: false, error: `Our calendar can't be reached right now. Please try again in a moment${callUs}.` }, 503);
    }
    // One owner notice per booking, claimed by its request: a second press of
    // Confirm that finds the booking already made still tells him once.
    // Keyed by the request and its details, so a booking corrected in place
    // tells the owner its corrected details once.
    const key = `book:${hash(`${input.requestId}|${input.name}|${input.email}|${input.phone || ''}`).slice(0, 32)}`;
    try {
      if (await ledger.claim(key) === 'claimed') {
        const delivered = await mailOwners(owners, mail, { subject: `Online booking${result.corrected ? ' (details corrected)' : ''}: ${oneLine(input.name)}, ${result.label}`, body: `${input.name} <${input.email}>${input.phone ? `, ${input.phone}` : ''} booked ${result.label} from your Book Online page. It is on your calendar.${input.need ? `\n\nWhat they need: ${input.need}` : ''}` });
        await ledger.settle(key, delivered);
        if (!delivered) log({ event: 'booking_page_notice_failed' });
      }
    } catch (error) { log({ event: 'booking_page_notice_failed', error: String(error?.message || error).slice(0, 120) }); }
    return json({ booked: true, label: result.label, start: result.start, invitationRequested: Boolean(result.invitationRequested) });
  };
}
