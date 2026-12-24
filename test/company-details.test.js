import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createCompanyDetailsHandler } from '../lib/company-details.js';
import { loadCompanyRecord } from '../lib/company-record.js';
import { checkDetails, fieldForIssue, tabOfField, visitWords } from '../src/company/model.js';

const url = 'https://hilltop.example.com/api/company/details';
const details = (over = {}) => ({
  company: { name: 'Hilltop Plumbing', domain: 'hilltop.example.com', logoUrl: '', brandColor: '#112233', timezone: 'America/Chicago' },
  owner: { signInEmail: 'rosa@example.com', notificationEmails: ['office@example.com'], mobile: '+18125550144' },
  receptionist: { name: 'June', enabled: true, greeting: 'Hilltop Plumbing, this is June.', hours: '' }, ...over,
});
function setup(slug = 'hilltop') {
  const pg = new PGlite(), db = drizzle(pg), env = { TENANT_SLUG: slug };
  const as = subject => createCompanyDetailsHandler({ getDb: () => db, env, requireOwner: async () => { if (!subject) throw Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 }); return { subject }; } });
  const read = async (who = 'owner') => (await as(who)(new Request(url))).json();
  const save = async (body, who = 'owner') => { const response = await as(who)(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })); return { status: response.status, ...(await response.json()) }; };
  return { pg, db, env, as, read, save };
}

test('a new company starts empty, saves, and its receptionist and notices use what was saved', async () => {
  const t = setup();
  const first = await t.read();
  assert.equal(first.saved, false); assert.equal(first.version, '');
  assert.deepEqual([first.details.company.name, first.details.owner.signInEmail, first.details.owner.mobile], ['', '', ''], 'nothing borrowed from another company');
  const saved = await t.save({ details: details(), version: '' });
  assert.equal(saved.status, 200); assert.equal(saved.saved, true);
  const record = await loadCompanyRecord({ getDb: () => t.db, env: t.env });
  assert.deepEqual([record.source, record.company.name, record.owner.notificationEmails, record.receptionist.greeting], ['record', 'Hilltop Plumbing', ['office@example.com'], 'Hilltop Plumbing, this is June.']);
  await t.pg.close();
});

test('a save changes the company, contacts and receptionist and leaves the rest of the record alone', async () => {
  const t = setup();
  await t.pg.exec(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text NOT NULL DEFAULT 'ready', updated_at timestamptz NOT NULL DEFAULT now(), platform jsonb)`);
  await t.pg.query('INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ($1,$2,$3,$4)', ['hilltop', '{"kept":1}', 'ready', JSON.stringify({ slug: 'hilltop', status: 'ready', ...details(), services: { enabled: ['receptionist'] }, plan: { mode: 'per_service', perServiceCents: 9900 } })]);
  const { version } = await t.read();
  const saved = await t.save({ version, details: details({ receptionist: { name: 'June', enabled: false, greeting: '', hours: 'Monday to Friday, 8am to 5pm' } }) }, 'administrator');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.changes[0], { at: saved.changes[0].at, by: 'administrator', fields: ['receptionist on or off', 'greeting', 'working hours'] });
  const row = (await t.pg.query('SELECT * FROM legacy_tenants')).rows[0];
  assert.deepEqual([row.config, row.status, row.platform.services, row.platform.plan], [{ kept: 1 }, 'ready', { enabled: ['receptionist'] }, { mode: 'per_service', perServiceCents: 9900 }]);
  await t.pg.close();
});

test('an edit made elsewhere in the meantime is not written over', async () => {
  const t = setup();
  const { version } = await t.save({ details: details(), version: '' });
  assert.equal((await t.save({ version, details: details({ company: { ...details().company, name: 'Hilltop One' } }) })).status, 200);
  assert.equal((await t.save({ version, details: details({ company: { ...details().company, name: 'Hilltop Two' } }) })).status, 409);
  assert.equal((await t.save({ version: '', details: details() })).status, 409);
  assert.equal((await t.read()).details.company.name, 'Hilltop One');
  await t.pg.close();
});

test('signed out sees nothing; a bad field is named; extra parts are refused', async () => {
  const t = setup();
  assert.equal((await t.as('')(new Request(url))).status, 401);
  const bad = await t.save({ version: '', details: details({ owner: { signInEmail: 'nope', notificationEmails: [], mobile: '' } }) });
  assert.equal(bad.status, 400); assert.deepEqual(bad.issues.map(issue => fieldForIssue(issue.path)), ['owner-email']);
  assert.equal((await t.save({ version: '', details: { ...details(), plan: { perServiceCents: 0 } } })).status, 400);
  assert.equal((await t.read()).saved, false);
  await t.pg.close();
});

test('the page checks fields in plain words before sending, and says how a visit ended', () => {
  assert.deepEqual(checkDetails(details()), {});
  const errors = checkDetails(details({ company: { name: 'H', domain: 'https://x.example', logoUrl: 'http://x', brandColor: 'green', timezone: '' }, owner: { signInEmail: '', notificationEmails: ['a@b.co', 'oops'], mobile: '' }, receptionist: { name: '', enabled: true, greeting: '', hours: '' } }), { mobileOk: false });
  assert.deepEqual(Object.keys(errors).sort(), ['brand-color', 'company-name', 'domain', 'logo', 'notifications', 'owner-email', 'owner-mobile', 'receptionist-name']);
  assert.match(errors.notifications, /^oops is not/);
  assert.equal(tabOfField('receptionist-name'), 'receptionist'); assert.equal(tabOfField('logo'), 'company');
  const say = value => `at ${value}`;
  assert.deepEqual(visitWords({ state: 'ended', enteredAt: '2026-12-24T17:00:00Z', endedAt: '2026-12-24T17:12:10Z', endedBy: 'administrator' }, say), { when: 'at 2026-12-24T17:00:00Z', length: '12 minutes', end: 'The administrator left' });
  assert.equal(visitWords({ state: 'not used', askedAt: 'x' }, say).length, 'Asked for, never opened');
});
