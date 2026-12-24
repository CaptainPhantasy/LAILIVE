import { sql } from 'drizzle-orm';
import { loadCompanyRecord, ownerFacts, companyBrand } from './company-record.js';
import { submittedByVisitor } from './concierge/store.js';
import { OWNER_ADDRESSES } from './owner-defaults.js';
import { clientReportPage } from './stationery/client-report.js';
import { moneyBySource, sourceReportLines, SOURCE_FOOTNOTE } from './lead-source.js';
import { hasOwnerMarks, notMarked, NOT_A_LEAD } from './owner-mark-filters.js';
import { quoteMoney } from './quote-work.js';
import { ownDeployment } from './brand.js';

// The monthly report a client owner receives on the 1st, in the client company's own
// name and colour. The platform's name stays out of client mail until the owner
// chooses to show it. Every number is a count of rows the platform itself recorded in that month;
// a table that does not exist yet (a service the client does not use) leaves its
// line out rather than printing a zero that would read as a failure. Dollars are
// only money the platform recorded as paid, never an estimate.
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The calendar month before `at`, as UTC instants bounding that month in the
// company's own time zone (default Indianapolis).
export function previousMonth(at, timeZone = 'America/Indianapolis') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric' }).formatToParts(at).map(part => [part.type, part.value]));
  let year = Number(parts.year), month = Number(parts.month) - 1;
  if (month === 0) { month = 12; year -= 1; }
  const offsetAt = t => {
    const local = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(t)).map(part => [part.type, part.value]));
    return Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day), Number(local.hour), Number(local.minute)) - Math.floor(t / 60000) * 60000;
  };
  // Midnight local time on the 1st. The offset is taken at the answer itself, so a
  // month that starts on a daylight-saving change day (Nov 1, 2026) is still exact.
  const startOf = (y, m) => {
    const wall = Date.UTC(y, m - 1, 1);
    let t = wall - offsetAt(wall);
    t = wall - offsetAt(t);
    return new Date(t);
  };
  const start = startOf(year, month);
  const end = month === 12 ? startOf(year + 1, 1) : startOf(year, month + 1);
  const label = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(Date.UTC(year, month - 1, 15)));
  return { start, end, label };
}

const DAY_NAMES = [['mon', 1], ['tue', 2], ['wed', 3], ['thu', 4], ['fri', 5], ['sat', 6], ['sun', 7]];
const dayOf = word => DAY_NAMES.find(([prefix]) => word.toLowerCase().startsWith(prefix))?.[1] ?? null;
const DAY_LABEL = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const clock = minutes => { const h = Math.floor(minutes / 60), m = minutes % 60; return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`; };

/**
 * Reads the company's own working hours ("Monday–Friday, 8am–5pm Indiana time",
 * "Mon-Sat 7:30am to 6pm", "weekdays 8 to 5"). Returns { days: [isodow], start, end }
 * in minutes after midnight, or null when the wording cannot be read with confidence.
 */
export function parseHours(text) {
  const value = String(text || '').toLowerCase().replace(/[–—]/g, '-');
  if (!value.trim()) return null;
  // One set of days and one span of time only. "Mon-Fri 8-5; Sat 9-1" has two schedules,
  // so the after-hours claim is left out rather than miscounting Saturday.
  const TIME_SPAN = /(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*(?:-|to|until)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/g;
  if ([...value.matchAll(TIME_SPAN)].length > 1) return null;
  let days = null;
  const range = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s*(?:-|to|through|thru)\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*/.exec(value);
  if (range && /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*/.test(value.slice(0, range.index) + ' ' + value.slice(range.index + range[0].length))) return null;
  if (range) {
    const from = dayOf(range[1]), to = dayOf(range[2]);
    days = [];
    for (let d = from; ; d = d % 7 + 1) { days.push(d); if (d === to || days.length > 7) break; }
  } else if (/\bweekdays?\b/.test(value)) days = [1, 2, 3, 4, 5];
  else if (/\b(every day|daily|7 days|seven days)\b/.test(value)) days = [1, 2, 3, 4, 5, 6, 7];
  else {
    const listed = [...value.matchAll(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*/g)].map(match => dayOf(match[1]));
    if (listed.length) days = [...new Set(listed)];
  }
  const times = /(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*(?:-|to|until)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/.exec(value);
  if (!days || !times) return null;
  const toMinutes = (h, m, half, fallbackPm) => {
    let hour = Number(h) % 12;
    const pm = half ? half.startsWith('p') : fallbackPm;
    if (pm) hour += 12;
    return hour * 60 + Number(m || 0);
  };
  const start = toMinutes(times[1], times[2], times[3], false);
  // "8 to 5" means 5 PM: an end hour without am or pm is read as PM when it is earlier than the start.
  let end = toMinutes(times[4], times[5], times[6], false);
  if (!times[6] && end <= start) end += 12 * 60;
  if (!(start < end && end <= 24 * 60)) return null;
  return { days: days.sort((a, b) => a - b), start, end };
}

export function describeHours({ days, start, end }) {
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1] + 1);
  const dayText = days.length === 7 ? 'every day' : contiguous && days.length > 1 ? `${DAY_LABEL[days[0]]} to ${DAY_LABEL[days[days.length - 1]]}` : days.map(d => DAY_LABEL[d]).join(', ');
  return `${dayText}, ${clock(start)} to ${clock(end)}`;
}

const DEFAULT_HOURS = { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 17 * 60 };

export function createValueReport({ getDb, mail, env = process.env, now = Date.now } = {}) {
  const db = () => getDb();
  // One number per query; a missing table or column means "not in use", not zero.
  // Only a missing table or column (Postgres 42P01 / 42703) means the service is
  // not in use; any other failure stops the report so no misleading email goes out.
  const missing = error => ['42P01', '42703'].includes(error?.code || error?.cause?.code);
  const count = async query => { try { return Number((await db().execute(query)).rows[0]?.n ?? 0); } catch (error) { if (missing(error)) return null; throw error; } };

  // One call can write several phone events (its report plus a request), so calls
  // are counted by call id; an event without one counts once on its own.
  async function measure({ start, end, timeZone, hours }) {
    const s = start.toISOString(), e = end.toISOString();
    // An inquiry the owner marked Not a lead (a test or spam) is not counted as one.
    const stillALead = notMarked(await hasOwnerMarks(db()), 'inquiry', sql`i.id::text`, NOT_A_LEAD);
    const local = sql`(created_at AT TIME ZONE ${timeZone})`;
    const openDays = (hours || DEFAULT_HOURS).days.join('');
    const minuteOfDay = sql`(extract(hour FROM ${local}) * 60 + extract(minute FROM ${local}))`;
    const outside = hours === null ? sql`false` : sql`(position(extract(isodow FROM ${local})::int::text in ${openDays}) = 0 OR ${minuteOfDay} < ${(hours || DEFAULT_HOURS).start} OR ${minuteOfDay} >= ${(hours || DEFAULT_HOURS).end})`;
    const [calls, realCalls, summariesSent, afterHours, webRequests, inquiries, bookings, quotes, invoicesSent, paidCount, paidCents, reviewsAsked, happyReviews, privateNotes, contentApproved] = await Promise.all([
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND summary !~* 'no conversation' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      // A summary counts as sent only when its email was accepted (the emailed flag).
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND emailed AND summary !~* 'no conversation' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      hours === null ? Promise.resolve(null) : count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND summary !~* 'no conversation' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz AND ${outside}`),
      count(sql`SELECT count(*)::int AS n FROM legacy_assistant_events WHERE channel='web' AND kind='contact_request' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_inquiries i WHERE ${submittedByVisitor} AND ${stillALead} AND i.created_at >= ${s}::timestamptz AND i.created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_live_bookings WHERE status='confirmed' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_owner_documents WHERE kind='quote' AND status IN ('sent','signed') AND delivered_at >= ${s}::timestamptz AND delivered_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_owner_documents WHERE kind='invoice' AND status IN ('sent','signed') AND delivered_at >= ${s}::timestamptz AND delivered_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_invoices WHERE status='paid' AND paid_at >= ${s}::timestamptz AND paid_at < ${e}::timestamptz`),
      count(sql`SELECT coalesce(sum(amount_cents),0)::bigint AS n FROM legacy_invoices WHERE status='paid' AND paid_at >= ${s}::timestamptz AND paid_at < ${e}::timestamptz`),
      // Review counts come from the event log: 'sent' only after the email went
      // out, 'rated' with the stars, 'feedback' only when a private note was sent.
      count(sql`SELECT count(*)::int AS n FROM legacy_review_events WHERE event='sent' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_review_events WHERE event='rated' AND detail IN ('4','5') AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_review_events WHERE event='feedback' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_content_drafts WHERE status='approved' AND decided_at >= ${s}::timestamptz AND decided_at < ${e}::timestamptz`),
    ]);
    // Quotes accepted and money booked, invoiced and received (deposits and part payments
    // included), from the quote-to-work records (lib/quote-work.js).
    const work = await quoteMoney(db(), { start, end });
    return { calls, realCalls, summariesSent, afterHours, webRequests, inquiries, bookings, quotes, invoicesSent, paidCount, paidCents, reviewsAsked, happyReviews, privateNotes, contentApproved, quotesAccepted: work.quotesAccepted, bookedCents: work.bookedCents, invoicedCents: work.invoicedCents, receivedCents: work.paidCents };
  }

  // "(up 3 from October)" when last month's count exists; nothing when it does not.
  const change = (now_, before, label) => before == null || now_ == null ? '' : now_ === before ? ` (same as ${label})` : ` (${now_ > before ? 'up' : 'down'} ${Math.abs(now_ - before)} from ${label})`;

  function lines(m, p, priorLabel, hoursText) {
    const out = [];
    const d = key => change(m[key], p?.[key], priorLabel);
    if (m.calls !== null && m.calls > 0) out.push(`${plural(m.realCalls ?? 0, 'call')} answered by your receptionist${d('realCalls')}${m.calls > (m.realCalls ?? 0) ? `, plus ${plural(m.calls - (m.realCalls ?? 0), 'caller')} who hung up before speaking` : ''}.`);
    if (m.summariesSent) out.push(`${plural(m.summariesSent, 'call summary', 'call summaries')} emailed to you as the calls ended.`);
    if (m.afterHours) out.push(`${plural(m.afterHours, 'call')} came in outside ${hoursText}${d('afterHours')}.`);
    if (m.webRequests) out.push(`${plural(m.webRequests, 'website visitor')} asked to be contacted through the chat${d('webRequests')}.`);
    if (m.inquiries) out.push(`${plural(m.inquiries, 'inquiry', 'inquiries')} recorded${d('inquiries')}.`);
    if (m.bookings) out.push(`${plural(m.bookings, 'appointment')} booked straight onto your calendar${d('bookings')}.`);
    if (m.quotes) out.push(`${plural(m.quotes, 'quote')} sent to customers on your letterhead${d('quotes')}.`);
    if (m.quotesAccepted) out.push(`${plural(m.quotesAccepted, 'quote')} accepted, ${money(m.bookedCents)} of work booked${d('quotesAccepted')}.`);
    if (m.invoicesSent) out.push(`${plural(m.invoicesSent, 'invoice')} sent${d('invoicesSent')}.`);
    if (m.quotesAccepted || m.receivedCents > m.paidCents) out.push(`Money this month: ${money(m.bookedCents)} booked, ${money(m.invoicedCents)} invoiced, ${money(m.receivedCents)} received${m.receivedCents > m.paidCents ? ', deposits and part payments included' : ''}.`);
    if (m.paidCount) out.push(`${plural(m.paidCount, 'invoice')} marked paid, ${money(m.paidCents)} recorded${p?.paidCents != null ? ` (${money(p.paidCents)} in ${priorLabel})` : ''}.`);
    if (m.reviewsAsked) out.push(`${plural(m.reviewsAsked, 'customer')} sent a review request${d('reviewsAsked')}.`);
    if (m.happyReviews) out.push(`${plural(m.happyReviews, 'customer')} rated you 4 or 5 stars${d('happyReviews')}.`);
    if (m.privateNotes) out.push(`${plural(m.privateNotes, 'customer')} sent you a private note about a problem.`);
    if (m.contentApproved) out.push(`${plural(m.contentApproved, 'post')} written and approved for your marketing${d('contentApproved')}.`);
    return out;
  }

  async function build(at = new Date(now())) {
    const record = await loadCompanyRecord({ getDb, env });
    const timeZone = record?.company?.timezone || 'America/Indianapolis';
    const period = previousMonth(at, timeZone);
    const prior = previousMonth(new Date(period.start.getTime() + 2 * 86400000), timeZone);
    // The company's own hours when they can be read; the default weekday hours when
    // none are set; no after-hours line at all when the wording cannot be read.
    const written = record?.receptionist?.hours || '';
    const hours = written ? parseHours(written) : DEFAULT_HOURS;
    const hoursText = written && hours ? `your hours (${describeHours(hours)})` : `${describeHours(DEFAULT_HOURS).replace('Monday to Friday, ', '')} on weekdays`;
    const [metrics, before] = await Promise.all([measure({ ...period, timeZone, hours }), measure({ ...prior, timeZone, hours })]);
    const brand = companyBrand(record);
    const priorLabel = prior.label.replace(/ \d{4}$/, '');
    const items = lines(metrics, before, priorLabel, hoursText);
    // The month's leads, jobs and paid invoices by where they came from. Left out when
    // nothing was recorded or it cannot be read; the rest of the report still goes.
    let bySource = { sources: [], totals: {} };
    // Spend is asked for by the report's own calendar month in the company's time zone, so a
    // month that ends at 05:00 UTC does not pick up the next month's spend.
    const reportMonth = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(new Date(period.start.getTime() + 2 * 86400000)).slice(0, 7);
    try { bySource = await moneyBySource(db(), { start: period.start, end: period.end, spendMonths: [reportMonth] }); } catch { /* the report goes without this section */ }
    const sourceLines = sourceReportLines(bySource);
    const sourceBlock = sourceLines.length ? `\n\nWhere your leads and money came from:\n\n${sourceLines.map(line => `- ${line}`).join('\n')}\n\n${SOURCE_FOOTNOTE}` : '';
    const origin = workspaceOrigin(record, env);
    const subject = `${brand.name}: your ${period.label} report`;
    // A month whose only activity is in the source block (a job, recorded spend) is not a quiet month.
    const body = !items.length && sourceLines.length
      ? `Here is where ${brand.name}'s leads and money came from in ${period.label}:\n\n${sourceLines.map(line => `- ${line}`).join('\n')}\n\n${SOURCE_FOOTNOTE}\n\nNo calls, requests, documents or payments were recorded besides these.${origin ? `\n\nSee the records behind these numbers:\n${origin}/owner/` : ''}\n\nReply to this email if anything looks off.`
      : items.length
      ? `Here is what your receptionist and assistant handled for ${brand.name} in ${period.label}:\n\n${items.map(item => `- ${item}`).join('\n')}${sourceBlock}\n\nEvery number is counted from what the system recorded that month.${origin ? `\n\nSee the calls, documents and invoices behind these numbers:\n${origin}/owner/` : ''}\n\nReply to this email if anything looks off.`
      : `Nothing was recorded for ${brand.name} in ${period.label}: no calls, requests, documents or payments came through. If you expected activity, reply to this email and we will check the connections.`;
    const html = clientReportPage({ company: brand.name, domain: record?.company?.domain || '', colour: brand.color, heading: `Your ${period.label} report`, body, preheader: items[0] || `Nothing was recorded in ${period.label}.` });
    return { period: { start: period.start.toISOString(), end: period.end.toISOString(), label: period.label }, metrics, previous: before, sources: bySource.sources, subject, body, html, from: senderFor(brand.name, env), replyTo: replyToFor(env), owner: ownerFacts(record) };
  }

  async function send(at) {
    const report = await build(at);
    if (!report.owner.addresses.length) return { ...report, sent: false, reason: 'No owner address on the company record.' };
    const accepted = await mail({ to: report.owner.addresses.length === 1 ? report.owner.addresses[0] : report.owner.addresses, subject: report.subject, body: report.body, html: report.html, from: report.from, replyTo: report.replyTo });
    return { ...report, sent: accepted === true };
  }

  // The platform owner's test copy, from the console: same report, sent only to the
  // platform owner's own addresses, with the subject marked as a test.
  // Sent from a company's own pages it goes to that company's own notification addresses.
  async function sendTest(at, { toOwner = false } = {}) {
    const report = await build(at);
    const to = toOwner ? report.owner.addresses : testRecipients(env);
    if (!to.length) return { ...report, sent: false, testTo: 0 };
    const accepted = await mail({ to: to.length === 1 ? to[0] : to, subject: `Test: ${report.subject}`, body: report.body, html: report.html, from: report.from, replyTo: report.replyTo });
    return { ...report, sent: accepted === true, testTo: to.length };
  }

  return { build, send, sendTest };
}

// The sender carries the client company's name. The address stays on a domain Resend has
// verified (VALUE_REPORT_FROM_ADDRESS, default reports@legacyai.space) until the company's
// own domain is verified there.
export function senderFor(name, env = process.env) {
  const address = String(env.VALUE_REPORT_FROM_ADDRESS || (ownDeployment(env) ? 'reports@legacyai.space' : /<([^<>\s]+)>/.exec(env.RESEND_FROM || '')?.[1] || env.RESEND_FROM || 'reports@legacyai.space')).trim();
  const display = String(name || '').replace(/["<>\\,;:@]/g, '').trim() || 'Your monthly report';
  return `${display} <${address}>`;
}
// Replies reach someone who reads them: VALUE_REPORT_REPLY_TO, else Legacy AI's owner on its
// own deployment. A client's report never points its replies, or a test copy, at Legacy AI.
export const replyToFor = (env = process.env) => String(env.VALUE_REPORT_REPLY_TO || (ownDeployment(env) ? OWNER_ADDRESSES[0] : '')).trim();
export const testRecipients = (env = process.env) => String(env.VALUE_REPORT_TEST_TO || (ownDeployment(env) ? OWNER_ADDRESSES[0] : '')).split(',').map(value => value.trim()).filter(Boolean);
function workspaceOrigin(record, env = process.env) {
  try { if (env.FRONTDESK_PUBLIC_ORIGIN) return new URL(env.FRONTDESK_PUBLIC_ORIGIN).origin; } catch { /* fall through */ }
  const domain = String(record?.company?.domain || '').trim();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? `https://${domain}` : '';
}

// Vercel Cron calls this on the 1st with CRON_SECRET; GET with the same secret
// and ?preview=1 returns the report without emailing it.
export function createValueReportHandler({ report, env = process.env, secretMatches } = {}) {
  return async request => {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
    if (!secretMatches(token, env.CRON_SECRET)) return json({ error: 'Not authorized.' }, 401);
    try {
      const preview = new URL(request.url).searchParams.get('preview') === '1';
      const result = preview ? await report.build() : await report.send();
      const { owner, html, ...rest } = result;
      return json({ ...rest, recipients: owner.addresses.length }, preview || result.sent ? 200 : 502);
    } catch { return json({ error: 'The monthly report could not be built.' }, 500); }
  };
}

// Console: GET previews this deployment's report (subject, text and the HTML page);
// POST {action:'test'} sends the test copy to the platform owner only.
export function createAdminValueReportHandler({ report, requireAdmin } = {}) {
  return async request => {
    try {
      await requireAdmin(request);
      if (request.method === 'GET') {
        const { owner, ...rest } = await report.build();
        return json({ ...rest, recipients: owner.addresses.length });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const body = await request.json().catch(() => ({}));
      if (body?.action !== 'test') return json({ error: 'Unknown action.' }, 400);
      const result = await report.sendTest();
      return json({ sent: result.sent, testTo: result.testTo, subject: result.subject }, result.sent ? 200 : 502);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The report could not be built. Try again in a minute.' }, status);
    }
  };
}

// The company's own page (/company/): the same preview, and a test copy that goes only to
// the notification addresses saved in this company's details.
export function createOwnerValueReportHandler({ report, requireOwner } = {}) {
  return async request => {
    try {
      await requireOwner(request);
      if (request.method === 'GET') {
        const { owner, ...rest } = await report.build();
        return json({ subject: rest.subject, html: rest.html, from: rest.from, recipients: owner.addresses });
      }
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const body = await request.json().catch(() => ({}));
      if (body?.action !== 'test') return json({ error: 'Unknown action.' }, 400);
      const result = await report.sendTest(undefined, { toOwner: true });
      if (!result.testTo) return json({ error: 'Add a notification email under Contacts first, so there is somewhere to send it.' }, 409);
      return result.sent ? json({ sent: true, sentTo: result.owner.addresses }) : json({ error: 'The test copy was not accepted for sending. Try again in a minute.' }, 502);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json({ error: status === 500 ? 'The report could not be built. Try again in a minute.' : error.message }, status);
    }
  };
}
