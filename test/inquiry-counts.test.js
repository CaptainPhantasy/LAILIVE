import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createStore } from '../lib/concierge/store.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { ensureQuoteInquiryRecord } from '../lib/document-records.js';
import { createAssistantStore } from '../lib/assistant.js';
import { readPlatformHealth } from '../lib/platform-health.js';
import { createValueReport } from '../lib/value-report.js';

// Found by dogfooding on 2026-12-03. Saving a quote keeps a contact-and-inquiry
// record for the customer (follow-ups hang off it). Those records were then listed
// under "Inquiries to review", in the digest as "New inquiries from the site", in the
// console's 30-day line and in the monthly report: three visitors had written in and
// the owner was told five. Only an inquiry a person submitted is counted as one.
test('a quote the owner writes is not counted or listed as an inquiry from a visitor', async t => {
  const client = new PGlite();
  t.after(() => client.close());
  for (const file of ['0000_legacy_crm.sql', '0001_visitor_contacts.sql']) await client.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const db = drizzle(client);
  const store = createStore(db);
  const submitted = await store.saveInquiry(inquiryInput.parse({ name: 'Marian Okafor', email: 'marian@example.test', company: 'Okafor Family Dental', message: 'We miss calls at the front desk every lunch hour.', serviceIds: [catalog.services[0].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false } }), randomUUID());
  // The owner then writes two quotes: one for that same person, one for someone new.
  await ensureQuoteInquiryRecord(db, { sourceId: randomUUID(), email: 'marian@example.test', name: 'Marian Okafor', message: 'After-hours answering. Darla answers every call.' });
  const quoted = await ensureQuoteInquiryRecord(db, { sourceId: randomUUID(), email: 'curtis@example.test', name: 'Curtis Hale', message: 'Quote and invoice drafting.' });
  assert.equal((await client.query('SELECT count(*)::int AS n FROM legacy_inquiries')).rows[0].n, 3, 'all three records are kept');

  const listed = await store.listInquiries(30);
  assert.deepEqual(listed.map(row => row.id), [submitted.id], 'the workspace lists the one a visitor submitted');
  assert.equal((await store.getInsights(30)).inquiries, 1);
  assert.equal((await createAssistantStore(db).inquiriesSince(new Date(Date.now() - 3600000))).length, 1, 'the digest reports one new inquiry');
  assert.equal((await readPlatformHealth(db)).activity30d.inquiries, 1, 'the console counts one');
  // The monthly report counts last month, so move every record there.
  await client.exec(`UPDATE legacy_inquiries SET created_at = date_trunc('month', now()) - interval '10 days'`);
  const report = await createValueReport({ getDb: () => db, mail: async () => true, env: { TENANT_SLUG: 'legacy-ai' } }).build();
  assert.equal(report.metrics.inquiries, 1, 'and so does the monthly report');

  // The quote's own record is still there for follow-ups to attach to.
  assert.ok(await store.getInquiry(quoted.inquiryId));
});
