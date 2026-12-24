import { sql } from 'drizzle-orm';
import { readOwnerToken } from './owner-documents-core.js';

// The record of every time the administrator opened this install, and the two questions
// the rest of the code asks about it: is the door open at all, and is this visit still on.
// The door itself is lib/administrator-door.js.

export function doorSettings(env = process.env) {
  const projectId = String(env.CONSOLE_PROJECT_ID || '').trim();
  const issuer = String(env.CONSOLE_ISSUER || '').trim().replace(/\/+$/, '');
  const open = /^prj_[A-Za-z0-9]{8,64}$/.test(projectId) && /^https:\/\/oidc\.vercel\.com(\/[a-z0-9-]+)?$/.test(issuer);
  return { open, projectId, issuer };
}

const schemaReady = new WeakMap();
export function ensureVisits(db) {
  if (!schemaReady.has(db)) {
    schemaReady.set(db, (async () => {
      await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_administrator_visits (id uuid PRIMARY KEY, reason text NOT NULL DEFAULT '', code_hash text UNIQUE, code_expires_at timestamptz NOT NULL, asked_at timestamptz NOT NULL, entered_at timestamptz, ends_at timestamptz, ended_at timestamptz, ended_by text)`));
      await db.execute(sql.raw('ALTER TABLE legacy_administrator_visits ENABLE ROW LEVEL SECURITY'));
    })().catch(error => { schemaReady.delete(db); throw error; }));
  }
  return schemaReady.get(db);
}
const tableMissing = error => (error?.code || error?.cause?.code) === '42P01';

/** Is this administrator visit still open? A visit that was ended, ran out or was never recorded is not. */
export async function visitIsOpen(db, id, now = Date.now()) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return false;
  try {
    const row = (await db.execute(sql`SELECT 1 AS yes FROM legacy_administrator_visits WHERE id=${id}::uuid AND entered_at IS NOT NULL AND ended_at IS NULL AND ends_at > ${new Date(now).toISOString()}::timestamptz`)).rows[0];
    return Boolean(row);
  } catch (error) { if (tableMissing(error)) return false; throw error; }
}

/** Marks a visit as left. Called by Sign out as well, so the owner sees when it ended. */
export async function endVisit(db, id, by, now = Date.now()) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return false;
  await ensureVisits(db);
  const at = new Date(now).toISOString();
  return Boolean((await db.execute(sql`UPDATE legacy_administrator_visits SET ended_at=${at}::timestamptz, ended_by=${by}, code_hash=NULL WHERE id=${id}::uuid AND ended_at IS NULL AND (ends_at IS NULL OR ends_at > ${at}::timestamptz) RETURNING id`)).rows[0]);
}

// Pages such as a draft's review or an invoice reminder open with a signed link that lasts
// for days. One handed to the administrator carries the visit it was made in, so it stops
// working when the visit does. `who` is what requireOwner answered.
export const inVisit = who => (who?.visit ? { visit: who.visit } : {});
/** Reads a signed link; one made in an administrator's visit counts only while that visit is open. */
export async function readLink(token, { getDb, env = process.env, now = Date.now } = {}) {
  const access = readOwnerToken(token, env.RECEPTIONIST_SESSION_SECRET, now());
  if (!access?.visit) return access;
  return doorSettings(env).open && await visitIsOpen(getDb(), access.visit, now()) ? access : null;
}
