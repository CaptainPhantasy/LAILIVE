// What one record shows when it is opened: what it is, how to reach the person, the one or
// two things the owner does with it, and every other choice under "Mark as" and "More".
// The choices themselves are the ones the server accepts (lib/owner-choices.js).
import { h, node, part, facts, out, fold, row, action, confirmAction } from './ui.js';
import { choicesFor, SNOOZES } from '../../lib/owner-choices.js';
import { markPaidNotice, closeLinkNotice } from './words.js';
import { renderWork, acceptForm, paymentForm, scheduleRow, sendRow } from './work.js';
import { GROUPS, money, plural, cap, longDate, time, shortDate, noon, ago, when, jobState, stepState, kindName, dayOf } from './records.js';

// Where a lead first came from, in the words lib/lead-source.js gave it.
export const sourceLine = source => source ? `${source.label}${source.landing ? `, landed on ${source.landing}` : ''}` : 'Not recorded';
const PURPOSE = { 'inquiry-reply': 'Reply to this inquiry', marketing: 'Marketing emails' };
const stamp = at => `${shortDate(at)} at ${time(at)}`;
const acts = (...kids) => h('div', { class: 'item-actions' }, kids);
const mail = address => address ? h('a', { class: 'text-link', href: `mailto:${encodeURIComponent(address).replaceAll('%40', '@')}`, text: address }) : null;
const dial = number => String(number).replace(/[^\d+]/g, '');
const call = number => number ? h('a', { class: 'text-link', href: `tel:${dial(number)}`, text: number }) : null;
// The owner's own phone, mail and maps. Nothing here is sent by the workspace.
const reach = ({ phone, email, address }) => phone || email || address ? h('div', { class: 'reach' }, phone && out('Call', `tel:${dial(phone)}`, 'tool', 'activity'), email && out('Email', `mailto:${encodeURIComponent(email).replaceAll('%40', '@')}`, 'tool', 'mail'), address && out('Directions', `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}`, 'tool', 'map')) : null;

/* ---------- The owner's choices on any record ---------- */
// Its outcomes behind "Mark as", and pin, snooze and a private note behind "More", so each
// record shows a few buttons and not twelve.
export function controls(ctx, kind, item, id) {
  const m = ctx.markOf(kind, id), els = [], outcomes = choicesFor(kind, item);
  if (outcomes.length) { const f = fold('Mark as…', 'choices'); f.append(row(outcomes.map(choice => { const go = () => ctx.choose(kind, id, { action: 'close', mark: choice.mark }, { leave: true }); return choice.confirm ? confirmAction(choice.label, choice.confirm, go) : action(choice.label, go); }))); els.push(f); }
  const more = fold('More', 'choices');
  more.append(row(action(m?.pinned ? 'Unpin' : 'Pin to top', () => ctx.choose(kind, id, { action: m?.pinned ? 'unpin' : 'pin' })), SNOOZES.map(s => action(`Snooze ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}`, () => ctx.choose(kind, id, { action: 'snooze', until: s.until }, { leave: true })))));
  const pick = h('input', { type: 'date', min: dayOf(Date.now() + 86400000) });
  more.append(row(h('label', {}, 'Or snooze until ', pick), action('Snooze until that day', () => pick.value ? ctx.choose(kind, id, { action: 'snooze', until: pick.value }, { leave: true }) : { text: 'Pick a day first, then press Snooze until that day.', error: true })));
  const note = h('textarea', { rows: 2, maxlength: '1000', text: m?.note || '' });
  more.append(h('label', {}, 'Private note (only you see it)', note), action(m?.note ? 'Save note' : 'Add note', () => ctx.choose(kind, id, { action: 'note', note: note.value })));
  els.push(more);
  return els;
}
// Out of its open list: what was decided and when, and the one button that undoes it.
function putAway(ctx, item) {
  const m = item.mark;
  if (!m?.mark && !m?.snoozedUntil) return null;
  const said = m.trash ? `Moved to Trash · ${stamp(m.markedAt)}` : m.mark ? `${m.said} · ${stamp(m.markedAt)}` : `Snoozed until ${stamp(m.snoozedUntil)}`;
  return acts(h('p', { class: 'muted', text: said }), action(m.trash ? 'Restore' : m.mark ? 'Reopen' : 'Wake now', () => ctx.choose(item.kind, item.id, { action: m.mark ? 'reopen' : 'wake' })));
}
const choices = (ctx, item, raw) => item.mark?.mark || item.mark?.snoozedUntil ? null : acts(controls(ctx, item.kind, raw || item.raw, item.id));

/* ---------- One record ---------- */
const VIEW = {
  // Who wrote, their words, and a reply the assistant drafts. Consent is shown as recorded.
  inquiry(ctx, item) {
    const x = item.raw, quote = item.kind === 'quote', full = ctx.details.get(x.id), drafts = h('div', { class: 'letters' }), consent = full?.consent || x.consent || [];
    if (!full) ctx.loadDetail(x.id);
    (full?.drafts || []).forEach(d => drafts.append(h('section', { class: 'letter' }, h('h4', { text: d.subject }), h('pre', { text: d.body }), h('p', { class: 'muted', text: 'A draft kept here. Nothing has been sent.' }))));
    return { title: item.title, state: quote ? `Quote you sent ${ago(x.createdAt, ctx.now())}` : `Wrote ${ago(x.createdAt, ctx.now())}`,
      main: [h('p', { class: 'said', text: x.message }), reach({ email: x.email }), acts(action('Prepare a reply draft', () => ctx.draftReply(x), 'main')), drafts, choices(ctx, item)],
      side: [facts([['Email', mail(x.email)], ['Company', x.company], ['Came from', `${sourceLine(x.source)}${x.source?.referrer ? ` · linked from ${x.source.referrer}` : ''}`]]),
        part('Recorded consent', consent.length ? consent.map(c => node('p', `${PURPOSE[c.purpose] || cap(String(c.purpose).replaceAll(/[-_]/g, ' '))}: ${{ granted: 'yes', declined: 'no' }[c.choice] || c.choice}${c.created_at ? ` · ${stamp(c.created_at)}` : ''}${c.notice_text ? `. They were told: “${c.notice_text}”` : ''}`)) : node('p', 'None. You sent this quote; the customer did not submit an inquiry, so no email or marketing choice is on record.'))] };
  },
  call(ctx, item) {
    const x = item.raw;
    return { title: item.title, state: `${x.kind === 'unanswered_question' ? `Asked something ${ctx.book().answers} could not answer` : 'Wants to hear from you'} · ${ago(x.created_at, ctx.now())}`,
      main: [x.question ? h('p', { class: 'said', text: x.question }) : null, x.summary ? h('p', { class: x.question ? '' : 'said', text: x.summary }) : null, reach(item), choices(ctx, item)],
      side: [facts([['Phone', call(item.phone)], ['Email', mail(item.email)], ['How', x.channel === 'phone' ? 'By phone' : 'On your website'], ['When', stamp(x.created_at)]])] };
  },
  review(ctx, item) {
    const x = item.raw;
    return { title: item.title, state: item.meta, bad: item.bad,
      main: [x.feedback ? h('p', { class: 'said', text: x.feedback }) : h('p', { class: 'muted', text: x.rating ? 'They left no words with their rating.' : 'They have not answered yet.' }), choices(ctx, item)],
      side: [facts([['Job', x.job_id], ['Asked', stamp(x.created_at)]])] };
  },
  // A planned follow-up can be stopped before it is sent, and a stopped or held one reopened as a draft.
  followup(ctx, item) {
    const x = item.raw, stop = choicesFor('followup', x)[0], again = (item.mark?.mark === 'stopped' && x.status === 'cancelled') || x.status === 'held';
    return { title: item.title, state: stepState(x.status),
      main: [h('p', { class: 'said', text: x.subject }), node('p', { draft: 'Nothing goes out until you approve it. The email about this follow-up has the approval link.', approved: `It goes out by itself ${when(x.due_at, ctx.now())}. You approved it.`, held: `It was not sent, because ${x.stop_reason || 'the quote was already answered'}.` }[x.status] || ''),
        acts(stop ? action(stop.label, () => ctx.choose('followup', item.id, { action: 'close', mark: stop.mark })) : null, again ? action('Reopen as a draft', () => ctx.choose('followup', item.id, { action: 'reopen' })) : null)],
      side: [facts([['Email', mail(x.email)], ['Step', String(x.step)], ['Due', stamp(x.due_at)]])] };
  },
  job(ctx, item) {
    const x = item.raw, kept = x.photos, open = !item.over && item.state === 'open', past = open && item.group === GROUPS.jobs[0];
    const line = ctx.book().items.flatMap(other => other.work && other.screen === 'quotes' ? other.work.jobs.filter(job => job.jobId === x.jobId).map(job => ({ job, quote: other })) : [])[0];
    const settle = outcome => action(outcome.label, () => ctx.choose('job', x.jobId, { action: 'close', mark: outcome.mark }, { leave: true }), outcome.mark === 'completed' ? 'main' : '');
    return { title: item.title, state: x.status === 'draft' ? 'Said yes, not on the schedule yet' : `${jobState(x.status)}${item.at ? ` · ${when(item.at, ctx.now())}` : ''}`,
      main: [past ? part('How did it go?', acts(choicesFor('job', x).filter(c => ['completed', 'no_show', 'cancelled'].includes(c.mark)).map(settle))) : null,
        x.status === 'draft' && line ? part('Pick its day', scheduleRow(ctx, line.job)) : null, reach(x),
        x.notes ? part('Notes', h('p', { class: 'notes', text: x.notes })) : null,
        // Opens the job page (the one the technician uses). The session is checked again when it is followed.
        // Reschedule and reassign live on the dispatch board, which checks the technician's day.
        acts(out('Open job', `/api/owner/jobs?open=${encodeURIComponent(x.jobId)}`), open && x.status !== 'draft' ? h('a', { class: 'btn', href: '/owner/dispatch/', text: 'Reschedule or reassign' }) : null, line ? h('a', { class: 'btn', href: `#${line.quote.key}`, text: 'Open its quote' }) : null), h('p', { class: 'muted', text: 'Open job takes you to the page the technician uses.' }), choices(ctx, item)],
      side: [facts([['When', item.at ? jobTime(item.at) : 'Time not set'], ['Work', x.service], ['Where', x.address], ['Phone', call(x.phone)], ['Email', mail(x.email)], ['Technician', x.technician], ['Came from', x.source], ['Job', x.jobId],
        // Before and after photos kept with the job (PR 74).
        ['Photos', kept && (kept.required || kept.before || kept.after) ? (kept.before || kept.after ? `Photos kept with the job: ${kept.before} before, ${kept.after} after.` : 'None yet. A before and an after photo are part of this job.') : '']])] };
  },
  booking(ctx, item) {
    const x = item.raw;
    return { title: item.title, state: `${{ confirmed: 'Booked by the customer', pending: 'Being confirmed', uncertain: 'Not confirmed. Check your calendar.', released: 'Not kept' }[x.status] || cap(x.status)} · ${when(x.starts_at, ctx.now())}`,
      main: [x.need ? h('p', { class: 'said', text: x.need }) : h('p', { class: 'muted', text: x.name ? 'They gave no reason.' : 'Only the time was kept with this booking. Your calendar has the rest.' }), reach(item), choices(ctx, item)],
      side: [facts([['When', `${longDate(x.starts_at)}, ${time(x.starts_at)} to ${time(x.ends_at)}`], ['Phone', call(x.phone)], ['Email', mail(x.email)]])] };
  },
  quoteDocument(ctx, item) {
    const x = item.raw, w = item.work, review = id => ctx.book().data.documents?.documents.find(doc => doc.id === id)?.reviewUrl;
    return { title: item.title, state: w ? (w.status === 'awaiting_honour' ? 'They said yes after the quote’s date' : `They said yes ${ago(w.acceptedAt, ctx.now())}`) : x.status === 'draft' ? 'Not sent yet' : x.status === 'sent' ? `Sent ${ago(x.deliveredAt || x.createdAt, ctx.now())}${item.quiet >= 7 ? ', no answer yet' : ''}` : cap(x.status),
      main: [h('p', { class: 'said', text: x?.title || w.title }), x ? links(x) : null,
        w ? part('What it became', renderWork(ctx, w, review)) : null,
        // A sent quote the customer said yes to some other way: accept it here to draft the work.
        x && !w && ['sent', 'signed'].includes(x.status) && item.state === 'open' && ctx.book().data.work ? acceptForm(ctx, x) : null, x ? choices(ctx, item) : null],
      side: [facts([['Quote', x?.reference || w?.reference], ['Total', w ? money(w.totalCents) : ''], ['Email', mail(x?.recipient || w?.recipient)], ['Good until', x?.until ? shortDate(noon(x.until)) : ''], ['Version', w?.revision > 1 ? String(w.revision) : '']]),
        x?.items?.length ? part('Lines', h('ul', { class: 'lines' }, x.items.map(line => h('li', {}, h('span', { text: `${line.description}${line.qty && Number(line.qty) !== 1 ? ` × ${line.qty}` : ''}${line.optional ? ' (extra)' : ''}${line.choice ? ` (${line.choice})` : ''}` }), Number(line.unit_price) ? h('b', { text: money(Math.round(Number(line.unit_price) * 100)) }) : null)))) : null] };
  },
  document(ctx, item) {
    const x = item.raw, bill = item.line;
    return { title: x.title, state: `${kindName(x.kind)} · ${x.status === 'draft' ? 'not sent yet' : x.status === 'sent' ? `sent ${ago(x.deliveredAt || x.createdAt, ctx.now())}` : x.status}`,
      main: [bill ? h('p', { class: 'sum', text: money(bill.amountCents) }) : null, item.early ? h('p', { class: 'muted', text: 'This waits for its job to be done. You can still send it now.' }) : null,
        bill && x.status === 'draft' ? sendRow(ctx, item.work, bill, x.reviewUrl) : links(x), bill ? acts(h('a', { class: 'btn', href: `#q-${item.work.quote}`, text: 'Open its quote' })) : null, choices(ctx, item)],
      side: [facts([['For', x.client], ['Email', mail(x.recipient)], ['Number', x.reference], ['Made', stamp(x.createdAt)]])] };
  },
  invoice(ctx, item) {
    const x = item.raw, open = x.status === 'open';
    const paid = () => ctx.api('/api/owner/invoices', { method: 'POST', body: JSON.stringify({ document_id: x.documentId }) }).then(r => r.json());
    // Paid by hand while Stripe was unreachable: the link the customer holds still works until it is closed.
    const closeLink = action('Close the pay link', async () => { let result; try { result = await paid(); } catch (e) { if (e.data?.warning) return closeLinkNotice(x.title, e.data); throw e; } await ctx.refresh(); return closeLinkNotice(x.title, result); }, 'main');
    return { title: item.title, state: open ? `${item.sub} · ${item.aside}` : `${item.sub} · ${x.status}${x.paidAt ? ` ${shortDate(x.paidAt)}` : ''}`, bad: open && x.daysLate > 0,
      main: [h('p', { class: 'sum', text: money(open ? x.owedCents : x.amountCents) }), x.paidCents > 0 && open ? h('p', { class: 'muted', text: `${money(x.paidCents)} of ${money(x.amountCents)} is paid.` }) : null,
        x.payLinkOpen ? part('', node('p', 'The Stripe pay link for this invoice is still open.'), acts(closeLink)) : null,
        acts(open ? confirmAction('Mark paid', `Press again: ${x.title} paid in full`, async () => { const result = await paid(); await ctx.refresh(); return markPaidNotice(x.title, result); }, 'main') : null, x.reminderUrl ? out('Open customer reminder', x.reminderUrl) : null, x.documentUrl ? out('Download invoice', x.documentUrl) : null, item.doc?.signoffUrl ? out('Sign-off page', item.doc.signoffUrl) : null, item.work ? h('a', { class: 'btn', href: `#q-${item.work.quote}`, text: 'Open its quote' }) : null),
        open ? paymentForm(ctx, x) : null, choices(ctx, item)],
      side: [facts([['Due', `${shortDate(noon(x.dueDate))}${x.daysLate > 0 && open ? `, ${plural(x.daysLate, 'day')} late` : ''}`], ['Email', mail(x.recipient) || 'No customer email'], ['Total', money(x.amountCents)]])] };
  },
  contact(ctx, item) {
    const x = item.raw, sources = h('div', {});
    return { title: item.title, state: `On your website ${ago(x.lastSeen, ctx.now())}`,
      main: [h('p', { class: 'muted', text: 'They typed these details on your site. That is not permission to contact them, unless they also sent an inquiry.' }),
        facts([...x.identifiers.map(id => [cap(id.kind), id.value]), ['Pages', x.pages.join(', ')], ['Came from', sourceLine(x.source)], ['IP context', x.ipAddresses.join(', ')]]),
        acts(action('See sources', async () => { const data = await ctx.api(`/api/owner/contacts?evidence=${encodeURIComponent(x.visitorId)}`).then(r => r.json()); sources.replaceChildren(part('Sources', data.evidence.map(e => node('p', `${stamp(e.created_at)} · ${e.page} · ${e.field_name}: ${e.identifiers.map(id => `${id.kind}=${id.value}`).join('; ')}`)))); })), sources],
      side: [part('Permission at last capture', node('p', `Inquiry reply ${x.signals.inquiryReply ? 'checked' : 'not checked'}; marketing ${x.signals.marketing ? 'checked' : 'not checked'}. A checked box in a draft is not a submitted request.`))] };
  },
};
// When the job is, in Indiana time whatever device the owner is on.
const jobTime = at => { const time = opts => new Date(at).toLocaleString('en-US', { timeZone: 'America/Indiana/Indianapolis', ...opts }); return `${time({ weekday: 'long', month: 'long', day: 'numeric' })} at ${time({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })} (Indiana time)`; };
const links = doc => { const list = [['Open review', doc.reviewUrl], ['Download PDF', doc.pdfUrl], ['Sign-off page', doc.signoffUrl], ['Signed PDF', doc.signedPdfUrl]].filter(([, url]) => url); return list.length ? acts(list.map(([label, url]) => out(label, url, label === 'Open review' ? 'main' : ''))) : null; };

const pick = item => item.screen === 'contacts' ? 'contact' : item.screen === 'quotes' && item.kind === 'document' ? 'quoteDocument' : item.kind === 'quote' ? 'inquiry' : item.kind;
export function viewOf(ctx, item, others) {
  const view = VIEW[pick(item)](ctx, item), m = item.mark, away = putAway(ctx, item);
  const kept = m && (m.pinned || m.note) ? h('p', { class: 'mark-line', text: [m.pinned ? 'Pinned' : '', m.note ? `Your note: ${m.note}` : ''].filter(Boolean).join(' · ') }) : null;
  const same = others.length ? part('Also with them', h('ul', { class: 'rows' }, others.slice(0, 12).map(other => h('li', {}, h('a', { class: 'row', href: `#${other.key}` }, h('span', { class: 'row-main' }, h('span', { class: 'row-title', text: { inquiries: 'Inquiry', activity: { call: 'Call', review: 'Review', followup: 'Follow-up email' }[other.kind], jobs: other.kind === 'booking' ? 'Appointment' : 'Job', quotes: 'Quote', invoices: 'Invoice', documents: 'Document', contacts: 'On your website' }[other.screen] }), h('span', { class: 'row-sub', text: other.sub })), h('span', { class: 'row-end' }, h('span', { class: 'row-meta', text: other.meta }), h('span', { class: other.bad ? 'row-aside bad' : 'row-aside', text: other.aside }))))))) : null;
  return { ...view, main: [away, kept, ...view.main].filter(Boolean), side: [...view.side, same].filter(Boolean) };
}
