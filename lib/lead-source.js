import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasOwnerMarks, notMarked, NOT_A_LEAD } from './owner-mark-filters.js';

// Where each lead came from, and where the money came from.
//
// A lead's first touch is what the visitor's browser saw on their first page: campaign
// tags, an ad click id, the site that linked here, the landing page. It is stored once
// per lead and never overwritten, so a later visit from a bookmark does not erase the
// ad that found the customer. Money is traced only along links the system recorded:
// an invoice to the customer's own inquiry by email, or to the source someone wrote on
// the job. Anything else is reported as "Not traced", never guessed.

const text = max => z.string().trim().max(max).optional();
export const leadSourceInput = z.object({
  utm_source: text(120), utm_medium: text(120), utm_campaign: text(120), utm_term: text(120), utm_content: text(120),
  gclid: text(200), fbclid: text(200), msclkid: text(200),
  referrer: z.string().trim().max(300).regex(/^https?:\/\/[^\s?#]+$/).optional(),
  landing: z.string().trim().max(200).regex(/^\/[^\s?#]*$/).optional(),
  at: z.string().trim().max(40).optional(),
}).strict();

const host = value => { try { return new URL(value).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
const SEARCH = [[/(^|\.)google\./, 'Google search'], [/(^|\.)bing\.com$/, 'Bing search'], [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo search'], [/(^|\.)yahoo\./, 'Yahoo search']];
const SOCIAL = [[/(^|\.)(facebook|fb)\.com$|(^|\.)fb\.me$/, 'Facebook'], [/(^|\.)instagram\.com$/, 'Instagram'], [/(^|\.)nextdoor\.com$/, 'Nextdoor'], [/(^|\.)linkedin\.com$|(^|\.)lnkd\.in$/, 'LinkedIn'], [/(^|\.)yelp\.com$/, 'Yelp'], [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, 'YouTube'], [/(^|\.)t\.co$|(^|\.)(twitter|x)\.com$/, 'X']];
const paid = medium => /^(cpc|ppc|paid|paidsearch|paid_search|paid-social|paid_social|paidsocial|display|ads?)$/i.test(medium || '');
const title = value => String(value || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b[a-z]/g, letter => letter.toUpperCase());

// The names people use for an ad platform, and the one name the reports use for it. A paid
// campaign tag ("utm_source=facebook") and what the owner types ("facebook was 120") must
// come out the same, or his spend lands on a different line from its leads. The whole name
// must be the platform: "Google Workspace" is not Google Ads.
const PLATFORMS = [
  [/^(?:google(?:\s+ads?)?|adwords|google\s+adwords|googleads|ppc)$/i, 'Google Ads'],
  [/^(?:facebook|fb|instagram|ig|meta)(?:\s+(?:ads?|(?:and|or)\s+instagram(?:\s+ads?)?))?$/i, 'Facebook or Instagram ads'],
  [/^(?:bing|microsoft|msn)(?:\s+ads?)?$/i, 'Microsoft Ads'],
];
export const adPlatform = words => { const said = String(words || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); return PLATFORMS.find(([pattern]) => pattern.test(said))?.[1] || ''; };

// One plain name for a first touch. The rules, in order: an ad click id names the ad
// platform (it is put there by the platform, not typed by anyone); then the campaign
// tags as the advertiser wrote them; then the site that linked here; then "Direct".
export function classifyLeadSource(touch) {
  const t = touch && typeof touch === 'object' ? touch : {};
  const campaign = t.utm_campaign ? ` (${t.utm_campaign})` : '';
  if (t.gclid) return { label: `Google Ads${campaign}`, channel: 'paid' };
  if (t.msclkid) return { label: `Microsoft Ads${campaign}`, channel: 'paid' };
  if (t.fbclid && paid(t.utm_medium)) return { label: `Facebook or Instagram ads${campaign}`, channel: 'paid' };
  if (t.utm_source) {
    const named = title(t.utm_source);
    if (paid(t.utm_medium)) return { label: `${adPlatform(t.utm_source) || `${named} ads`}${campaign}`, channel: 'paid' };
    if (/^e-?mail$/i.test(t.utm_medium || '')) return { label: `Email: ${named}${campaign}`, channel: 'email' };
    return { label: `${named}${t.utm_medium ? ` (${t.utm_medium})` : ''}${campaign}`, channel: 'campaign' };
  }
  // A Facebook click id with no campaign tags is a link clicked on Facebook or Instagram;
  // it does not say whether the post was paid for.
  if (t.fbclid) return { label: 'Facebook or Instagram', channel: 'social' };
  const from = host(t.referrer);
  if (from) {
    const search = SEARCH.find(([pattern]) => pattern.test(from));
    if (search) return { label: search[1], channel: 'search' };
    const social = SOCIAL.find(([pattern]) => pattern.test(from));
    if (social) return { label: social[1], channel: 'social' };
    return { label: `Link from ${from}`, channel: 'referral' };
  }
  if (t.landing) return { label: 'Direct (typed the address, a bookmark, or an app that hides where it came from)', channel: 'direct' };
  return { label: NOT_RECORDED, channel: 'unknown' };
}
export const NOT_RECORDED = 'Not recorded';
export const NOT_TRACED = 'Not traced';

export async function ensureLeadSourceSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_lead_sources (
    kind text NOT NULL CHECK (kind IN ('inquiry','visitor','call')), subject text NOT NULL,
    label text NOT NULL, channel text NOT NULL, touch jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (kind, subject))`));
  // One row per phone number the business advertises; the label is the ad it is printed on.
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_tracking_numbers (number text PRIMARY KEY, label text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`));
  // The number each call was placed to, written when the call starts.
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_call_lines (call_id text PRIMARY KEY, dialled text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`));
  // What the owner says he spent, by source and month. The platform cannot see an ad account.
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_ad_spend (source text NOT NULL, month text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'), amount_cents integer NOT NULL CHECK (amount_cents >= 0), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (source, month))`));
  for (const table of ['legacy_lead_sources', 'legacy_tracking_numbers', 'legacy_call_lines', 'legacy_ad_spend']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}
const ready = new WeakMap();
// (A transaction handle is not remembered: its tables were made on the connection that opened it.)
const ensured = db => { if (typeof db?.rollback === 'function') return Promise.resolve();
  if (!ready.has(db)) ready.set(db, ensureLeadSourceSchema(db).catch(error => { ready.delete(db); throw error; })); return ready.get(db); };

// Keeps the first touch for a lead. A second write for the same lead changes nothing.
// Never throws: losing the source must not lose the lead.
export async function recordLeadSource(db, { kind, subject, touch }) {
  try {
    const parsed = leadSourceInput.safeParse(touch ?? {});
    if (!parsed.success || !Object.keys(parsed.data).length) return null;
    const { label, channel } = classifyLeadSource(parsed.data);
    await ensured(db);
    await db.execute(sql`INSERT INTO legacy_lead_sources(kind,subject,label,channel,touch) VALUES (${kind},${String(subject)},${label},${channel},${JSON.stringify(parsed.data)}::jsonb) ON CONFLICT (kind,subject) DO NOTHING`);
    return { label, channel };
  } catch { return null; }
}

// The source of each listed lead, by id. A database with no source table yet has none.
export async function leadSourcesFor(db, kind, subjects) {
  const ids = [...new Set(subjects.map(String))];
  if (!ids.length) return new Map();
  try {
    const rows = (await db.execute(sql`SELECT subject,label,channel,touch FROM legacy_lead_sources WHERE kind=${kind} AND subject IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`)).rows;
    return new Map(rows.map(row => [row.subject, { label: row.label, channel: row.channel, landing: row.touch?.landing || '', campaign: row.touch?.utm_campaign || '', referrer: row.touch?.referrer || '' }]));
  } catch { return new Map(); }
}
export const sourceLine = source => source ? `${source.label}${source.landing ? `, landed on ${source.landing}` : ''}` : NOT_RECORDED;

// Phone: the number a call was placed to, and the ad that number is printed on.
const E164 = /^\+[1-9][0-9]{7,14}$/;
export async function recordCallLine(db, { callId, dialled }) {
  try {
    const id = String(callId || '').trim().slice(0, 120), number = String(dialled || '').trim();
    if (!id || !E164.test(number)) return false;
    await ensured(db);
    await db.execute(sql`INSERT INTO legacy_call_lines(call_id,dialled) VALUES (${id},${number}) ON CONFLICT (call_id) DO NOTHING`);
    const named = (await db.execute(sql`SELECT label FROM legacy_tracking_numbers WHERE number=${number}`)).rows[0];
    await db.execute(sql`INSERT INTO legacy_lead_sources(kind,subject,label,channel,touch) VALUES ('call',${id},${named ? named.label : `Phone line ${number}`},'phone',${JSON.stringify({ dialled: number })}::jsonb) ON CONFLICT (kind,subject) DO NOTHING`);
    return true;
  } catch { return false; }
}
export async function setTrackingNumber(db, { number, label }) {
  const digits = String(number || '').trim(), name = String(label || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!E164.test(digits) || !name) return { ok: false, error: 'A phone number in +1... form and the name of the ad it is printed on are required.' };
  await ensured(db);
  await db.execute(sql`INSERT INTO legacy_tracking_numbers(number,label) VALUES (${digits},${name}) ON CONFLICT (number) DO UPDATE SET label=EXCLUDED.label`);
  return { ok: true, number: digits, label: name };
}
export async function setAdSpend(db, { source, month, amount }) {
  const name = String(source || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  // An amount that was left out is not zero. Zero is accepted only when it is written.
  const written = typeof amount === 'number' ? String(amount) : String(amount ?? '').replace(/[$,\s]/g, '');
  const dollars = /^\d+(?:\.\d+)?$/.test(written) ? Number(written) : NaN;
  if (!name || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(month || '')) || !Number.isFinite(dollars) || dollars < 0 || dollars > 1000000) return { ok: false, error: 'A source name, a month as YYYY-MM and an amount are required.' };
  await ensured(db);
  const cents = Math.round(dollars * 100);
  // One entry per source and month whatever capitals he used: "YARD SIGNS" corrects "Yard Signs".
  const updated = await db.execute(sql`UPDATE legacy_ad_spend SET source=${name}, amount_cents=${cents}, updated_at=now() WHERE lower(source)=lower(${name}) AND month=${month} RETURNING source`);
  if (!updated.rows.length) await db.execute(sql`INSERT INTO legacy_ad_spend(source,month,amount_cents) VALUES (${name},${month},${cents}) ON CONFLICT (source,month) DO UPDATE SET amount_cents=EXCLUDED.amount_cents, updated_at=now()`);
  return { ok: true, source: name, month, amount_cents: cents };
}

// A table a deployment has not started using yet has nothing to report; any other fault is
// thrown, so a report is never quietly short.
const missing = error => ['42P01', '42703'].includes(error?.code || error?.cause?.code);
const count = async (db, query) => { try { return (await db.execute(query)).rows; } catch (error) { if (missing(error)) return []; throw error; } };
const exists = async (db, table) => { try { return Boolean((await db.execute(sql`SELECT to_regclass(${table}) AS t`)).rows[0]?.t); } catch { return false; } };
const family = label => String(label || '').replace(/\s*\(.*$/, '').trim().toLowerCase();
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const monthName = month => { const [y, m] = String(month).split('-').map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }); };

// The source of a customer's own inquiry, found by email, as it stood at a moment: only an
// inquiry already recorded then can have started the work. A later inquiry from the same
// customer never reaches back to claim an earlier job or payment.
const emailSource = (email, at) => sql`(SELECT ls.label FROM legacy_inquiries i2 JOIN legacy_contacts c2 ON c2.id=i2.contact_id
    JOIN legacy_lead_sources ls ON ls.kind='inquiry' AND ls.subject=i2.id::text
    WHERE lower(c2.email)=lower(NULLIF(${email},'')) AND i2.created_at <= ${at}
      AND EXISTS (SELECT 1 FROM legacy_consent_events ev WHERE ev.inquiry_id=i2.id)
    ORDER BY i2.created_at LIMIT 1)`;

// Leads, jobs and paid invoices by source for a period [start, end).
//   leads:  inquiries a visitor submitted, by the first touch stored with them, plus calls by the line dialled.
//   jobs:   a job is traced to the inquiry named on it, else to the customer's inquiry by email (one already
//           recorded when the job was created), else to the source someone wrote on the job.
//   paid:   an invoice marked paid in the period is traced through the job it is registered to, as above,
//           because that link was recorded on purpose; with no job, or a job that names no source, to its
//           customer's inquiry by email (one already recorded when the invoice was written).
//   spend:  only when the caller names calendar months (the monthly report does). A digest covering a few
//           hours never shows a month's spend as if it belonged to that stretch.
// What no recorded link reaches is counted under "Not traced". Nothing is apportioned or estimated.
export async function moneyBySource(db, { start, end, spendMonths = [] }) {
  const s = new Date(start).toISOString(), e = new Date(end).toISOString();
  // A deployment that has not saved a sourced lead yet has no source tables; make them, so
  // its existing inquiries and payments are reported as "Not recorded" and "Not traced".
  await ensured(db);
  const hasJobs = await exists(db, 'legacy_jobs');
  const stillALead = notMarked(await hasOwnerMarks(db), 'inquiry', sql`i.id::text`, NOT_A_LEAD);
  const rows = new Map();
  const row = label => { if (!rows.has(label)) rows.set(label, { source: label, leads: 0, calls: 0, jobs: 0, paidCount: 0, paidCents: 0, spendCents: null, spendMonths: [] }); return rows.get(label); };
  for (const r of await count(db, sql`SELECT COALESCE(ls.label, ${NOT_RECORDED}) AS label, count(*)::int AS n FROM legacy_inquiries i
      LEFT JOIN legacy_lead_sources ls ON ls.kind='inquiry' AND ls.subject=i.id::text
      WHERE EXISTS (SELECT 1 FROM legacy_consent_events ev WHERE ev.inquiry_id=i.id) AND ${stillALead} AND i.created_at >= ${s}::timestamptz AND i.created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).leads += Number(r.n);
  for (const r of await count(db, sql`SELECT label, count(*)::int AS n FROM legacy_lead_sources WHERE kind='call' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).calls += Number(r.n);
  const jobSource = sql`COALESCE(
      (SELECT ls.label FROM legacy_lead_sources ls WHERE ls.kind='inquiry' AND ls.subject=NULLIF(to_jsonb(j)->>'inquiry_id','')),
      ${emailSource(sql`to_jsonb(j)->>'customer_email'`, sql`j.created_at`)},
      CASE WHEN NULLIF(j.source,'') IS NOT NULL THEN j.source || ' (as written on the job)' END)`;
  if (hasJobs) for (const r of await count(db, sql`SELECT COALESCE(${jobSource}, ${NOT_TRACED}) AS label, count(*)::int AS n FROM legacy_jobs j WHERE j.created_at >= ${s}::timestamptz AND j.created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).jobs += Number(r.n);
  // Invoices are used without jobs on some deployments; the job path is only asked when jobs exist.
  const throughJob = hasJobs ? sql`(SELECT ${jobSource} FROM legacy_jobs j WHERE j.id=i.job)` : sql`NULL::text`;
  for (const r of await count(db, sql`SELECT COALESCE(${throughJob}, ${emailSource(sql`d.recipient`, sql`d.created_at`)}, ${NOT_TRACED}) AS label, count(*)::int AS n, COALESCE(sum(i.amount_cents),0)::bigint AS cents
      FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document
      WHERE i.status='paid' AND i.paid_at >= ${s}::timestamptz AND i.paid_at < ${e}::timestamptz GROUP BY 1`)) { const target = row(r.label); target.paidCount += Number(r.n); target.paidCents += Number(r.cents); }
  // Spend the owner recorded for the named calendar months. An entry that names a source exactly
  // goes beside it. An entry that names only the platform goes beside its one campaign, or, when
  // the platform has several campaigns, on a line of its own: it is never handed to one of them.
  const months = [...new Set(spendMonths.filter(month => /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(month))))];
  const spend = months.length ? await count(db, sql`SELECT source, sum(amount_cents)::bigint AS cents FROM legacy_ad_spend WHERE month IN (${sql.join(months.map(month => sql`${month}`), sql`, `)}) GROUP BY 1`) : [];
  for (const entry of spend) {
    const listed = [...rows.values()];
    const exact = listed.find(candidate => same(candidate.source, entry.source));
    const kin = listed.filter(candidate => family(candidate.source) === family(entry.source));
    const named = /\(/.test(entry.source);
    const target = exact || (!named && kin.length === 1 ? kin[0] : row(named || !kin.length ? entry.source : `${kin[0].source.replace(/\s*\(.*$/, '')} (all campaigns)`));
    target.spendCents = (target.spendCents || 0) + Number(entry.cents); target.spendMonths = months;
  }
  const sources = [...rows.values()].sort((a, b) => b.paidCents - a.paidCents || b.leads + b.calls - (a.leads + a.calls) || a.source.localeCompare(b.source));
  return { sources, totals: { leads: sources.reduce((n, r) => n + r.leads, 0), calls: sources.reduce((n, r) => n + r.calls, 0), jobs: sources.reduce((n, r) => n + r.jobs, 0), paidCount: sources.reduce((n, r) => n + r.paidCount, 0), paidCents: sources.reduce((n, r) => n + r.paidCents, 0) } };
}

const money = cents => `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// One line per source, as the owner reads it in the digest and the monthly report.
export function sourceReportLines(report) {
  return report.sources.map(r => {
    const parts = [];
    if (r.leads) parts.push(plural(r.leads, 'inquiry', 'inquiries'));
    if (r.calls) parts.push(plural(r.calls, 'call'));
    if (r.jobs) parts.push(plural(r.jobs, 'job'));
    if (r.paidCount) parts.push(`${money(r.paidCents)} paid (${plural(r.paidCount, 'invoice')})`);
    if (r.spendCents !== null) parts.push(`${money(r.spendCents)} spent${r.spendMonths?.length ? ` in ${r.spendMonths.map(monthName).join(' and ')}` : ''}, as you recorded it`);
    return `${r.source}: ${parts.join(', ') || 'nothing in this period'}`;
  });
}
export const SOURCE_FOOTNOTE = 'A lead is counted where its first visit came from. Money is counted only where the system recorded the link: an invoice to the customer\'s own inquiry by email, or to the source written on its job. "Not traced" is real work with no recorded link, for example a cash job or a customer who called a number that is not tied to an ad. Nothing is estimated.';
