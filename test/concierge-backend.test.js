import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createStore } from '../lib/concierge/store.js';
import { createHandlers } from '../lib/concierge/handlers.js';
import { createInquiryNotice } from '../lib/inquiry-notice.js';
import { catalog, consent, inquiryInput } from '../lib/concierge/contracts.js';
import { directIdentifiers, groundedIdentifiers, noticeVersion } from '../lib/concierge/identifiers.js';

// Only ephemeral SQL fixtures are used. No database URL, model provider, or runtime customer records are touched.
const migrations = await Promise.all(['0000_legacy_crm.sql', '0001_visitor_contacts.sql'].map(file => readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8')));

async function database(t) {
  const client = new PGlite();
  t.after(() => client.close());
  for (const migration of migrations) await client.exec(migration);
  const store = createStore(drizzle(client));
  // What the table holds, read straight from it: the website itself never lists its contacts.
  const listContacts = async () => (await client.query('SELECT visitor_id, identifiers, ip_addresses, signals FROM legacy_visitor_contacts ORDER BY last_seen DESC')).rows.map(row => ({ visitorId: row.visitor_id, identifiers: row.identifiers, ipAddresses: row.ip_addresses, signals: row.signals }));
  const contactEvidence = async id => (await client.query('SELECT * FROM legacy_contact_evidence WHERE visitor_id=$1', [id])).rows;
  return { client, store, listContacts, contactEvidence };
}
function inquiry(overrides = {}) {
  return inquiryInput.parse({ name: 'Test contact', email: 'inquiry@example.test', company: 'Test workshop', message: 'Please discuss organizing our customer records.', serviceIds: [catalog.services[0].id, catalog.services[53].id], approval: { confirmed: true, consentVersion: consent.version, marketingOptIn: false }, ...overrides });
}
function request(path, { method = 'GET', body, headers = {} } = {}) {
  return new Request(`https://legacyai.space${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}
const noGeneration = new Proxy({}, { get: (_, operation) => () => assert.fail(`Unexpected generation call: ${String(operation)}`) });

test('inquiry SQL transaction records separate permission choices and replays once without duplicating rows', async t => {
  const { client, store } = await database(t), input = inquiry(), key = randomUUID();
  const saved = await store.saveInquiry(input, key);
  assert.equal(saved.status, 'received');
  assert.equal(saved.replayed, false);
  assert.equal(saved.message, input.message);
  assert.deepEqual(new Set(saved.serviceIds), new Set(input.serviceIds));
  const repeated = await store.saveInquiry(inquiry(), key);
  assert.equal(repeated.id, saved.id);
  assert.equal(repeated.replayed, true);
  await assert.rejects(store.saveInquiry(inquiry({ message: 'A different request using the same key.' }), key), error => error.status === 409);
  const counts = (await client.query(`SELECT (SELECT count(*)::int FROM legacy_contacts) AS contacts, (SELECT count(*)::int FROM legacy_inquiries) AS inquiries, (SELECT count(*)::int FROM legacy_submission_receipts) AS receipts, (SELECT count(*)::int FROM legacy_inquiry_interests) AS interests, (SELECT count(*)::int FROM legacy_consent_events) AS events`)).rows[0];
  assert.deepEqual(counts, { contacts: 1, inquiries: 1, receipts: 1, interests: 2, events: 2 });
  const events = (await client.query('SELECT purpose, channel, choice, notice_version, notice_text, action FROM legacy_consent_events ORDER BY purpose')).rows;
  assert.deepEqual(events, [
    { purpose: 'inquiry-reply', channel: 'email', choice: 'granted', notice_version: consent.version, notice_text: consent.inquiryText, action: 'visitor-confirmed-inquiry-submit' },
    { purpose: 'marketing', channel: 'email', choice: 'declined', notice_version: consent.version, notice_text: consent.marketingText, action: 'visitor-confirmed-inquiry-submit' }
  ]);
});

test('a receptionist inquiry records the notice the caller actually approved', async t => {
  const { client, store } = await database(t), key = randomUUID();
  const notice = 'I agree that Precision Sewer Inspection may save the details and service interests in this inquiry and email me about this inquiry.';
  await store.saveInquiry(inquiry(), key, { replyNoticeText: notice });
  const event = (await client.query("SELECT notice_text FROM legacy_consent_events WHERE purpose='inquiry-reply'")).rows[0];
  assert.equal(event.notice_text, notice);
});

test('SQL failure rolls back the receipt, contact and inquiry together, allowing a corrected retry', async t => {
  const { client, store } = await database(t), key = randomUUID(), input = inquiry();
  // This deliberately violates the actual interests table primary key after the
  // receipt/contact/inquiry inserts, exercising a real transaction rollback.
  await assert.rejects(store.saveInquiry({ ...input, serviceIds: [input.serviceIds[0], input.serviceIds[0]] }, key));
  for (const table of ['legacy_submission_receipts', 'legacy_contacts', 'legacy_inquiries', 'legacy_inquiry_interests', 'legacy_consent_events']) {
    assert.equal((await client.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0, table);
  }
  const saved = await store.saveInquiry(input, key);
  assert.equal(saved.replayed, false);
  assert.equal((await store.getInquiry(saved.id)).email, input.email);
});

test('inquiry handler rejects absent approval or an old notice before touching the store', async () => {
  let accesses = 0;
  const handlers = createHandlers({ getStore() { accesses++; assert.fail('Unapproved input reached storage'); }, generation: noGeneration });
  for (const approval of [undefined, { confirmed: false, consentVersion: consent.version, marketingOptIn: false }, { confirmed: true, consentVersion: 'outdated-notice', marketingOptIn: true }]) {
    const response = await handlers.inquiries(request('/api/inquiries', { method: 'POST', headers: { 'idempotency-key': randomUUID() }, body: { ...inquiry(), approval } }));
    assert.equal(response.status, 400);
  }
  assert.equal(accesses, 0);
});

test('draft identifiers enrich one visitor while equal names and IP addresses never merge visitors or grant consent', async t => {
  const { client, store, listContacts, contactEvidence } = await database(t);
  const handlers = createHandlers({ getStore: () => store, generation: noGeneration });
  const firstId = randomUUID(), secondId = randomUUID();
  const base = { visitorId: firstId, page: '/intake/', fieldName: 'cg-name', value: 'Test Person', noticeVersion, signals: { collection: 'notice-shown', inquiryReply: false, marketing: false } };
  for (const body of [base, { ...base, fieldName: 'cg-email', value: 'person@example.test' }, { ...base, visitorId: secondId }]) {
    const response = await handlers.visitor(request('/api/visitor', { method: 'POST', headers: { 'x-forwarded-for': '192.0.2.25' }, body }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { saved: true });
  }
  const contacts = await listContacts();
  assert.equal(contacts.length, 2);
  assert.deepEqual(contacts.find(c => c.visitorId === firstId).identifiers, [{ kind: 'name', value: 'Test Person' }, { kind: 'email', value: 'person@example.test' }]);
  assert.deepEqual(contacts.find(c => c.visitorId === secondId).identifiers, [{ kind: 'name', value: 'Test Person' }]);
  for (const contact of contacts) {
    assert.deepEqual(contact.ipAddresses, ['192.0.2.25']);
    assert.deepEqual(contact.signals, base.signals);
  }
  const evidence = await contactEvidence(firstId);
  assert.equal(evidence.length, 2);
  assert.ok(evidence.every(e => e.notice_version === noticeVersion && e.signals.marketing === false));
  assert.equal((await client.query('SELECT count(*)::int AS count FROM legacy_consent_events')).rows[0].count, 0);
  assert.equal((await client.query('SELECT count(*)::int AS count FROM legacy_inquiries')).rows[0].count, 0);
});

test('empty or nonidentifying draft text does not create a contact, and invented identifiers are discarded', async t => {
  const { client, store } = await database(t);
  const handlers = createHandlers({ getStore: () => store, generation: noGeneration });
  const base = { visitorId: randomUUID(), page: '/intake/', fieldName: 'unrecognized-field', value: 'A quiet afternoon', noticeVersion, signals: { collection: 'notice-shown', inquiryReply: false, marketing: false } };
  assert.deepEqual(directIdentifiers(base), []);
  assert.deepEqual(groundedIdentifiers([{ kind: 'name', value: 'Invented Person' }, { kind: 'unknown', value: 'quiet afternoon' }], base.value), []);
  const unknown = await handlers.visitor(request('/api/visitor', { method: 'POST', body: base }));
  assert.equal(unknown.status, 202);
  assert.equal((await unknown.json()).saved, false);
  const empty = await handlers.visitor(request('/api/visitor', { method: 'POST', body: { ...base, value: ' ' } }));
  assert.equal(empty.status, 400);
  for (const table of ['legacy_visitor_contacts', 'legacy_contact_evidence', 'legacy_consent_events']) {
    assert.equal((await client.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0, table);
  }
});

test('free text uses self-attribution extraction, retains all grounded self-details, and excludes third parties', async t => {
  const { store, listContacts } = await database(t);
  const cases = [
    { text: 'My competitor uses rival@example.test. I am Alex Smith at Oak Street Plumbing.', identifiers: [{kind:'name',value:'Alex Smith'},{kind:'company',value:'Oak Street Plumbing'}] },
    { text: 'My name is Alex Smith, my company is Oak Street Plumbing, and my email is alex@example.test.', identifiers: [{kind:'name',value:'Alex Smith'},{kind:'company',value:'Oak Street Plumbing'},{kind:'email',value:'alex@example.test'}] },
    { text: 'My competitor uses rival@example.test.', identifiers: [] }
  ];
  let extractionCalls=0;
  const generation={identify:async text=>{extractionCalls++;const item=cases.find(item=>item.text===text);assert.ok(item);return [...item.identifiers,{kind:'name',value:'Invented Person'}];}};
  const handlers=createHandlers({getStore:()=>store,generation});
  for(const item of cases){
    assert.deepEqual(directIdentifiers({fieldName:'cg-question',value:item.text}),[]);
    const visitorId=randomUUID();
    const response=await handlers.visitor(request('/api/visitor',{method:'POST',body:{visitorId,page:'/intake/',fieldName:'cg-question',value:item.text,noticeVersion,signals:{collection:'notice-shown',inquiryReply:false,marketing:false}}}));
    assert.equal(response.status,item.identifiers.length?200:202);
    const saved=(await listContacts()).find(contact=>contact.visitorId===visitorId);
    assert.deepEqual(saved?.identifiers||[],item.identifiers);
  }
  assert.equal(extractionCalls,cases.length);
});


test('the owner is told once about each new inquiry, after it is kept, and a failed note never loses it', async t => {
  const { client, store } = await database(t), told = [];
  const handlers = createHandlers({ getStore: () => store, generation: noGeneration, tellOwner: async saved => { told.push((await store.getInquiry(saved.id)).email); } });
  const key = randomUUID(), send = headers => handlers.inquiries(request('/api/inquiries', { method: 'POST', headers: { 'idempotency-key': key, ...headers }, body: inquiry() }));
  assert.equal((await send()).status, 201);
  assert.equal((await send()).status, 200, 'the same inquiry sent twice is one inquiry');
  assert.deepEqual(told, ['inquiry@example.test']);
  const mails = [], env = { SITE_NOTICE_EMAILS: 'owner@example.test' }, logs = [];
  const saved = await store.getInquiry((await client.query('SELECT id FROM legacy_inquiries')).rows[0].id);
  assert.equal(await createInquiryNotice({ env, mail: async message => { mails.push(message); return true; } })(saved), true);
  assert.equal(mails[0].to, 'owner@example.test');
  assert.equal(mails[0].subject, 'Website inquiry: Test contact');
  assert.match(mails[0].body, /Please discuss organizing our customer records\./);
  assert.match(mails[0].body, /Reply to them at inquiry@example\.test\./);
  assert.equal(await createInquiryNotice({ env, mail: async () => { throw new Error('down'); }, log: entry => logs.push(entry) })(saved), false);
  assert.equal(logs[0].event, 'inquiry_notice_failed');
  assert.doesNotMatch(JSON.stringify(logs), /example\.test|Test contact/, 'the log names no customer');
});
