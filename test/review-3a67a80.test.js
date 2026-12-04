import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createServiceRunner } from '../lib/darla-services.js';
import { createCompetitorWatch } from '../lib/competitor-watch.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Review 6182382965 on 3a67a80: three findings, each a test here.
const own = `${'e'.repeat(64)}@group.calendar.google.com`;
const client = { TENANT_SLUG: 'fixture-plumbing', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://fixtureplumbing.example' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixtureplumbing.example' }, owner: { signInEmail: 'owner@fixtureplumbing.example', notificationEmails: ['owner@fixtureplumbing.example'] } };
const config = { business: { legal_name: 'Fixture Plumbing' }, pricing: { hours: 'Monday–Friday 8am–5pm' }, routing: { public_phone: '(812) 555-0100' } };
const time = Date.parse('2026-12-03T19:00:00Z');
async function provision(pg) {
  await pg.query("CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL DEFAULT '{}', status text NOT NULL DEFAULT 'ready', platform jsonb)");
  await pg.query('INSERT INTO legacy_tenants(slug, config, platform) VALUES ($1, $2::jsonb, $3::jsonb)', ['fixture-plumbing', JSON.stringify(config), JSON.stringify(record)]);
}
// Its two Book Online findings are covered, with every later case, in
// test/book-online-outcomes.test.js.

test('a competitor change whose email failed is named to him and found again on the next check', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = []; let mailUp = false;
  let page = '<p>Drain cleaning $99</p>';
  const mail = async message => { if (!mailUp) return false; sent.push(message); return true; };
  const fetcher = async () => new Response(page, { status: 200 });
  const env = { RECEPTIONIST_SESSION_SECRET: client.RECEPTIONIST_SESSION_SECRET, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
  const runner = fields => createServiceRunner({ getDb: () => db, mail, env, now: () => time, extractService: async () => fields, factories: { competitors: ({ env: scoped }) => createCompetitorWatch({ getDb: () => db, mail, env: scoped, now: () => time, fetcher }) } });
  try {
    mailUp = true;
    const added = await runner({ url: 'https://rival.example/prices', label: 'Rival prices' })('competitor_watch', 'Watch rival.example/prices for me, label it Rival prices.');
    assert.equal(added.ok, true, added.message);
    sent.length = 0;
    assert.match((await runner({})('competitor_check', 'Check my competitors now.')).message, /no changes since the last check/);
    page = '<p>Drain cleaning $79, this week only</p>';
    mailUp = false;
    const down = await runner({})('competitor_check', 'Check my competitors now.');
    assert.match(down.message, /Checked 1 competitor page: 1 changed\. The email did not reach you for Rival prices \(https:\/\/rival\.example\/prices\); it will show as changed again on the next check\./);
    mailUp = true;
    const again = await runner({})('competitor_check', 'Check my competitors now.');
    assert.match(again.message, /1 changed\. I emailed you the change\./);
    assert.equal(sent.filter(message => /^Competitor page changed: Rival prices/.test(message.subject)).length, OWNER_ADDRESSES.length, 'one notice per owner address, sent once');
    assert.match((await runner({})('competitor_check', 'Check my competitors now.')).message, /no changes since the last check/);
  } finally { await pg.close(); }
});
