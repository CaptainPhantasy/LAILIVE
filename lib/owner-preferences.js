import { NOTIFICATION_SETTINGS, MENU_SETTING, readOwnerSetting, writeOwnerSetting } from './owner-settings.js';
import { tidy } from './owner-menu.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const statusOf = error => Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;

export async function notificationChoices(db) {
  const [digest, chase] = await Promise.all([
    readOwnerSetting(db, NOTIFICATION_SETTINGS.digest, 'on'),
    readOwnerSetting(db, NOTIFICATION_SETTINGS.chase, 'on'),
  ]);
  return { digest: digest !== 'off', chase: chase !== 'off' };
}

// The owner's own menu for the workspace: the order of the screens, what sits on the
// phone's bottom bar, and what is hidden. Null until the owner changes it. Whatever is
// stored is read through tidy(), so a screen added later is never missing from it.
export async function workspaceMenu(db) {
  const saved = await readOwnerSetting(db, MENU_SETTING, '');
  if (!saved) return null;
  try { return tidy(JSON.parse(saved)); } catch { return null; }
}

// The two recurring owner emails: the scheduled digest, and the invoice due
// notices that only ever go to the owner. Both default on. The choices control
// the scheduled sends; an explicit "send a digest now" still sends.
export function createOwnerPreferencesHandler({ getDb, requireOwner } = {}) {
  return async request => {
    try {
      await requireOwner(request);
      const db = getDb();
      if (request.method === 'GET') return json({
        choices: await notificationChoices(db),
        menu: await workspaceMenu(db),
        schedule: { times: ['12:00', '18:00'], timezone: 'America/Indiana/Indianapolis', delivery: 'email' },
      });
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 2000) return json({ error: 'Too large.' }, 413);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON request.' }, 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid JSON request.' }, 400);
      if (Object.keys(body).some(key => !['digest', 'chase', 'menu'].includes(key))) return json({ error: 'Unknown notification choice.' }, 400);
      for (const key of ['digest', 'chase']) {
        if (body?.[key] !== undefined && typeof body[key] !== 'boolean') return json({ error: 'Notification choices must be on or off.' }, 400);
      }
      const { menu } = body;
      if (menu !== undefined && (!menu || typeof menu !== 'object' || Array.isArray(menu) || !['order', 'bar', 'hidden'].every(part => Array.isArray(menu[part])))) return json({ error: 'The menu could not be read.' }, 400);
      if (body?.digest === undefined && body?.chase === undefined && menu === undefined) return json({ error: 'Nothing to change.' }, 400);
      if (body.digest !== undefined) await writeOwnerSetting(db, NOTIFICATION_SETTINGS.digest, body.digest ? 'on' : 'off');
      if (body.chase !== undefined) await writeOwnerSetting(db, NOTIFICATION_SETTINGS.chase, body.chase ? 'on' : 'off');
      if (menu !== undefined) await writeOwnerSetting(db, MENU_SETTING, JSON.stringify(tidy(menu)));
      return json({ choices: await notificationChoices(db), menu: await workspaceMenu(db) });
    } catch (error) {
      const status = statusOf(error);
      return json({ error: status === 401 || status === 403 ? error.message : request.method === 'GET' ? 'Your choices could not be loaded.' : 'Your choices could not be saved.' }, status);
    }
  };
}
