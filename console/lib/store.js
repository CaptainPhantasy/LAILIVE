import { sql } from 'drizzle-orm';

// Everything the console keeps. No customer of any client, and no key to any client.
//   legacy_tenants      the client list (same table shape the FlipSpeak check reads)
//   flipspeak_access    fingerprints of FlipSpeak codes (lib/flipspeak-access.js)
//   console_*           the administrator's passkeys, sessions, recovery codes and log
const TABLES = [
  `CREATE TABLE IF NOT EXISTS legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}'::jsonb, status text NOT NULL DEFAULT 'waiting', platform jsonb, updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS flipspeak_access (slug text PRIMARY KEY, code_hash text, enabled boolean NOT NULL DEFAULT false, issued_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS console_passkeys (id text PRIMARY KEY, public_key text NOT NULL, counter bigint NOT NULL DEFAULT 0, transports jsonb NOT NULL DEFAULT '[]'::jsonb, name text NOT NULL, synced boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS console_sessions (id_hash text PRIMARY KEY, kind text NOT NULL, setup_hash text, created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS console_challenges (id uuid PRIMARY KEY, challenge text NOT NULL, purpose text NOT NULL, session_hash text NOT NULL DEFAULT '', expires_at timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS console_recovery_codes (code_hash text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), used_at timestamptz)`,
  `CREATE TABLE IF NOT EXISTS console_setup_phrases (phrase_hash text PRIMARY KEY, used_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS console_attempts (id bigserial PRIMARY KEY, at timestamptz NOT NULL, from_hash text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS console_events (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), kind text NOT NULL, detail text NOT NULL DEFAULT '')`,
];
const ready = new WeakMap();
export function ensureStore(db) {
  if (!ready.has(db)) {
    ready.set(db, (async () => {
      for (const table of TABLES) {
        await db.execute(sql.raw(table));
        await db.execute(sql.raw(`ALTER TABLE ${/EXISTS (\w+)/.exec(table)[1]} ENABLE ROW LEVEL SECURITY`));
      }
      await db.execute(sql.raw('CREATE UNIQUE INDEX IF NOT EXISTS flipspeak_access_code_hash ON flipspeak_access (code_hash) WHERE code_hash IS NOT NULL'));
    })().catch(error => { ready.delete(db); throw error; }));
  }
  return ready.get(db);
}
export const logEvent = (db, kind, detail = '') => db.execute(sql`INSERT INTO console_events(kind,detail) VALUES (${kind},${String(detail).slice(0, 300)})`);
