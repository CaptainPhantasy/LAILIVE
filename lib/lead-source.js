import { sql } from 'drizzle-orm';
import { z } from 'zod';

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
    if (paid(t.utm_medium)) return { label: `${named} ads${campaign}`, channel: 'paid' };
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
const ensured = db => { if (!ready.has(db)) ready.set(db, ensureLeadSourceSchema(db).catch(error => { ready.delete(db); throw error; })); return ready.get(db); };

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
  const name = String(source || '').replace(/\s+/g, ' ').trim().slice(0, 120), dollars = Number(String(amount ?? '').replace(/[$,\s]/g, ''));
  if (!name || !/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(String(month || '')) || !Number.isFinite(dollars) || dollars < 0 || dollars > 1000000) return { ok: false, error: 'A source name, a month as YYYY-MM and an amount are required.' };
  await ensured(db);
  await db.execute(sql`INSERT INTO legacy_ad_spend(source,month,amount_cents) VALUES (${name},${month},${Math.round(dollars * 100)}) ON CONFLICT (source,month) DO UPDATE SET amount_cents=EXCLUDED.amount_cents, updated_at=now()`);
  return { ok: true, source: name, month, amount_cents: Math.round(dollars * 100) };
}

const count = async (db, query) => { try { return (await db.execute(query)).rows; } catch { return []; } };
// The source a spend entry or a job note names is matched to a lead source by its first
// words, ignoring case and a campaign in brackets, so "google ads" meets "Google Ads (spring)".
const family = label => String(label || '').replace(/\s*\(.*$/, '').trim().toLowerCase();

// Leads, jobs and paid invoices by source for a period [start, end).
//   leads:  inquiries a visitor submitted, by the first touch stored with them, plus calls by the line dialled.
//   jobs:   a job is traced to the inquiry named on it, else to the customer's inquiry by email, else to the
//           source someone wrote on the job ("as written on the job").
//   paid:   an invoice marked paid in the period is traced to its customer's inquiry by email, else through
//           its linked job as above.
// What no recorded link reaches is counted under "Not traced". Nothing is apportioned or estimated.
export async function moneyBySource(db, { start, end }) {
  const s = new Date(start).toISOString(), e = new Date(end).toISOString();
  const rows = new Map();
  const row = label => { if (!rows.has(label)) rows.set(label, { source: label, leads: 0, calls: 0, jobs: 0, paidCount: 0, paidCents: 0, spendCents: null }); return rows.get(label); };
  // The first source recorded for each customer email, from inquiries they submitted themselves.
  const byEmail = sql`SELECT DISTINCT ON (lower(c.email)) lower(c.email) AS email, COALESCE(ls.label, ${NOT_RECORDED}) AS label
    FROM legacy_inquiries i JOIN legacy_contacts c ON c.id=i.contact_id
    LEFT JOIN legacy_lead_sources ls ON ls.kind='inquiry' AND ls.subject=i.id::text
    WHERE EXISTS (SELECT 1 FROM legacy_consent_events ev WHERE ev.inquiry_id=i.id)
    ORDER BY lower(c.email), (ls.label IS NULL), i.created_at`;
  for (const r of await count(db, sql`SELECT COALESCE(ls.label, ${NOT_RECORDED}) AS label, count(*)::int AS n FROM legacy_inquiries i
      LEFT JOIN legacy_lead_sources ls ON ls.kind='inquiry' AND ls.subject=i.id::text
      WHERE EXISTS (SELECT 1 FROM legacy_consent_events ev WHERE ev.inquiry_id=i.id) AND i.created_at >= ${s}::timestamptz AND i.created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).leads += Number(r.n);
  for (const r of await count(db, sql`SELECT label, count(*)::int AS n FROM legacy_lead_sources WHERE kind='call' AND created_at >= ${s}::timestamptz AND created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).calls += Number(r.n);
  const jobSource = sql`COALESCE(
      (SELECT ls.label FROM legacy_lead_sources ls WHERE ls.kind='inquiry' AND ls.subject=(to_jsonb(j)->>'inquiry_id')),
      (SELECT be.label FROM (${byEmail}) be WHERE be.email=lower(NULLIF(to_jsonb(j)->>'customer_email','')) AND be.label <> ${NOT_RECORDED}),
      CASE WHEN NULLIF(j.source,'') IS NOT NULL THEN j.source || ' (as written on the job)' END)`;
  for (const r of await count(db, sql`SELECT COALESCE(${jobSource}, ${NOT_TRACED}) AS label, count(*)::int AS n FROM legacy_jobs j WHERE j.created_at >= ${s}::timestamptz AND j.created_at < ${e}::timestamptz GROUP BY 1`)) row(r.label).jobs += Number(r.n);
  for (const r of await count(db, sql`SELECT COALESCE(
        (SELECT be.label FROM (${byEmail}) be WHERE be.email=lower(NULLIF(d.recipient,'')) AND be.label <> ${NOT_RECORDED}),
        (SELECT ${jobSource} FROM legacy_jobs j WHERE j.id=i.job),
        ${NOT_TRACED}) AS label, count(*)::int AS n, COALESCE(sum(i.amount_cents),0)::bigint AS cents
      FROM legacy_invoices i JOIN legacy_owner_documents d ON d.id=i.document
      WHERE i.status='paid' AND i.paid_at >= ${s}::timestamptz AND i.paid_at < ${e}::timestamptz GROUP BY 1`)) { const target = row(r.label); target.paidCount += Number(r.n); target.paidCents += Number(r.cents); }
  // Spend the owner recorded for the months the period touches, matched to a source by name.
  const months = []; for (let at = new Date(Date.UTC(new Date(s).getUTCFullYear(), new Date(s).getUTCMonth(), 1)); at < new Date(e); at.setUTCMonth(at.getUTCMonth() + 1)) months.push(at.toISOString().slice(0, 7));
  const spend = months.length ? await count(db, sql`SELECT source, sum(amount_cents)::bigint AS cents FROM legacy_ad_spend WHERE month IN (${sql.join(months.map(month => sql`${month}`), sql`, `)}) GROUP BY 1`) : [];
  for (const entry of spend) {
    const match = [...rows.values()].filter(candidate => family(candidate.source) === family(entry.source));
    if (match.length) { match[0].spendCents = (match[0].spendCents || 0) + Number(entry.cents); }
    else row(title(entry.source)).spendCents = Number(entry.cents);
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
    if (r.spendCents !== null) parts.push(`${money(r.spendCents)} spent, as you recorded it`);
    return `${r.source}: ${parts.join(', ') || 'nothing in this period'}`;
  });
}
export const SOURCE_FOOTNOTE = 'A lead is counted where its first visit came from. Money is counted only where the system recorded the link: an invoice to the customer\'s own inquiry by email, or to the source written on its job. "Not traced" is real work with no recorded link, for example a cash job or a customer who called a number that is not tied to an ad. Nothing is estimated.';
