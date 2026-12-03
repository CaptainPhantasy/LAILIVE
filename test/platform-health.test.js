import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createAdminHealthHandler, readPlatformHealth } from '../lib/platform-health.js';

const now = Date.parse('2026-12-03T07:00:00Z');

test('health shows the newest result per check, open incidents and 30-day activity', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    await pg.query(`CREATE TABLE legacy_monitor_checks (id bigserial PRIMARY KEY, kind text NOT NULL, target text NOT NULL, ok boolean NOT NULL, detail text NOT NULL DEFAULT '', latency_ms integer, created_at timestamptz NOT NULL DEFAULT now())`);
    await pg.query(`INSERT INTO legacy_monitor_checks(kind,target,ok,detail,created_at) VALUES
      ('http','https://legacyai.space/',false,'HTTP 500','2026-12-03T05:41:00Z'),
      ('http','https://legacyai.space/',true,'HTTP 200','2026-12-03T06:41:00Z'),
      ('service','Phone line +18124123454 (SignalWire)',false,'+18124123454 has no call handler, so calls go unanswered.','2026-12-03T06:41:00Z'),
      ('tls','legacyai.space',true,'60 days remaining','2026-11-20T06:41:00Z')`);
    await pg.query(`CREATE TABLE legacy_monitor_incidents (id uuid PRIMARY KEY, kind text NOT NULL, target text NOT NULL, detail text NOT NULL, opened_at timestamptz NOT NULL, recovered_at timestamptz)`);
    await pg.query(`INSERT INTO legacy_monitor_incidents VALUES ('11111111-1111-4111-8111-111111111111','service','Phone line +18124123454 (SignalWire)','no call handler','2026-12-03T06:41:00Z',NULL)`);
    await pg.query(`CREATE TABLE legacy_invoices (document uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount_cents integer NOT NULL, status text NOT NULL, paid_at timestamptz)`);
    await pg.query(`INSERT INTO legacy_invoices(amount_cents,status,paid_at) VALUES (53500,'paid','2026-11-25T15:00:00Z'),(100,'paid','2026-10-01T15:00:00Z')`);
    const health = await readPlatformHealth(db, now);
    assert.equal(health.checks.length, 2, 'the stale certificate check (13 days old) is left out');
    assert.equal(health.checks.find(check => check.kind === 'http').ok, true, 'only the newest page result counts');
    assert.equal(health.failing, 1);
    assert.equal(health.incidents.length, 1);
    assert.equal(health.lastRun, '2026-12-03T06:41:00.000Z');
    assert.equal(health.activity30d.paidCents, 53500);
    assert.equal(health.activity30d.calls, null, 'a table that does not exist reads as no data');
    await pg.query(`CREATE TABLE legacy_assistant_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, channel text NOT NULL, conversation_id text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`);
    await pg.query(`INSERT INTO legacy_assistant_events(kind,channel,conversation_id,created_at) VALUES ('contact_request','phone','call-1','2026-12-01T15:00:00Z'),('unanswered_question','phone','call-1','2026-12-01T15:01:00Z'),('contact_request','phone','call-2','2026-12-02T15:00:00Z'),('contact_request','phone','','2026-12-02T16:00:00Z'),('contact_request','web','chat-1','2026-12-02T16:00:00Z')`);
    assert.equal((await readPlatformHealth(db, now)).activity30d.calls, 3, 'two events from one call count as one call');
  } finally { await pg.close(); }
});

test('the health card is admin-only and read-only', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const denied = createAdminHealthHandler({ getDb: () => db, requireAdmin: async () => { throw Object.assign(new Error('Sign in to the platform console.'), { status: 401 }); } });
    assert.equal((await denied(new Request('https://legacyai.space/api/admin/health'))).status, 401);
    const handler = createAdminHealthHandler({ getDb: () => db, requireAdmin: async () => ({}), now: () => now });
    assert.equal((await handler(new Request('https://legacyai.space/api/admin/health', { method: 'POST' }))).status, 405);
    const empty = await (await handler(new Request('https://legacyai.space/api/admin/health'))).json();
    assert.deepEqual(empty.checks, []);
    assert.equal(empty.lastRun, null);
  } finally { await pg.close(); }
});
