import { sql } from 'drizzle-orm';

// Returning callers. Every finished call's report is already stored by
// /api/frontdesk/message as a legacy_assistant_events row (channel 'phone',
// contact = the caller's number, summary = the call summary), whether the call
// was answered by the dashboard script or by this code. Darla gets the latest
// summary for the number that is calling now, so she can say "last time you
// asked about...". Nothing new is stored.

const LOOKBACK_DAYS = 365;
const MAX_SUMMARY_CHARS = 600;
const LOOKUP_TIMEOUT_MS = 1500;

/**
 * The newest stored call summary for this number, cut to a short paragraph,
 * or '' when there is none, the database is slow (1.5 s) or anything fails.
 * A call must never wait on, or fail because of, this lookup.
 */
export async function lastCallSummary({ getDb, number, now = new Date(), timeoutMs = LOOKUP_TIMEOUT_MS }) {
  if (!/^\+[1-9][0-9]{7,14}$/.test(String(number || ''))) return '';
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86400000).toISOString();
  const query = (async () => {
    const result = await getDb().execute(sql`SELECT summary FROM legacy_assistant_events WHERE channel = 'phone' AND contact = ${number} AND summary <> '' AND created_at >= ${since}::timestamptz ORDER BY created_at DESC LIMIT 1`);
    const row = (Array.isArray(result) ? result : result?.rows || [])[0];
    return clip(row?.summary);
  })();
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(''), timeoutMs); });
  try { return await Promise.race([query.catch(() => ''), timeout]); }
  finally { clearTimeout(timer); }
}

// One paragraph, no line breaks (it sits inside the prompt), at most 600 characters.
function clip(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_SUMMARY_CHARS) return text;
  const cut = text.slice(0, MAX_SUMMARY_CHARS);
  const end = cut.lastIndexOf('. ');
  return end > 200 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

/** +13175550100 → "(317) 555-0100"; other countries keep the + form. */
export function spokenNumber(e164) {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(e164 || ''));
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : String(e164 || '');
}
