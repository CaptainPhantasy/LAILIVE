// What the workspace knows before the owner looks: every record in one shape, which screen
// and group it stands in, what needs the owner and why, the money, and search. Built only
// from what the server already sent (app.js loads it), with no browser in it, so it is
// checked by test/owner-screens.test.js.
import { SCREENS } from '../../lib/owner-menu.js';

const ZONE = 'America/Indiana/Indianapolis', DAY = 86400000;
export const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const cap = text => text ? text[0].toUpperCase() + text.slice(1) : '';
const show = (at, options) => new Date(at).toLocaleString('en-US', { timeZone: ZONE, ...options });
export const dayOf = at => new Date(at).toLocaleDateString('en-CA', { timeZone: ZONE });
// Whole calendar days in Indiana from one moment to another.
export const daysBetween = (from, to) => Math.round((Date.parse(`${dayOf(to)}T12:00Z`) - Date.parse(`${dayOf(from)}T12:00Z`)) / DAY);
export const time = at => show(at, { hour: 'numeric', minute: '2-digit' });
export const hourOf = at => Number(show(at, { hour: 'numeric', hourCycle: 'h23' }));
export const longDate = at => show(at, { weekday: 'long', month: 'long', day: 'numeric' });
export const shortDate = (at, now = Date.now()) => show(at, { month: 'short', day: 'numeric', ...(dayOf(at).slice(0, 4) === dayOf(now).slice(0, 4) ? {} : { year: 'numeric' }) });
// A plain date from the server ("2026-12-31") has no time zone; noon keeps it on its own day.
export const noon = date => date ? `${String(date).slice(0, 10)}T17:00:00Z` : null;
export function dayWord(at, now) {
  const n = daysBetween(now, at);
  return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 1 && n < 7 ? show(at, { weekday: 'long' }) : shortDate(at, now);
}
export function ago(at, now) {
  const mins = Math.max(0, Math.round((now - new Date(at)) / 60000)), n = -daysBetween(now, at);
  return n <= 0 ? (mins < 2 ? 'just now' : mins < 60 ? `${mins} minutes ago` : plural(Math.round(mins / 60), 'hour') + ' ago') : n === 1 ? 'yesterday' : n < 14 ? `${n} days ago` : `on ${shortDate(at, now)}`;
}
export const when = (at, now) => `${dayWord(at, now)} at ${time(at)}`;
export const evening = now => hourOf(now) >= 18;

/* ---------- Every record in one shape ---------- */
// key is its address on the page; kind and id are what lib/owner-marks.js knows it by.
export const GROUPS = {
  inquiries: ['Waiting for your reply', 'You sent them a quote'],
  activity: ['Calls and messages', 'Reviews', 'Follow-up emails'],
  jobs: ['How did it go?', 'Today', 'Needs a day', 'Coming up'],
  quotes: ['Ready to look over', 'They said yes', 'Waiting for an answer', 'Follow-ups on quotes you sent'],
  invoices: ['Paid, but the card link still works', 'Ready to send', 'Late', 'Not due yet', 'When the job is done'],
  documents: ['Ready to look over', 'Sent', 'Signed'],
  contacts: [''],
};
const KINDS = { field_report: 'Field report', letter: 'Letter', board_request: 'Board memo', invoice: 'Invoice', quote: 'Quote' };
export const kindName = kind => KINDS[kind] || cap(String(kind).replaceAll('_', ' '));
const lower = value => String(value || '').trim().toLowerCase();
const RATING = review => review.rating ? `${review.rating} out of 5` : { draft: 'Request not sent', approved: 'Asked', opened: 'Opened it', needs_feedback: 'Rated it' }[review.status] || cap(String(review.status || '').replaceAll('_', ' '));
export const jobState = status => ({ draft: 'Not on the schedule', scheduled: 'Scheduled', en_route: 'On the way', on_site: 'On site', working: 'Working', done: 'Done', cancelled: 'Cancelled' })[status] || cap(String(status).replaceAll('_', ' '));
export const stepState = status => ({ draft: 'Waits for your approval', approved: 'Goes out by itself', sent: 'Sent', cancelled: 'Stopped', held: 'Not sent' })[status] || cap(String(status));

export function createBook(data, marks = new Map(), now = Date.now()) {
  now = Number(now);
  const answers = data.status?.company?.receptionist || 'your receptionist';
  const items = [], accepted = data.work?.accepted || [], documents = data.documents?.documents || [], invoices = data.invoices?.invoices || [];
  const add = item => {
    const mark = item.kind ? marks.get(`${item.kind}:${item.id}`) : null;
    const state = mark?.trash ? 'trash' : mark?.mark ? 'closed' : mark?.snoozedUntil ? 'snoozed' : item.over ? 'closed' : 'open';
    items.push({ sub: '', meta: '', aside: '', bad: false, group: '', email: '', phone: '', words: '', at: 0, ...item, mark, state });
  };
  const sentTo = new Map();
  // Only a new quote counts as answering someone: an invoice for older work can go out by itself
  // and says nothing about what they wrote.
  for (const doc of documents) if (doc.kind === 'quote' && !doc.revises && doc.recipient && doc.deliveredAt) sentTo.set(lower(doc.recipient), Math.max(sentTo.get(lower(doc.recipient)) || 0, Date.parse(doc.deliveredAt)));

  // An invoice may carry only an email address; the name comes from any record of the same address.
  const names = new Map();
  for (const [email, name] of [...(data.jobs?.jobs || []).map(x => [x.email, x.customer]), ...(data.inquiries?.inquiries || []).map(x => [x.email, x.name]), ...(data.inquiries?.quotes || []).map(x => [x.email, x.name]), ...documents.map(x => [x.recipient, x.client]), ...accepted.map(x => [x.recipient, x.customer])]) if (lower(email) && name && !/@/.test(name) && !names.has(lower(email))) names.set(lower(email), name);

  for (const x of data.inquiries?.inquiries || []) {
    const answered = (sentTo.get(lower(x.email)) || 0) > Date.parse(x.createdAt);
    add({ key: `i-${x.id}`, kind: 'inquiry', id: x.id, screen: 'inquiries', group: GROUPS.inquiries[answered ? 1 : 0], title: x.name || x.email, sub: x.message, meta: cap(ago(x.createdAt, now)), email: lower(x.email), words: `${x.company} ${x.email}`, at: Date.parse(x.createdAt), answered, raw: x });
  }
  for (const x of data.inquiries?.quotes || []) add({ key: `f-${x.id}`, kind: 'quote', id: x.id, screen: 'quotes', group: GROUPS.quotes[3], title: x.name || x.email, sub: x.message, meta: cap(ago(x.createdAt, now)), email: lower(x.email), words: `${x.company} ${x.email}`, at: Date.parse(x.createdAt), raw: x });

  /* Calls, reviews and follow-up emails */
  for (const x of data.activity?.calls || []) {
    const email = /@/.test(x.contact || '') ? lower(x.contact) : '', phone = email ? '' : x.contact || '';
    add({ key: `k-${x.id}`, kind: 'call', id: String(x.id), screen: 'activity', group: GROUPS.activity[0], title: x.visitor_name || x.contact || (x.channel === 'phone' ? 'Caller' : 'Website visitor'), sub: x.summary || x.question || '', meta: cap(ago(x.created_at, now)), aside: x.kind === 'unanswered_question' ? `${cap(answers)} had no answer` : x.channel === 'phone' ? 'by phone' : 'on your website', email, phone, words: `${x.question || ''} ${x.contact || ''}`, at: Date.parse(x.created_at), raw: x });
  }
  for (const x of data.activity?.reviews || []) add({ key: `r-${x.id}`, kind: 'review', id: String(x.id), screen: 'activity', group: GROUPS.activity[1], title: x.customer_name, sub: x.feedback || (x.rating ? 'No words with it' : 'No answer yet'), meta: RATING(x), aside: ago(x.created_at, now), bad: x.rating > 0 && x.rating < 4, words: x.job_id || '', at: Date.parse(x.created_at), raw: x });
  for (const x of data.activity?.followups || []) add({ key: `e-${x.id}`, kind: 'followup', id: String(x.id), screen: 'activity', group: GROUPS.activity[2], title: x.name || x.email || 'Follow-up', sub: x.subject, meta: stepState(x.status), aside: ['draft', 'approved'].includes(x.status) ? `due ${dayWord(x.due_at, now)}` : shortDate(x.due_at, now), over: !['draft', 'approved', 'held'].includes(x.status), email: lower(x.email), words: x.email || '', at: Date.parse(x.due_at), raw: x });

  /* Jobs, and appointments people booked themselves */
  for (const x of data.jobs?.jobs || []) {
    const at = x.scheduledAt ? Date.parse(x.scheduledAt) : 0, over = ['done', 'cancelled'].includes(x.status), past = at && at < now && x.status === 'scheduled';
    const group = x.status === 'draft' || !at ? 2 : dayOf(at) === dayOf(now) && !(past && now - at > 2 * 3600000) ? 1 : past || at < now ? 0 : 3;
    add({ key: `v-${x.jobId}`, kind: 'job', id: x.jobId, screen: 'jobs', group: GROUPS.jobs[group], title: x.customer, sub: [x.service, x.jobId].filter(Boolean).join(' · '), meta: !at ? 'No day yet' : dayOf(at) === dayOf(now) ? time(at) : cap(dayWord(at, now)), aside: over || !['scheduled', 'draft'].includes(x.status) ? jobState(x.status) : at && dayOf(at) !== dayOf(now) ? time(at) : '', over, email: lower(x.email), phone: x.phone || '', words: `${x.address || ''} ${x.technician || ''} ${x.notes || ''} ${x.source || ''}`, at, up: true, raw: x });
  }
  for (const x of data.activity?.bookings || []) {
    const at = Date.parse(x.starts_at), over = Date.parse(x.ends_at) < now || !['confirmed', 'pending', 'uncertain'].includes(x.status);
    add({ key: `o-${encodeURIComponent(x.request_id)}`, kind: 'booking', id: String(x.request_id), screen: 'jobs', group: GROUPS.jobs[dayOf(at) === dayOf(now) ? 1 : 3], title: x.name || 'Appointment', sub: x.need || 'Booked by the customer', meta: dayOf(at) === dayOf(now) ? time(at) : cap(dayWord(at, now)), aside: x.status !== 'confirmed' ? ({ pending: 'being confirmed', uncertain: 'check your calendar', released: 'not kept' }[x.status] || x.status) : dayOf(at) === dayOf(now) ? 'booked' : time(at), over, email: lower(x.email), phone: x.phone || '', words: x.email || '', at, up: true, raw: x });
  }

  /* Quotes: the document, and the work it became once it was accepted */
  const byQuote = new Map(accepted.map(quote => [quote.quote, quote])), quotes = documents.filter(doc => doc.kind === 'quote');
  // Every version of a quote points at the first one. A version is replaced once a later one
  // has gone out or was accepted; a new price still being written or waited on is not.
  const replacedBy = doc => quotes.some(other => other !== doc && (other.revises || other.id) === (doc.revises || doc.id) && Date.parse(other.createdAt) > Date.parse(doc.createdAt) && (['sent', 'signed'].includes(other.status) || byQuote.has(other.id))) || accepted.some(quote => quote.root === doc.id && quote.quote !== doc.id);
  const quoteItem = (doc, work) => {
    const total = work?.totalCents, sent = doc?.deliveredAt || doc?.createdAt, quiet = sent ? daysBetween(sent, now) : 0;
    const id = doc?.id || work.quote, status = doc?.status || 'signed', ranOut = doc?.until && noon(doc.until) && Date.parse(noon(doc.until)) < now - DAY / 2;
    const replaced = !work && Boolean(doc) && replacedBy(doc);
    const yes = Boolean(work) || status === 'signed';
    add({ key: `q-${id}`, kind: 'document', id, screen: 'quotes', group: GROUPS.quotes[status === 'draft' ? 0 : yes ? 1 : 2], title: work?.customer || doc?.client || names.get(lower(doc?.recipient)) || doc?.recipient || doc?.title, sub: [doc?.title || work?.title, doc?.reference || work?.reference].filter(Boolean).join(' · '), meta: total != null ? money(total) : '', aside: work?.status === 'awaiting_honour' ? 'after its date' : work ? `yes ${ago(work.acceptedAt, now)}` : status === 'draft' ? 'not sent' : status === 'sending' ? 'going out now' : replaced ? 'replaced' : ranOut ? 'ran out' : status === 'sent' ? `sent ${ago(sent, now)}` : status, over: status === 'cancelled' || replaced, email: lower(doc?.recipient || work?.recipient), words: `${doc?.recipient || work?.recipient || ''} ${(doc?.items || []).map(line => line.description).join(' ')} ${(work?.jobs || []).map(job => job.jobId).join(' ')}`, at: Date.parse(work?.acceptedAt || sent || 0), quiet: status === 'sent' && !yes && !replaced ? quiet : 0, raw: doc, work });
  };
  for (const doc of documents) if (doc.kind === 'quote') quoteItem(doc, byQuote.get(doc.id));
  for (const work of accepted) if (!documents.some(doc => doc.id === work.quote)) quoteItem(null, work);

  /* Invoices: drafts that wait for Send, then what is owed */
  const jobsOf = new Map(accepted.flatMap(quote => quote.invoices.map(invoice => [invoice.id, { quote, invoice }])));
  const billed = new Set(invoices.map(invoice => invoice.documentId));
  for (const x of invoices) {
    const doc = documents.find(d => d.id === x.documentId), from = jobsOf.get(x.documentId), open = x.status === 'open', late = open && x.daysLate > 0;
    add({ key: `b-${x.documentId}`, kind: 'invoice', id: x.documentId, screen: 'invoices', group: open ? GROUPS.invoices[late ? 2 : 3] : x.payLinkOpen ? GROUPS.invoices[0] : '', title: from?.quote.customer || doc?.client || names.get(lower(x.recipient)) || x.recipient || 'No customer email', sub: [x.title, doc?.reference || from?.invoice.reference].filter(Boolean).join(' · '), meta: money(open ? x.owedCents : x.amountCents), aside: open ? (late ? `${plural(x.daysLate, 'day')} late` : `due ${dayWord(noon(x.dueDate), now)}`) : x.status === 'paid' ? (x.paidAt ? `paid ${ago(x.paidAt, now)}` : 'paid') : x.status === 'void' ? 'nothing owed' : x.status, bad: late || Boolean(x.payLinkOpen), paid: x.status === 'paid', over: !open && !x.payLinkOpen, email: lower(x.recipient), words: x.recipient, at: Date.parse(open ? noon(x.dueDate) : x.paidAt || noon(x.dueDate)), up: open, raw: x, doc, work: from?.quote });
  }
  for (const doc of documents) {
    if (doc.kind === 'quote' || billed.has(doc.id)) continue;
    const from = doc.kind === 'invoice' ? jobsOf.get(doc.id) : null, bill = doc.kind === 'invoice' && doc.status === 'draft';
    // A drafted invoice whose job is still ahead waits for the job, not for the owner. Billed per
    // visit, it waits for its own visit only (the same rule as jobDone in lib/quote-work.js).
    const early = bill && from && from.invoice.kind === 'invoice' && from.quote.jobs.some(job => !['done', 'cancelled'].includes(job.status) && (from.quote.billing !== 'visit' || job.visit === from.invoice.visit));
    add({ key: `d-${doc.id}`, kind: 'document', id: doc.id, screen: bill ? 'invoices' : 'documents', group: bill ? GROUPS.invoices[early ? 4 : 1] : GROUPS.documents[doc.status === 'draft' ? 0 : doc.status === 'signed' ? 2 : 1], title: bill ? from?.quote.customer || doc.client || doc.recipient || doc.title : doc.title, sub: bill ? [doc.title, doc.reference].filter(Boolean).join(' · ') : [kindName(doc.kind), doc.client || doc.recipient, doc.reference].filter(Boolean).join(' · '), meta: from ? money(from.invoice.amountCents) : cap(ago(doc.deliveredAt || doc.createdAt, now)), aside: doc.status === 'draft' ? (early ? 'when the job is done' : 'not sent') : doc.status === 'sending' ? 'going out now' : doc.status, over: doc.status === 'cancelled', email: lower(doc.recipient), words: doc.recipient, at: Date.parse(doc.deliveredAt || doc.createdAt), early, raw: doc, work: from?.quote, line: from?.invoice });
  }

  for (const x of data.contacts?.contacts || []) {
    const of = kind => x.identifiers.find(id => id.kind === kind)?.value || '', primary = of('name') || of('company') || x.identifiers[0]?.value || 'Visitor';
    add({ key: `w-${x.visitorId}`, screen: 'contacts', title: primary, sub: x.pages.length ? `Looked at ${x.pages.join(', ')}` : '', meta: cap(ago(x.lastSeen, now)), email: lower(of('email')), phone: of('phone'), words: x.identifiers.map(id => id.value).join(' '), at: Date.parse(x.lastSeen), raw: x });
  }

  const byKey = new Map(items.map(item => [item.key, item]));
  // The company's own receptionist, by the name in its record.
  return { items, now, get: key => byKey.get(key) || null, data, evening: evening(now), answers };
}

/* ---------- Lists ---------- */
export const TABS = [['open', 'Open'], ['paid', 'Paid'], ['snoozed', 'For later'], ['closed', 'Finished'], ['trash', 'Trash']];
export const tabOf = item => item.state === 'closed' && item.paid && !item.mark?.mark ? 'paid' : item.state;
export function listed(book, screen, tab = 'open') {
  const groups = GROUPS[screen] || [''];
  return book.items.filter(item => item.screen === screen && tabOf(item) === tab).sort((a, b) =>
    (tab === 'open' ? groups.indexOf(a.group) - groups.indexOf(b.group) : 0)
    || Number(Boolean(b.mark?.pinned)) - Number(Boolean(a.mark?.pinned))
    || (tab === 'open' && a.up && b.up ? a.at - b.at : b.at - a.at));
}

/* ---------- What needs the owner, the most pressing first ---------- */
// The urgent words are a word list, not a guess by a model: the row shows the message itself.
const URGENT = /\b(leak(s|ing|ed)?|flood(s|ing|ed)?|burst|overflow(s|ing)?|sewage|no (heat|water|power)|emergency|urgent(ly)?|asap|right away|immediately|site is down|website is down)\b/i;
const CALM = /\b(no (rush|hurry)|not urgent|isn[’']t urgent|whenever (you|it)|not an emergency)\b/i;
const OLD = 14;
export function reasons(book) {
  const list = [], { now } = book;
  const add = (item, rank, why, act, more = {}) => { if (item.state === 'open') list.push({ key: item.key, item, rank, why, act, about: '', waits: '', bad: false, ...more }); };
  // Something from weeks ago is still said, once, but never ahead of today's.
  const aged = (item, rank, limit = OLD) => { const days = daysBetween(item.at, now); return days > limit ? { rank: 90, waits: `From ${shortDate(item.at, now)}. Close it if it’s settled.` } : { rank }; };
  for (const item of book.items) {
    const x = item.raw;
    if (item.kind === 'inquiry' && !item.answered) {
      const calm = CALM.test(x.message), hot = !calm && URGENT.test(x.message) && daysBetween(item.at, now) <= 3, found = hot && x.message.match(URGENT)[0].toLowerCase(), old = aged(item, calm ? 70 : 18);
      add(item, hot ? 1 : old.rank, hot ? `Sounds urgent: “${found}”` : calm ? 'New inquiry, no rush' : `New inquiry, ${ago(item.at, now)}`, 'reply', { bad: Boolean(hot), about: x.message, waits: old.waits || (calm ? 'No rush, in their own words.' : '') });
    }
    if (item.kind === 'review' && x.rating > 0 && x.rating < 4) { const old = aged(item, 5); add(item, old.rank, `${x.rating} out of 5`, 'review', { bad: true, about: x.feedback || 'They left no words with it.', waits: old.waits }); }
    if (item.kind === 'call') { const old = aged(item, x.kind === 'unanswered_question' ? 30 : 10); add(item, old.rank, x.kind === 'unanswered_question' ? `${cap(book.answers)} had no answer for them` : x.channel === 'phone' ? `Called, ${ago(item.at, now)}` : `Wants to hear from you, ${ago(item.at, now)}`, item.phone ? 'call' : 'open', { about: item.sub, waits: old.waits }); }
    if (item.kind === 'followup' && x.status === 'draft') add(item, 60, 'A follow-up email waits for your approval', 'open', { about: x.subject, waits: 'Nothing goes out until you approve it from the email about it.' });
    if (item.kind === 'job') {
      if (item.group === GROUPS.jobs[0] && !item.over) { const old = aged(item, 4); add(item, old.rank, `How did it go ${dayWord(item.at, now)}?`, 'settle', { about: x.service, waits: old.waits }); }
      if (item.group === GROUPS.jobs[2] && !item.over) add(item, 14, x.status === 'draft' ? 'Said yes, no day yet' : 'Needs a day', 'day', { about: x.service });
    }
    if (item.screen === 'quotes' && item.kind === 'document') {
      const work = item.work, title = x?.title || work?.title;
      if (work?.status === 'awaiting_honour') add(item, 7, 'Said yes after the quote’s date', 'open', { about: `${title}, ${money(work.totalCents)}. You choose: keep the old price, or send a new one.` });
      for (const extra of (work?.extras || []).filter(extra => extra.status === 'pending')) add(item, 11, `Extra work to approve, ${money(extra.cents)}`, 'open', { about: extra.description });
      for (const credit of work?.credits || []) add(item, 23, `Lowered by ${money(credit.cents)} after the invoice went out`, 'open', { about: title });
      if (x?.status === 'draft') add(item, 22, 'Quote ready for you to look over', 'open', { about: title });
      if (item.quiet >= 7) { const old = aged(item, 41, 45); add(item, old.rank, `No answer for ${item.quiet} days`, 'open', { about: title, waits: old.waits || 'A quote can wait a day. A short call often settles it.' }); }
    }
    if (item.key.startsWith('d-') && x.status === 'draft' && !item.early) {
      const bill = item.screen === 'invoices', deposit = item.line?.kind === 'deposit';
      add(item, bill ? (deposit ? 13 : item.work ? 12 : 20) : 24, deposit ? 'Deposit request ready to send' : bill ? (item.work ? 'Job done, ready to bill' : 'Invoice ready for you to look over') : `${kindName(x.kind)} ready for you to look over`, 'open', { about: item.line ? `${x.title}, ${money(item.line.amountCents)}` : x.title });
    }
    if (item.kind === 'invoice' && x.status === 'open' && x.daysLate > 0) add(item, 21, `Owes ${money(x.owedCents)}, ${plural(x.daysLate, 'day')} late`, 'remind', { bad: true, about: x.title });
    if (item.kind === 'invoice' && x.payLinkOpen) add(item, 6, 'Paid, but the card link still works', 'open', { bad: true, about: x.title });
  }
  return list.sort((a, b) => Number(Boolean(b.item.mark?.pinned)) - Number(Boolean(a.item.mark?.pinned)) || a.rank - b.rank || b.item.at - a.item.at);
}
// One row for each person: the most pressing reason leads, the others are said under it.
// People are matched by email address or phone number only, never by name alone.
const digits = value => String(value || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
export const sameAs = item => item.email || (digits(item.phone).length >= 7 ? digits(item.phone) : '');
export function rows(book) {
  const people = new Map();
  for (const reason of reasons(book)) {
    const who = sameAs(reason.item) || reason.key, first = people.get(who);
    if (first) { if (!first.also.some(a => a.key === reason.key && a.why === reason.why)) first.also.push(reason); } else people.set(who, { ...reason, title: reason.item.title, also: [] });
  }
  return [...people.values()].map(row => book.evening && row.act === 'call' && !row.waits ? { ...row, rank: row.rank + 50, waits: 'Too late to phone tonight. First thing tomorrow.' } : row).sort((a, b) => a.rank - b.rank);
}
export function split(book) { const all = rows(book), first = all.filter(row => !row.waits).slice(0, 3); return { first, later: all.filter(row => !first.includes(row)) }; }
export const whyWait = row => row.waits || ({ day: 'They said yes. Pick a day when you plan your week.', open: 'It’s ready whenever you are.', remind: 'The reminder is written and ready.', reply: 'It’s kept here until you answer.', settle: 'Say how it ended when you sit down.' })[row.act] || 'Nothing is lost by waiting a day.';
// The number beside each screen: how many of its records wait on the owner.
export function screenCounts(book) { const n = {}; for (const key of new Set(reasons(book).map(r => r.key))) { const { screen } = book.get(key); n[screen] = (n[screen] || 0) + 1; } return n; }

export const onDay = (book, day) => book.items.filter(item => ['job', 'booking'].includes(item.kind) && item.at && item.raw.status !== 'draft' && dayOf(item.at) === day && item.state === 'open').sort((a, b) => a.at - b.at);
export const todays = book => onDay(book, dayOf(book.now)).filter(item => item.group === GROUPS.jobs[1]);
export const tomorrows = book => onDay(book, dayOf(book.now + DAY));

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
export function headline(book) {
  const { first, later } = split(book), left = todays(book).length, fire = first.find(row => row.rank === 1);
  const visits = left ? `${WORDS[left] || left} visit${left === 1 ? '' : 's'} today.` : book.evening ? '' : 'No visits today.';
  const rest = fire ? `${fire.title} sounds urgent.` : first.length ? `${WORDS[first.length]} thing${first.length === 1 ? '' : 's'} to do first${later.length ? '; the rest can wait' : ''}.` : later.length ? 'Nothing is pressing.' : 'Nothing is waiting on you.';
  return [visits, rest].filter(Boolean).join(' ');
}

/* ---------- Money, from the open invoices ---------- */
export function moneyNow(book) {
  if (!book.data.invoices) return null;
  const open = book.items.filter(item => item.kind === 'invoice' && item.raw.status === 'open' && item.state !== 'trash'), sum = list => list.reduce((n, item) => n + item.raw.owedCents, 0);
  return { owed: sum(open), late: sum(open.filter(item => item.raw.daysLate > 0)), came: book.data.work?.paidThisWeekCents ?? null };
}
// What goes out with no press from the owner, so nothing leaves as a surprise.
export function byItself(book) {
  const { data, now } = book, choices = data.preferences?.choices, out = [];
  for (const item of book.items) if (item.kind === 'followup' && item.raw.status === 'approved' && item.state === 'open') out.push({ text: `A follow-up email to ${item.title}, ${dayWord(item.raw.due_at, now)}. You approved it.`, key: item.key });
  if (data.work?.billing?.autoSend?.invoices) out.push({ text: 'An invoice, when its job is marked done.' });
  if (data.work?.billing?.autoSend?.deposit) out.push({ text: 'A deposit request, when a quote is accepted.' });
  if (choices?.digest) out.push({ text: 'Your update email to you, at noon and 6:00 PM.' });
  return out;
}

/* ---------- Search: any word in a record, or a phone number typed any way ---------- */
const parts = text => String(text || '').toLowerCase().split(/[^a-z0-9@.]+/).filter(Boolean);
const STATE = { snoozed: 'for later', closed: 'finished', trash: 'in Trash' };
export function search(book, query) {
  const q = String(query || '').trim(), wanted = parts(q), number = digits(q), byPhone = number.length >= 4 && !/[a-z@]/i.test(q);
  if (!q) return { found: [], screens: [] };
  const found = [];
  for (const item of book.items) {
    const phones = [item.phone, ...(item.screen === 'contacts' ? item.raw.identifiers.map(id => id.value) : [])].map(digits);
    const inTitle = parts(item.title), all = parts([item.title, item.sub, item.words, item.mark?.note].join(' ')).flatMap(word => [word, ...word.split(/[@.]/)]);
    const called = byPhone && phones.some(phone => phone.includes(number)), named = wanted.length > 0 && wanted.every(word => all.some(part => part.startsWith(word)));
    // An invoice or job number is digits too, so the words are tried as well.
    if (called || named) found.push({ item, score: (called ? 8 : 0) + (wanted.every(word => inTitle.some(part => part.startsWith(word))) ? 4 : 0) + (item.state === 'open' ? 2 : 0), where: STATE[item.state] || '' });
  }
  const low = q.toLowerCase();
  return { found: found.sort((a, b) => b.score - a.score || b.item.at - a.item.at), screens: q.length > 1 && !byPhone ? SCREENS.filter(s => s.name.toLowerCase().includes(low) || s.words.some(word => word.startsWith(low))) : [] };
}
// Everything else kept about the same person, matched the same careful way as Today's rows.
export function others(book, item) { const who = sameAs(item); return who ? book.items.filter(other => other !== item && other.state !== 'trash' && sameAs(other) === who).sort((a, b) => b.at - a.at) : []; }
