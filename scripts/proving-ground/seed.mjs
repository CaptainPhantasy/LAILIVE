// Labelled test data for the proving ground. Wherever the application has a real
// route for creating a record, the seed calls that route (public form, front desk
// action, owner form, platform console) so the data is shaped by the same code a
// person would exercise. A few rows that only time can produce (an invoice that is
// already late, a review request approved last week, last month's calls) are aged
// with SQL afterwards and say so.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const TEST = '(test)';
const CUSTOMERS = [
  { name: `Marian Okafor ${TEST}`, email: 'marian.okafor@example.test', company: `Okafor Family Dental ${TEST}`, phone: '+18125550111', address: '412 Walnut St, Bloomington, IN 47401' },
  { name: `Curtis Hale ${TEST}`, email: 'curtis.hale@example.test', company: `Hale & Sons Roofing ${TEST}`, phone: '+18125550112', address: '77 Quarry Rd, Bedford, IN 47421' },
  { name: `Priya Raman ${TEST}`, email: 'priya.raman@example.test', company: '', phone: '+18125550113', address: '1908 E 3rd St, Bloomington, IN 47401' },
];
export const OWNER_TEST_EMAIL = 'douglas.test@example.test';

export async function seedTestData({ dispatch, withSecret, pglite, log = console.log, password }) {
  const report = { ok: [], failed: [] };
  const step = async (name, work) => { try { const value = await work(); report.ok.push(name); return value; } catch (error) { report.failed.push(`${name}: ${error?.message || error}`); log(`[seed] ${name} failed: ${error?.message || error}`); return null; } };
  const call = async (method, target, { headers = {}, json, form, expect = [200, 201, 303] } = {}) => {
    const body = json !== undefined ? JSON.stringify(json) : form !== undefined ? new URLSearchParams(form).toString() : undefined;
    const response = await dispatch({ method, target, headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : form !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers }, body });
    if (!response) throw new Error(`no route for ${target}`);
    if (!expect.includes(response.status)) { const text = await response.text(); throw new Error(`${method} ${target.split('?')[0]} answered ${response.status}: ${(text.match(/class="(?:error|notice|message)[^"]*"[^>]*>([^<]+)/)?.[1] || text.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).slice(0, 300)}`); }
    return response;
  };
  const frontdesk = (target, json) => call('POST', target, { headers: withSecret('frontdesk'), json });

  // The test owner signs in through the real sign-in route; the session cookie it
  // returns is what every owner and console call below carries.
  const login = await call('POST', '/api/owner/login', { json: { password } });
  const cookie = (login.headers.getSetCookie?.()[0] || '').split(';')[0];
  const owner = { cookie };

  await step('companies in the platform console', async () => {
    const base = { owner: { notificationEmails: [], mobile: '' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: '' }, readiness: { record: false, database: false, deployment: false, domain: false, phone: false, calendar: false, notes: '' }, plan: { mode: 'per_service', perServiceCents: 10000, bundleCents: 49999 } };
    const companies = [
      { slug: 'legacy-ai', status: 'ready', company: { name: 'Legacy AI', domain: 'legacyai.space', logoUrl: '', brandColor: '#244337', timezone: 'America/Indianapolis' }, owner: { signInEmail: OWNER_TEST_EMAIL, notificationEmails: [OWNER_TEST_EMAIL], mobile: '+18125550100' }, receptionist: { name: 'Darla', enabled: true, greeting: '', hours: 'Monday to Friday, 8am to 5pm Indiana time' }, services: { enabled: ['receptionist', 'personal_assistant', 'calendar_booking', 'invoicing_assistant', 'media_content'] }, plan: { mode: 'bundle_six', perServiceCents: 10000, bundleCents: 49999 }, readiness: { ...base.readiness, record: true, notes: 'Douglas (test) owns this company. Test data for the proving ground.' } },
      { slug: 'precision-sewer', status: 'provisioning', company: { name: `Precision Sewer Inspection ${TEST}`, domain: '', logoUrl: '', brandColor: '#1f4e79', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'psi-owner@example.test', notificationEmails: [], mobile: '' }, services: { enabled: ['receptionist', 'invoicing_assistant'] }, readiness: { ...base.readiness, record: true, notes: 'Test data for the proving ground.' } },
      { slug: 'simple-man', status: 'ready', company: { name: `Simple Man Plumbing ${TEST}`, domain: 'simplemanplumbing.example.test', logoUrl: '', brandColor: '#b5651d', timezone: 'America/Indianapolis' }, owner: { signInEmail: 'dave@example.test', notificationEmails: ['dave@example.test'], mobile: '+18125550101' }, receptionist: { name: 'Darla', enabled: false, greeting: '', hours: '' }, services: { enabled: ['receptionist', 'calendar_booking', 'invoicing_assistant'] } },
      { slug: 'riverbend-heating', status: 'ready', company: { name: `Riverbend Heating ${TEST}`, domain: 'riverbend.example.test', logoUrl: '', brandColor: '#5a3e85', timezone: 'America/Chicago' }, owner: { signInEmail: 'riverbend@example.test', notificationEmails: [], mobile: '' }, services: { enabled: ['receptionist'] } },
    ];
    for (const company of companies) {
      const record = { ...base, ...company, owner: { ...base.owner, ...company.owner }, receptionist: { ...base.receptionist, ...company.receptionist }, readiness: { ...base.readiness, ...company.readiness }, plan: { ...base.plan, ...company.plan } };
      await call('POST', '/api/admin/tenants', { headers: owner, json: { action: 'create', record } });
    }
    await call('POST', '/api/admin/tenants', { headers: owner, json: { action: 'archive', slug: 'riverbend-heating' } });
  });

  const catalog = await step('service catalog', async () => (await call('GET', '/api/concierge/catalog')).json());
  const serviceIds = (catalog?.services || []).slice(0, 2).map(service => service.id);
  const inquiries = [];
  const messages = [
    'We miss calls at the front desk every lunch hour and lose new patients. Can Darla answer, book cleanings and text us the details? Looking to start in January.',
    'Storm season quotes pile up and I write them at midnight. I want quotes and invoices drafted from my voice notes, on my letterhead, and chased when they go unpaid.',
    'Do you set up online booking for a one-person bookkeeping practice? I only take calls Tuesday and Thursday afternoons.',
  ];
  for (const [index, customer] of CUSTOMERS.entries()) {
    const saved = await step(`inquiry from ${customer.name}`, async () => (await call('POST', '/api/inquiries', { headers: { 'idempotency-key': randomUUID(), 'x-forwarded-for': `198.51.100.${index + 10}` }, json: { name: customer.name, email: customer.email, company: customer.company, message: messages[index], serviceIds: index < 2 ? serviceIds : [], approval: { confirmed: true, consentVersion: catalog?.consent?.version, marketingOptIn: index === 0 } } })).json());
    if (saved) inquiries.push(saved);
  }

  await step('follow-up plan for the first inquiry', async () => {
    if (!inquiries[0]) throw new Error('no inquiry to follow up');
    await frontdesk('/api/frontdesk/followups', { action: 'schedule', inquiry_id: inquiries[0].id, steps: [
      { subject: 'Following up on your front desk question', body: 'Hello Marian, this is Douglas at Legacy AI. I wanted to follow up on the missed lunch-hour calls you described. I can show you how Darla would answer them in a fifteen minute call this week.', delay_days: 0 },
      { subject: 'A quick example for your practice', body: 'Hello Marian, I put together an example of the booking text your front desk would receive after each call. Reply here and I will send it over.', delay_days: 3 },
    ] });
    // Aged with SQL: the first step is approved and due, so the follow-up job has mail to send.
    await pglite.query(`UPDATE legacy_followup_steps SET status='approved', approved_at=now(), due_at=now() - interval '1 hour' WHERE inquiry_id=$1 AND step=1`, [inquiries[0].id]);
  });

  const jobs = [
    { job_id: 'JOB-TEST-1001', customer_name: CUSTOMERS[0].name, customer_phone: CUSTOMERS[0].phone, address: CUSTOMERS[0].address, service: 'Receptionist setup call', assigned_to: 'Douglas (test)', notes: 'Walk through the phone menu and after-hours rules.', source: 'Phone call', scheduled_at: new Date(Date.now() + 2 * 86400000).toISOString() },
    { job_id: 'JOB-TEST-1002', customer_name: CUSTOMERS[1].name, customer_phone: CUSTOMERS[1].phone, address: CUSTOMERS[1].address, service: 'Quote and invoice templates', assigned_to: '', notes: 'Bring three past quotes as examples.', source: 'Website inquiry', scheduled_at: new Date(Date.now() + 5 * 86400000).toISOString() },
    { job_id: 'JOB-TEST-1003', customer_name: CUSTOMERS[2].name, customer_phone: CUSTOMERS[2].phone, address: CUSTOMERS[2].address, service: 'Online booking setup', assigned_to: 'Douglas (test)', notes: '', source: 'Referral', scheduled_at: new Date(Date.now() - 6 * 86400000).toISOString() },
  ];
  for (const job of jobs) await step(`job ${job.job_id}`, () => frontdesk('/api/frontdesk/jobs', { action: 'create', ...job }));

  await step('review requests', async () => {
    await frontdesk('/api/frontdesk/review', { customer_name: CUSTOMERS[1].name, customer_email: CUSTOMERS[1].email, job_id: 'JOB-TEST-1002' });
    const old = await (await frontdesk('/api/frontdesk/review', { customer_name: CUSTOMERS[2].name, customer_email: CUSTOMERS[2].email, job_id: 'JOB-TEST-1003' })).json();
    // Aged with SQL: approved nine days ago and never answered, so the review ladder has someone to nudge.
    await pglite.query(`UPDATE legacy_review_requests SET status='approved', updated_at=now() - interval '9 days', created_at=now() - interval '10 days' WHERE id=$1`, [old.id]);
  });

  const documentIds = {};
  const newDocument = async (label, fields, approve) => {
    fields.set('form_key', randomUUID());
    const created = await call('POST', '/api/owner/new-document', { headers: owner, form: fields, expect: [303] });
    const review = new URL(created.headers.get('location'));
    const target = `${review.pathname}${review.search}`;
    documentIds[label] = { review: target };
    if (approve) await call('POST', target, { form: { action: 'approve', version: '1', title: fields.get('title'), content: fields.get('content') }, expect: [303] });
    return target;
  };
  const items = rows => Object.fromEntries(['item_description', 'item_detail', 'item_qty', 'item_unit', 'item_unit_price'].map((key, column) => [key, rows.map(row => row[column])]));
  const formWith = (fields, rows) => { const params = new URLSearchParams(fields); for (const [key, values] of Object.entries(items(rows))) for (const value of values) params.append(key, value); return params; };
  await step('quote waiting for review', () => newDocument('quoteDraft', formWith({ kind: 'quote', title: `Front desk receptionist for Okafor Family Dental ${TEST}`, recipient: CUSTOMERS[0].email, content: 'Darla answers every call during lunch and after hours, books cleanings on your calendar and texts the front desk a summary of each call.', f_client_name: CUSTOMERS[0].name, f_client_company: CUSTOMERS[0].company, f_subject: 'AI receptionist, setup and first month', f_next_step: 'Reply to approve and we will schedule your setup call.' }, [['Receptionist setup', 'Phone menu, hours and booking rules', '1', 'each', '450.00'], ['Monthly service', 'First month', '1', 'month', '199.00']]), false));
  await step('quote already sent', () => newDocument('quoteSent', formWith({ kind: 'quote', title: `Quote and invoice drafting for Hale & Sons Roofing ${TEST}`, recipient: CUSTOMERS[1].email, content: 'You speak the job; Darla drafts the quote on your letterhead for your approval, then turns the approved quote into an invoice and reminds the customer when it is late.', f_client_name: CUSTOMERS[1].name, f_client_company: CUSTOMERS[1].company, f_subject: 'Invoicing assistant', f_next_step: 'Reply to approve this quote.' }, [['Invoicing assistant setup', 'Templates from three past quotes', '1', 'each', '300.00'], ['Monthly service', '', '3', 'month', '100.00']]), true));
  await step('invoice already sent and late', async () => {
    await newDocument('invoiceLate', formWith({ kind: 'invoice', title: `Online booking setup for Priya Raman ${TEST}`, recipient: CUSTOMERS[2].email, content: 'Online booking page, Tuesday and Thursday afternoon availability, confirmation emails.', f_client_name: CUSTOMERS[2].name, f_subject: 'Online booking setup', f_payment: 'Pay by check or reply for a card link.' }, [['Online booking setup', 'Booking page and calendar rules', '1', 'each', '350.00']]), true);
    // Aged with SQL: issued sixteen days ago, due nine days ago, so the invoice chase has a late invoice.
    await pglite.query(`UPDATE legacy_invoices SET due_date=current_date - 9 WHERE status='open'`);
    await pglite.query(`UPDATE legacy_owner_documents SET created_at=now() - interval '16 days', delivered_at=now() - interval '16 days' WHERE kind='invoice'`);
  });

  await step('recent calls, messages and a booking', async () => {
    // The receptionist writes these rows during real calls and chats; none can be placed
    // here, so they are inserted directly into the tables the application created.
    // The application creates the events table on its first event. Its own CREATE TABLE
    // statement is read from lib/assistant.js and run as written, rather than calling the
    // digest route to trigger it: during a digest hour that call would send the scheduled
    // digest before these rows exist and use up the slot for the person's own run.
    const events = fs.readFileSync(new URL('../../lib/assistant.js', import.meta.url), 'utf8').match(/CREATE TABLE IF NOT EXISTS legacy_assistant_events \((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/)?.[0];
    if (!events) throw new Error('the events table definition was not found in lib/assistant.js');
    await pglite.exec(events);
    await pglite.query(`INSERT INTO legacy_assistant_events(id,kind,channel,visitor_name,contact,question,summary,conversation_id,emailed,created_at) VALUES
      (gen_random_uuid(),'contact_request','phone',$1,'+18125550111','','Asked whether Darla can book cleanings during lunch. Wants a call back today. ${TEST}','test-call-1',true,now() - interval '3 hours'),
      (gen_random_uuid(),'unanswered_question','web','','priya.raman@example.test','Do you integrate with QuickBooks Online?','Visitor asked about QuickBooks; Darla did not have an answer on file. ${TEST}','test-chat-1',true,now() - interval '26 hours'),
      (gen_random_uuid(),'contact_request','web',$2,'curtis.hale@example.test','','Wants a quote for the invoicing assistant before storm season. ${TEST}','test-chat-2',false,now() - interval '2 days')`, [CUSTOMERS[0].name, CUSTOMERS[1].name]);
    // A confirmed appointment. The application creates this table on the first verified
    // booking call, which cannot be placed here, so its own CREATE TABLE statement is
    // read from lib/booking-live.js and run as written.
    const ddl = fs.readFileSync(new URL('../../lib/booking-live.js', import.meta.url), 'utf8').match(/CREATE TABLE IF NOT EXISTS legacy_live_bookings \((?:[^()]|\([^()]*\))*\)/)?.[0];
    if (!ddl) throw new Error('the bookings table definition was not found in lib/booking-live.js');
    await pglite.exec(ddl);
    await pglite.query(`INSERT INTO legacy_live_bookings(request_id,calendar_id,event_id,fingerprint,starts_at,ends_at,status) VALUES ('test-booking-1','test-calendar','test-event-1','test', date_trunc('day', now()) + interval '2 days 18 hours', date_trunc('day', now()) + interval '2 days 18 hours 30 minutes','confirmed')`);
    // Last month's calls, so the monthly value report has something to count.
    await pglite.query(`INSERT INTO legacy_assistant_events(id,kind,channel,summary,conversation_id,emailed,created_at) SELECT gen_random_uuid(),'contact_request','phone','Test call ' || g || '. ${TEST}','test-month-' || g, g % 3 <> 0, date_trunc('month', now()) - interval '1 month' + ((g * 23) || ' hours')::interval FROM generate_series(1, 31) g`);
  });
  return report;
}
