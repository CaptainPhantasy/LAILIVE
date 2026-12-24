import { NOTIFICATION_SETTINGS, readOwnerSetting, writeOwnerSetting } from './owner-settings.js';

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const statusOf = error => Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;

export async function notificationChoices(db) {
  const [digest, chase] = await Promise.all([
    readOwnerSetting(db, NOTIFICATION_SETTINGS.digest, 'on'),
    readOwnerSetting(db, NOTIFICATION_SETTINGS.chase, 'on'),
  ]);
  return { digest: digest !== 'off', chase: chase !== 'off' };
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
        schedule: { times: ['12:00', '18:00'], timezone: 'America/Indiana/Indianapolis', delivery: 'email' },
      });
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 2000) return json({ error: 'Too large.' }, 413);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: 'Invalid JSON request.' }, 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid JSON request.' }, 400);
      if (Object.keys(body).some(key => !['digest', 'chase'].includes(key))) return json({ error: 'Unknown notification choice.' }, 400);
      for (const key of ['digest', 'chase']) {
        if (body?.[key] !== undefined && typeof body[key] !== 'boolean') return json({ error: 'Notification choices must be on or off.' }, 400);
      }
      if (body?.digest === undefined && body?.chase === undefined) return json({ error: 'Nothing to change.' }, 400);
      if (body.digest !== undefined) await writeOwnerSetting(db, NOTIFICATION_SETTINGS.digest, body.digest ? 'on' : 'off');
      if (body.chase !== undefined) await writeOwnerSetting(db, NOTIFICATION_SETTINGS.chase, body.chase ? 'on' : 'off');
      return json({ choices: await notificationChoices(db) });
    } catch (error) {
      const status = statusOf(error);
      return json({ error: status === 401 || status === 403 ? error.message : request.method === 'GET' ? 'The notification choices could not be loaded.' : 'The notification choices could not be saved.' }, status);
    }
  };
}
