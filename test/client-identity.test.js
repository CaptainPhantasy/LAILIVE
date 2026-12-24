import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createQuotePhotoHandler } from '../lib/quote-photo.js';
import { createReviewResponder, createReviewResponseHandler } from '../lib/review-responses.js';
import { loadCompanyRecord, ownerFacts, ownerRecipients, trustedCompanyName, OwnerRecordUnreadable } from '../lib/company-record.js';
import { signOwnerToken } from '../lib/owner-documents-core.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';

// Stage 2 review: a client deployment speaks and signs as its own business
// and never borrows Legacy AI's inboxes, phone or name.
const base = { RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_PUBLIC_ORIGIN: 'https://fixture.example', QUOTE_SECRET: 'quote-secret', REVIEW_SECRET: 'review-secret' };
const client = { ...base, TENANT_SLUG: 'fixture-plumbing' };
const record = { company: { name: 'Fixture Plumbing', domain: 'fixture.example', brandColor: '#123456' }, owner: { signInEmail: 'owner@fixture.example', notificationEmails: ['owner@fixture.example'], mobile: '+18125550100' } };
async function provision(pg, slug = 'fixture-plumbing') {
  await pg.query('CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text, updated_at timestamptz DEFAULT now(), platform jsonb)');
  await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ($1,'{}'::jsonb,'ready',$2::jsonb)`, [slug, JSON.stringify(record)]);
}

test('a client with no record, or an unreadable one, gets no Legacy AI recipients', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const missing = await loadCompanyRecord({ getDb: () => db, env: client });
    assert.equal(missing.source, 'missing');
    assert.deepEqual(ownerFacts(missing), { addresses: [], mobile: '', signInEmail: '', verified: true });
    assert.equal(trustedCompanyName(missing), '');
    assert.deepEqual(await ownerRecipients({ getDb: () => db, env: client })(), []);
    const broken = { execute: async () => { throw new Error('connection reset'); } };
    const unreadable = await loadCompanyRecord({ getDb: () => broken, env: client });
    // An unreadable record is marked as main marks it, so the checks that hold work for it hold this too.
    assert.equal(unreadable.source, 'unverified');
    assert.deepEqual(ownerFacts(unreadable).addresses, []);
    await assert.rejects(ownerRecipients({ getDb: () => broken, env: client })(), OwnerRecordUnreadable);
    // Legacy AI's own deployment keeps its built-in facts either way.
    assert.deepEqual(ownerFacts(await loadCompanyRecord({ getDb: () => broken, env: base })).addresses, [...OWNER_ADDRESSES]);
    assert.equal(trustedCompanyName(await loadCompanyRecord({ getDb: () => db, env: base })), 'Legacy AI');
  } finally { await pg.close(); }
});

test('a client\'s review reply is signed as the client, never as Douglas or Legacy AI', async () => {
  let seen;
  const draft = createReviewResponder({ env: { AI_GATEWAY_API_KEY: 'test' }, gateway: model => model, generate: async input => { seen = input.instructions; return { text: 'Thanks.' }; } });
  await draft({ reviewer: 'Pat', rating: 5, review: 'Great work.', company: 'Fixture Plumbing', signature: 'Fixture Plumbing' });
  assert.match(seen, /Sign it "Fixture Plumbing"\./);
  assert.doesNotMatch(seen, /Douglas|Legacy AI/);
  await draft({ reviewer: 'Pat', rating: 5, review: 'Great work.', company: 'the business', signature: '' });
  assert.match(seen, /Do not add a signature or a name\./);
  await draft({ reviewer: 'Pat', rating: 5, review: 'Great work.' });
  assert.match(seen, /Sign it "Douglas, Legacy AI"\./);

  const pg = new PGlite(); const db = drizzle(pg); const asked = [];
  try {
    await provision(pg);
    const handler = createReviewResponseHandler({ getDb: () => db, mail: async () => true, env: client, generateResponse: async input => { asked.push(input); return 'Thank you, Pat.\n\nFixture Plumbing'; } });
    const response = await handler(new Request('https://fixture.example/api/frontdesk/review-response', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'review-secret' }, body: JSON.stringify({ reviewer: 'Pat', rating: 5, review: 'Great work.' }) }));
    assert.equal(response.status, 200);
    assert.equal(asked[0].company, 'Fixture Plumbing');
    assert.equal(asked[0].signature, 'Fixture Plumbing');
  } finally { await pg.close(); }
});

test('a client\'s customer quote names and signs the same business', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const tokenFor = id => signOwnerToken({ id, scope: 'quote-photo', exp: Date.now() + 86400000 }, client.RECEPTIONIST_SESSION_SECRET);
  const form = (id, fields) => new Request(`https://fixture.example/api/frontdesk/quote-photo?token=${encodeURIComponent(tokenFor(id))}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokenFor(id), ...fields }) });
  try {
    await provision(pg);
    const handler = createQuotePhotoHandler({ getDb: () => db, mail: async message => { sent.push(message); return true; }, env: client, describe: async () => { throw new Error('off'); } });
    const created = await (await handler(new Request('https://fixture.example/api/frontdesk/quote-photo', { method: 'POST', headers: { 'content-type': 'application/json', 'x-frontdesk-secret': 'quote-secret' }, body: JSON.stringify({ mime: 'image/png', data: Buffer.alloc(200, 7).toString('base64'), filename: 'sink.png' }) }))).json();
    await handler(form(created.id, { action: 'save', quote: 'Replace the trap and dry the shelf.', price: '300.00' }));
    assert.equal((await handler(form(created.id, { action: 'send', customer_email: 'customer@example.com' }))).status, 200);
    const customer = sent.find(message => message.to === 'customer@example.com');
    assert.match(customer.subject, /^Quote Q-001 from Fixture Plumbing: /);
    assert.match(customer.body, /\n\nFixture Plumbing$/);
    assert.doesNotMatch(customer.body, /Legacy AI/);
    assert.ok(sent.every(message => !OWNER_ADDRESSES.includes(message.to)));
  } finally { await pg.close(); }
});
