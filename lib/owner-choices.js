// What the owner can do with each item in the Private workspace, beyond opening it.
// Shared by the server (lib/owner-marks.js) and the page (src/owner/app.js), so the
// buttons offered and the choices accepted are one list.
//
// Every item, whatever it is, can be pinned to the top of its list, snoozed until a
// day you pick, given a private note, and closed with an outcome. A closed item keeps
// its record, moves under "Closed" (or "Trash"), says what was decided and when, and
// Reopen (or Restore) puts it back. Nothing here deletes a record.
//
// The outcomes depend on what the item is and where it stands. `when` reads the item
// as the workspace lists it (status, kind) and says whether the outcome fits now.
const OPEN_JOB = job => !['done', 'cancelled', 'draft'].includes(job.status);
const TRASH = { mark: 'trashed', label: 'Move to Trash', said: 'In Trash', trash: true };
export const CHOICES = {
  inquiry: [
    { mark: 'done', label: 'Done', said: 'Done' },
    { mark: 'won', label: 'Won, became work', said: 'Won' },
    { mark: 'lost', label: 'Lost', said: 'Lost' },
    { mark: 'not_a_fit', label: 'Not a fit', said: 'Not a fit' },
    { mark: 'cancelled', label: 'Cancelled by the customer', said: 'Cancelled by the customer' },
    { mark: 'not_a_lead', label: 'Not a lead (test or spam)', said: 'Not a lead' },
    TRASH,
  ],
  quote: [
    { mark: 'accepted', label: 'Accepted', said: 'Accepted' },
    { mark: 'declined', label: 'Declined', said: 'Declined' },
    { mark: 'expired', label: 'Expired', said: 'Expired' },
    { mark: 'cancelled', label: 'Withdrawn', said: 'Withdrawn' },
    { mark: 'done', label: 'Done', said: 'Done' },
    TRASH,
  ],
  // A draft can be cancelled; a document already sent has left the building, so it is
  // archived, and a sent quote can also be marked declined. Accepting a sent quote is not
  // a mark: it drafts the job and invoice (lib/quote-work.js), from the workspace's Accept
  // form or the customer's own sign-off. A document on its way out ('sending') offers
  // nothing until it lands.
  document: [
    { mark: 'cancelled', label: 'Cancel this draft', said: 'Cancelled', when: doc => doc.status === 'draft' },
    { mark: 'declined', label: 'Declined', said: 'Declined', when: doc => doc.kind === 'quote' && doc.status === 'sent' },
    { mark: 'archived', label: 'Archive', said: 'Archived', when: doc => ['sent', 'signed'].includes(doc.status) },
    { ...TRASH, when: doc => ['draft', 'sent', 'signed'].includes(doc.status) },
  ],
  // An open invoice is paid (its own Mark paid button) or voided; voiding closes its
  // Stripe pay link so the customer cannot pay it. A paid or void invoice is archived.
  invoice: [
    { mark: 'void', label: 'Void this invoice', said: 'Void', confirm: 'Press again to void it', when: invoice => invoice.status === 'open' },
    { mark: 'written_off', label: 'Write off (will not be paid)', said: 'Written off', confirm: 'Press again to write it off', when: invoice => invoice.status === 'open' },
    { mark: 'archived', label: 'Archive', said: 'Archived', when: invoice => invoice.status !== 'open' },
    { ...TRASH, when: invoice => invoice.status !== 'open' },
  ],
  job: [
    // A job drafted from an accepted quote is scheduled or discarded; it has not happened yet.
    { mark: 'discarded', label: 'Discard this draft job', said: 'Discarded', when: job => job.status === 'draft' },
    { mark: 'completed', label: 'Mark completed', said: 'Completed', when: OPEN_JOB },
    { mark: 'cancelled', label: 'Cancel this job', said: 'Cancelled', when: OPEN_JOB },
    { mark: 'no_show', label: 'Customer no-show', said: 'Customer no-show', when: OPEN_JOB },
    { mark: 'archived', label: 'Archive', said: 'Archived', when: job => job.status === 'done' },
    TRASH,
  ],
  // Activity: calls and messages, bookings and reviews. These outcomes are the owner's own
  // record; none of them contacts anyone or changes the booking or review itself.
  call: [
    { mark: 'handled', label: 'Handled', said: 'Handled' },
    { mark: 'spam', label: 'Spam', said: 'Spam' },
    TRASH,
  ],
  booking: [
    { mark: 'no_show', label: 'Customer no-show', said: 'Customer no-show' },
    { mark: 'archived', label: 'Hide from the list', said: 'Hidden' },
  ],
  review: [
    { mark: 'resolved', label: 'Resolved', said: 'Resolved' },
    { mark: 'archived', label: 'Hide from the list', said: 'Hidden' },
  ],
  // A planned follow-up email for an inquiry or quote, before it is sent.
  followup: [
    { mark: 'stopped', label: 'Stop this email', said: 'Stopped', when: step => ['draft', 'approved'].includes(step.status) },
  ],
};
export const choiceFor = (kind, mark) => (CHOICES[kind] || []).find(choice => choice.mark === mark) || null;
// The outcomes one item offers as it stands now.
export const choicesFor = (kind, item) => (CHOICES[kind] || []).filter(choice => !choice.when || choice.when(item));

// Snooze hides an item from its open list until 8:00 AM Indiana time on the day chosen.
export const SNOOZES = [
  { until: 'tomorrow', label: 'Until tomorrow' },
  { until: 'monday', label: 'Until next Monday' },
  { until: 'month', label: 'For a month' },
];
const ZONE = 'America/Indiana/Indianapolis';
const partsIn = (at, options) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, ...options }).formatToParts(at).map(part => [part.type, part.value]));
function offsetMinutes(at) {
  const p = partsIn(at, { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime()) / 60000;
}
// 8:00 AM Indiana time on an Indiana calendar day (daylight saving included).
function eightOn(year, month, day) {
  const guess = new Date(Date.UTC(year, month - 1, day, 8));
  return new Date(guess.getTime() - offsetMinutes(guess) * 60000);
}
export function snoozeUntil(until, now = new Date()) {
  const today = partsIn(now, { year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
  const y = +today.year, m = +today.month, d = +today.day;
  const ahead = days => { const t = new Date(Date.UTC(y, m - 1, d + days)); return eightOn(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); };
  if (until === 'tomorrow') return ahead(1);
  if (until === 'monday') { const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(today.weekday); return ahead(((8 - index) % 7) || 7); }
  if (until === 'month') { const t = new Date(Date.UTC(y, m, d)); return eightOn(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()); }
  const picked = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(until || ''));
  if (!picked) return null;
  const at = eightOn(+picked[1], +picked[2], +picked[3]);
  return at.getTime() > now.getTime() ? at : null;
}
