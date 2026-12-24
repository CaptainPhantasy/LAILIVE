import { sql } from 'drizzle-orm';

// Owner-scoped settings share the phone PIN's table. The notification names are
// the only ones this module owns; a missing row means the feature stays on so an
// existing deployment behaves exactly as before.
export const NOTIFICATION_SETTINGS = Object.freeze({
  digest: 'notifications_digest',
  chase: 'notifications_chase',
});

// The owner's own order for the workspace menu (lib/owner-menu.js).
export const MENU_SETTING = 'workspace_menu';

const ready = new WeakMap();

export function ensureOwnerSettingsSchema(db) {
  let pending = ready.get(db);
  if (!pending) {
    pending = (async () => {
      await db.execute(sql.raw("CREATE TABLE IF NOT EXISTS legacy_owner_settings (name text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())"));
      await db.execute(sql.raw('ALTER TABLE legacy_owner_settings ENABLE ROW LEVEL SECURITY'));
    })().catch(error => { ready.delete(db); throw error; });
    ready.set(db, pending);
  }
  return pending;
}

export async function readOwnerSetting(db, name, fallback = '') {
  await ensureOwnerSettingsSchema(db);
  return (await db.execute(sql`SELECT value FROM legacy_owner_settings WHERE name=${name}`)).rows[0]?.value ?? fallback;
}

export async function writeOwnerSetting(db, name, value) {
  await ensureOwnerSettingsSchema(db);
  await db.execute(sql`INSERT INTO legacy_owner_settings(name,value) VALUES (${name},${value}) ON CONFLICT(name) DO UPDATE SET value=excluded.value,updated_at=now()`);
}
