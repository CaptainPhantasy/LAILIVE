import { sql } from 'drizzle-orm';
import { textablePhone, wordingVersion } from './texting-rules.js';

// The record of who agreed, on Book Online, to be texted, in the exact words they saw.
// The website only keeps this record. No text may be sent on it without first checking for
// a later STOP from the same number.
export function createTextConsent({ getDb }) {
  let ready;
  const ensure = () => ready ||= (async () => {
    await getDb().execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_text_consent (id bigserial PRIMARY KEY, phone text NOT NULL, state text NOT NULL CHECK (state IN ('given','withdrawn','lifted')), source text NOT NULL, ref text NOT NULL, wording text NOT NULL DEFAULT '', wording_version text NOT NULL DEFAULT '', at timestamptz NOT NULL DEFAULT now(), UNIQUE (source, ref, state))`));
    await getDb().execute(sql.raw('ALTER TABLE legacy_text_consent ENABLE ROW LEVEL SECURITY'));
  })().catch(error => { ready = null; throw error; });
  // Adds one line. The same form sent twice is one line.
  async function recordConsent({ phone, state, source, ref, wording = '' }) {
    const to = textablePhone(phone);
    if (!to || !['given', 'withdrawn'].includes(state) || !source || !ref) return false;
    await ensure();
    await getDb().execute(sql`INSERT INTO legacy_text_consent(phone,state,source,ref,wording,wording_version) VALUES (${to},${state},${String(source).slice(0, 40)},${String(ref).slice(0, 200)},${wording},${wording ? wordingVersion(wording) : ''}) ON CONFLICT (source, ref, state) DO NOTHING`);
    return true;
  }
  return { recordConsent };
}
