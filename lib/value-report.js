import { sql } from 'drizzle-orm';
import { loadCompanyRecord, ownerFacts, companyBrand } from './company-record.js';

// The monthly "what Easy Street did for you" report a client owner receives on the
// 1st. Every number is a count of rows the platform itself recorded in that month;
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

export function createValueReport({ getDb, mail, env = process.env, now = Date.now } = {}) {
  const db = () => getDb();
  // One number per query; a missing table or column means "not in use", not zero.
  // Only a missing table or column (Postgres 42P01 / 42703) means the service is
  // not in use; any other failure stops the report so no misleading email goes out.
  const missing = error => ['42P01', '42703'].includes(error?.code || error?.cause?.code);
  const count = async query => { try { return Number((await db().execute(query)).rows[0]?.n ?? 0); } catch (error) { if (missing(error)) return null; throw error; } };

  // One call can write several phone events (its report plus a request), so calls
  // are counted by call id; an event without one counts once on its own.
  async function measure({ start, end, timeZone }) {
    const s = start.toISOString(), e = end.toISOString();
    const local = sql`(created_at AT TIME ZONE ${timeZone})`;
    const [calls, realCalls, afterHours, webRequests, inquiries, bookings, quotes, invoicesSent, paidCount, paidCents, reviewsAsked, happyReviews, privateNotes, contentApproved] = await Promise.all([
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND summary !~* 'no conversation' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(DISTINCT CASE WHEN conversation_id <> '' THEN conversation_id ELSE id::text END)::int AS n FROM legacy_assistant_events WHERE channel='phone' AND summary !~* 'no conversation' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz AND (extract(isodow FROM ${local}) > 5 OR extract(hour FROM ${local}) < 8 OR extract(hour FROM ${local}) >= 17)`),
      count(sql`SELECT count(*)::int AS n FROM legacy_assistant_events WHERE channel='web' AND kind='contact_request' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
      count(sql`SELECT count(*)::int AS n FROM legacy_inquiries WHERE created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz`),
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
    return { calls, realCalls, afterHours, webRequests, inquiries, bookings, quotes, invoicesSent, paidCount, paidCents, reviewsAsked, happyReviews, privateNotes, contentApproved };
  }

  function lines(m) {
    const out = [];
    if (m.calls !== null && m.calls > 0) out.push(`${plural(m.realCalls ?? 0, 'call')} answered by your receptionist, each summarized and sent to you when it ended${m.calls > (m.realCalls ?? 0) ? ` (plus ${plural(m.calls - (m.realCalls ?? 0), 'caller')} who hung up before speaking)` : ''}.`);
    if (m.afterHours) out.push(`${plural(m.afterHours, 'call')} came in outside 8 AM to 5 PM on weekdays, when nobody would have picked up.`);
    if (m.webRequests) out.push(`${plural(m.webRequests, 'website visitor')} asked to be contacted through the chat.`);
    if (m.inquiries) out.push(`${plural(m.inquiries, 'inquiry', 'inquiries')} recorded.`);
    if (m.bookings) out.push(`${plural(m.bookings, 'appointment')} booked straight onto your calendar.`);
    if (m.quotes) out.push(`${plural(m.quotes, 'quote')} sent to customers on your letterhead.`);
    if (m.invoicesSent) out.push(`${plural(m.invoicesSent, 'invoice')} sent.`);
    if (m.paidCount) out.push(`${plural(m.paidCount, 'invoice')} marked paid, ${money(m.paidCents)} recorded.`);
    if (m.reviewsAsked) out.push(`${plural(m.reviewsAsked, 'customer')} sent a review request.`);
    if (m.happyReviews) out.push(`${plural(m.happyReviews, 'customer')} rated you 4 or 5 stars.`);
    if (m.privateNotes) out.push(`${plural(m.privateNotes, 'customer')} sent you a private note about a problem.`);
    if (m.contentApproved) out.push(`${plural(m.contentApproved, 'post')} written and approved for your marketing.`);
    return out;
  }

  async function build(at = new Date(now())) {
    const record = await loadCompanyRecord({ getDb, env });
    const timeZone = record?.company?.timezone || 'America/Indianapolis';
    const period = previousMonth(at, timeZone);
    const metrics = await measure({ ...period, timeZone });
    const brand = companyBrand(record);
    const items = lines(metrics);
    const subject = `${brand.name}: what Easy Street did for you in ${period.label}`;
    const body = items.length
      ? `Here is what was handled for ${brand.name} in ${period.label}:\n\n${items.map(item => `• ${item}`).join('\n')}\n\nEvery number above is counted from what the system recorded that month. Reply to this email if anything looks off.`
      : `Nothing was recorded for ${brand.name} in ${period.label}: no calls, requests, documents or payments went through Easy Street. If you expected activity, reply to this email so we can check the connections.`;
    return { period: { start: period.start.toISOString(), end: period.end.toISOString(), label: period.label }, metrics, subject, body, owner: ownerFacts(record) };
  }

  async function send(at) {
    const report = await build(at);
    if (!report.owner.addresses.length) return { ...report, sent: false, reason: 'No owner address on the company record.' };
    const accepted = await mail({ to: report.owner.addresses.length === 1 ? report.owner.addresses[0] : report.owner.addresses, subject: report.subject, body: report.body });
    return { ...report, sent: accepted === true };
  }

  return { build, send };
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
      const { owner, ...rest } = result;
      return json({ ...rest, recipients: owner.addresses.length }, preview || result.sent ? 200 : 502);
    } catch { return json({ error: 'The monthly report could not be built.' }, 500); }
  };
}
