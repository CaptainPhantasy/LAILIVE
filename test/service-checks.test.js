import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createServiceChecks } from '../lib/service-checks.js';
import { createMonitor } from '../lib/monitoring.js';

const configured = {
  RESEND_API_KEY: 're_test', RESEND_FROM: 'Darla at Legacy AI <darla@legacyai.space>',
  SIGNALWIRE_SPACE_HOST: 'legacyai.signalwire.com', SIGNALWIRE_PROJECT_ID: 'project', SIGNALWIRE_API_TOKEN: 'token',
  HOSTINGER_MAIL_API_TOKEN: 'mail-token', OWNER_INTAKE_MAILBOX_ID: 'darla@legacyai.space',
};
const healthy = async url => {
  if (url.startsWith('https://api.resend.com/domains')) return Response.json({ data: [{ name: 'legacyai.space', status: 'verified' }] });
  if (url.includes('/api/relay/rest/phone_numbers')) return Response.json({ data: [{ number: '+18124123454', call_handler: 'relay_script' }] });
  if (url.startsWith('https://api.mail.hostinger.com/api/v1/mailboxes/darla%40legacyai.space/folders/INBOX/messages?')) return Response.json([]);
  return new Response('ok');
};
const noWait = async () => {};
const byTarget = (checks, word) => checks.find(check => check.target.includes(word));

test('healthy services pass and nothing is skipped when every credential is present', async () => {
  const run = createServiceChecks({ env: configured, fetcher: healthy, credits: async () => ({ balance: '42.10' }), wait: noWait });
  const checks = await run();
  assert.equal(checks.length, 4);
  assert.ok(checks.every(check => check.ok && !check.skipped), JSON.stringify(checks));
  assert.match(byTarget(checks, 'AI').detail, /\$42\.10 left/);
});

test('each failure says what a client would notice', async () => {
  const broken = async url => {
    if (url.startsWith('https://api.resend.com/domains')) return Response.json({ data: [{ name: 'legacyai.space', status: 'failed' }] });
    if (url.includes('/api/relay/rest/phone_numbers')) return Response.json({ data: [{ number: '+18124123454', call_handler: null }] });
    return new Response('down', { status: 503 });
  };
  const checks = await createServiceChecks({ env: configured, fetcher: broken, credits: async () => ({ balance: '1.25' }), wait: noWait })();
  assert.ok(checks.every(check => !check.ok));
  assert.match(byTarget(checks, 'Email').detail, /may be refused/);
  assert.match(byTarget(checks, 'Phone').detail, /go unanswered/);
  assert.match(byTarget(checks, 'AI').detail, /Only \$1\.25/);
  assert.match(byTarget(checks, 'intake').detail, /503/);
});

test('a domain verified for sending but not for receiving does not raise an alert', async () => {
  const records = status => [
    { record: 'SPF', type: 'MX', status }, { record: 'SPF', type: 'TXT', status },
    { record: 'DKIM', type: 'TXT', status }, { record: 'Receiving', type: 'MX', status: 'pending' },
  ];
  const fetcherFor = status => async url => {
    if (url === 'https://api.resend.com/domains/dom-1') return Response.json({ id: 'dom-1', status: 'partially_verified', records: records(status) });
    if (url.startsWith('https://api.resend.com/domains')) return Response.json({ data: [{ id: 'dom-1', name: 'legacyai.space', status: 'partially_verified' }] });
    if (url.includes('/api/relay/rest/phone_numbers')) return Response.json({ data: [{ number: '+18124123454', call_handler: 'relay_script' }] });
    return Response.json({ data: [] });
  };
  const sending = await createServiceChecks({ env: configured, fetcher: fetcherFor('verified'), credits: async () => ({ balance: '42.10' }), wait: noWait })();
  assert.equal(byTarget(sending, 'Email').ok, true);
  assert.match(byTarget(sending, 'Email').detail, /verified for sending/);
  const pending = await createServiceChecks({ env: configured, fetcher: fetcherFor('pending'), credits: async () => ({ balance: '42.10' }), wait: noWait })();
  assert.equal(byTarget(pending, 'Email').ok, false);
  assert.match(byTarget(pending, 'Email').detail, /partially_verified, so mail from it may be refused/);
});

test('a single blip is retried once and does not raise an alert', async () => {
  let mailCalls = 0;
  const flaky = async url => {
    if (url.startsWith('https://api.mail.hostinger.com')) return ++mailCalls === 1 ? new Response('busy', { status: 503 }) : Response.json({});
    return healthy(url);
  };
  const checks = await createServiceChecks({ env: configured, fetcher: flaky, credits: async () => ({ balance: '20' }), wait: noWait })();
  assert.equal(byTarget(checks, 'intake').ok, true);
  assert.equal(mailCalls, 2);
});

test('missing credentials or keys without read access are skipped, never reported as outages', async () => {
  const none = await createServiceChecks({ env: {}, fetcher: healthy, wait: noWait })();
  assert.ok(none.every(check => check.skipped && check.ok));
  const forbidden = async () => new Response('no', { status: 401 });
  const limited = await createServiceChecks({ env: { RESEND_API_KEY: 're_send_only', SIGNALWIRE_SPACE_HOST: 'h', SIGNALWIRE_PROJECT_ID: 'p', SIGNALWIRE_API_TOKEN: 't', HOSTINGER_MAIL_API_TOKEN: 'm', OWNER_INTAKE_MAILBOX_ID: 'box' }, fetcher: forbidden, wait: noWait })();
  assert.equal(byTarget(limited, 'Email').skipped, true);
  assert.equal(byTarget(limited, 'Phone').skipped, true);
  assert.equal(byTarget(limited, 'intake').skipped, true);
});

test('the monitor records a failing service, alerts the owner once, and the hourly run skips the export', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const env = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', MONITOR_SITE: 'https://legacyai.space', FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' };
  const services = async () => [{ kind: 'service', target: 'Phone line +18124123454 (SignalWire)', ok: false, detail: '+18124123454 has no call handler, so calls go unanswered.' }, { kind: 'service', target: 'AI credits', ok: true, skipped: true, detail: 'skipped' }];
  const monitor = createMonitor({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env, fetcher: async () => new Response('ok'), tlsDays: async () => 60, services });
  try {
    const first = await monitor.daily({ full: false });
    assert.equal(first.backup, undefined);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_monitor_checks WHERE kind='service'")).rows[0].n, 1);
    assert.ok(sent.length >= 1);
    assert.match(sent[0].body, /Service: Phone line/);
    assert.match(sent[0].body, /calls go unanswered/);
    const before = sent.length;
    await monitor.daily({ full: false });
    assert.equal(sent.length, before, 'an open incident is not emailed again every hour');
    assert.equal((await pg.query("SELECT to_regclass('legacy_backups') IS NULL OR (SELECT count(*) FROM legacy_backups) = 0 AS none")).rows[0].none, true);
  } finally { await pg.close(); }
});
