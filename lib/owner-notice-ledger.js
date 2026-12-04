import { sql } from 'drizzle-orm';

// Owner notices from public pages (the chat, Book Online) are claimed by key
// before they are sent, so a retry or a replayed booking never sends one twice
// and a notice whose email failed is sent by the next attempt. A claim is
// 'pending' while its email is on the way and 'delivered' once it went; a
// failed send gives the claim back, and a pending claim left by an attempt
// that died is taken over after two minutes.
export function createNoticeLedger({ getDb }) {
  let ready;
  const ensure = () => ready ||= (async () => {
    await getDb().execute(sql`CREATE TABLE IF NOT EXISTS legacy_closer_messages (key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`);
    await getDb().execute(sql.raw(`ALTER TABLE legacy_closer_messages ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'delivered'`));
  })().catch(error => { ready = null; throw error; });
  const claim = async key => {
    await ensure();
    if ((await getDb().execute(sql`INSERT INTO legacy_closer_messages(key,status) VALUES (${key},'pending') ON CONFLICT DO NOTHING RETURNING key`)).rows.length) return 'claimed';
    if ((await getDb().execute(sql`UPDATE legacy_closer_messages SET created_at=now() WHERE key=${key} AND status='pending' AND created_at < now() - interval '2 minutes' RETURNING key`)).rows.length) return 'claimed';
    const row = (await getDb().execute(sql`SELECT status FROM legacy_closer_messages WHERE key=${key}`)).rows[0];
    return row?.status === 'delivered' ? 'delivered' : 'pending';
  };
  const settle = async (key, delivered) => delivered
    ? getDb().execute(sql`UPDATE legacy_closer_messages SET status='delivered' WHERE key=${key}`)
    : getDb().execute(sql`DELETE FROM legacy_closer_messages WHERE key=${key} AND status='pending'`);
  return { claim, settle };
}
