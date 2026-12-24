import { sql } from 'drizzle-orm';
import { z } from 'zod';

// Where each lead came from: what the visitor's browser saw on their first page (campaign
// tags, an ad click id, the site that linked here, the landing page). Stored once per lead
// and never overwritten, so a later visit from a bookmark does not erase the ad that
// found the customer.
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
  await db.execute(sql.raw('ALTER TABLE legacy_lead_sources ENABLE ROW LEVEL SECURITY'));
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
