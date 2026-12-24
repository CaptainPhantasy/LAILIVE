// A client company's copy, used from its first day over real HTTP: sign in, fill in the
// company, write a quote, have the customer sign it, send an invoice, take a payment, and run
// every scheduled job. Every page, document and email is read for a name that is not theirs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { start } from '../scripts/proving-ground/server.mjs';
import { cronPaths } from '../scripts/proving-ground/routes.mjs';
import { PUBLIC_ORIGIN } from '../scripts/proving-ground/outside.mjs';

const NOT_THEIRS = /legacy\s?-?ai\b|legacyai|douglas|412[ .-]?3454|solutions\.legacy/i;
// WALK_PICTURES keeps what was seen: every page, email and document of the walk.
const keep = (name, body) => { if (process.env.WALK_PICTURES) { mkdirSync(process.env.WALK_PICTURES, { recursive: true }); writeFileSync(`${process.env.WALK_PICTURES}/${name}`, body); } };

test('a client company works from its first day, and nothing on its copy names another company', async () => {
  const ground = await start({ port: 0, seed: false, log: () => {}, settings: { TENANT_SLUG: 'fixture-sewer', RESEND_FROM: 'office@fixture-sewer.example.test', TEST_MAIL_TO: 'owner@fixture-sewer.example.test', PAYMENT_CREDENTIALS_KEY: 'x'.repeat(48) } });
  const seen = [];
  // The proving ground stands on its own public address, which is Legacy AI's; only that is taken out.
  const words = text => String(text).replaceAll(PUBLIC_ORIGIN, '').replaceAll(new URL(PUBLIC_ORIGIN).host, '');
  const look = (where, text) => { const found = NOT_THEIRS.exec(words(text)); seen.push(where); assert.equal(found && `${where}: ${words(text).slice(Math.max(0, found.index - 80), found.index + 60)}`, null); };
  let cookie = '';
  const call = async (path, { json, form, method = json || form ? 'POST' : 'GET', signedIn = true } = {}) => {
    const response = await fetch(`${ground.origin}${path}`, { method, redirect: 'manual', headers: { ...(signedIn && cookie ? { cookie } : {}), ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : form });
    return response;
  };
  try {
    const login = await call('/api/owner/login', { json: { password: ground.password } });
    assert.equal(login.status, 200); cookie = login.headers.get('set-cookie').split(';')[0];

    // Day one: nothing saved, nothing borrowed.
    const first = await (await call('/api/owner/status')).json();
    look('workspace before anything is filled in', JSON.stringify(first));
    assert.equal(first.company.name, '');
    const empty = await (await call('/api/company/details')).json();
    const details = { ...empty.details, company: { ...empty.details.company, name: 'Fixture Sewer Inspections', domain: 'fixture-sewer.example.test', phone: '+13175550142', email: 'office@fixture-sewer.example.test', address: 'Nashville, IN', brandColor: '#0c4a6e', secondaryColor: '#c2410c', tertiaryColor: '#0369a1' }, owner: { ...empty.details.owner, name: 'Ryan Fixture', role: 'Lead Inspector', signInEmail: 'owner@fixture-sewer.example.test' } };
    const saved = await call('/api/company/details', { json: { details, version: empty.version } });
    assert.equal(saved.status, 200);

    const write = async (kind, title, extra) => {
      const form = new URLSearchParams({ kind, title, form_key: randomUUID(), recipient: 'customer@example.test', content: 'A camera inspection of the main line, with a written report.', f_client_name: 'Pat Customer', f_subject: title, ...extra });
      if (kind !== 'letter') for (const [key, value] of [['item_description', 'Sewer camera inspection'], ['item_detail', 'Main line from the cleanout'], ['item_qty', '1'], ['item_unit', 'each'], ['item_unit_price', '159.00']]) form.append(key, value);
      const created = await call('/api/owner/new-document', { form });
      assert.equal(created.status, 303, /class="msg">([^<]+)/.exec(await created.clone().text())?.[1]);
      const at = new URL(created.headers.get('location')), review = `${at.pathname}${at.search}`;
      const page = await (await call(review)).text(); look(`${kind} review page`, page); keep(`${kind}-review.html`, page);
      const sent = await call(review, { form: new URLSearchParams({ action: 'approve', version: '1', title, content: form.get('content') }) });
      assert.equal(sent.status, 303, `sending the ${kind}`);
      return review;
    };
    look('new quote form', await (await call('/api/owner/new-document?kind=quote')).text());
    await write('quote', 'Sewer camera inspection', { f_next_step: 'Sign below to book.' });
    await write('invoice', 'Sewer camera inspection invoice', { f_payment: 'Pay by check.' });
    await write('letter', 'Thank you for having us', {});

    const quoteMail = ground.outside.mail.find(message => /quote/i.test(message.subject) && message.html);
    assert.ok(quoteMail, 'the quote was mailed');
    const link = /https?:\/\/[^\s"<>]*\/sign[^\s"<>]*/.exec(`${quoteMail.text} ${quoteMail.html}`)?.[0]?.replaceAll('&amp;', '&');
    assert.ok(link, 'the quote mail carries a link to sign');
    const signAt = new URL(link), sign = `${signAt.pathname}${signAt.search}`;
    const signPage = await (await call(sign, { signedIn: false })).text(); look('page the customer signs on', signPage); keep('customer-sign.html', signPage);
    const token = /name="token" value="([^"]+)"/.exec(signPage)?.[1] || signAt.searchParams.get('token');
    const signed = await call(sign, { signedIn: false, form: new URLSearchParams({ token, action: 'sign', name: 'Pat Customer', agree: 'yes' }) });
    assert.ok(signed.status < 400, `signing answered ${signed.status}`); look('page after signing', await signed.text());

    const invoices = await (await call('/api/owner/invoices')).json(); look('invoices', JSON.stringify(invoices));
    const invoice = (invoices.invoices || invoices.items)[0];
    const paid = await call('/api/owner/invoices', { json: { document_id: invoice.documentId || invoice.document_id } });
    assert.equal(paid.status, 200, await paid.clone().text());

    for (const path of ['/api/owner/status', '/api/owner/documents', '/api/owner/jobs', '/api/owner/activity', '/api/owner/marks', '/api/owner/quote-work', '/api/owner/payments', '/api/owner/phone-line', '/api/owner/preferences', '/api/company/report', '/api/company/visits', '/texting-terms/']) {
      const response = await call(path); assert.ok(response.status < 500, `${path} answered ${response.status}`); const text = await response.text(); look(path, text); if (path === '/texting-terms/') keep('texting-terms.html', text);
    }
    for (const path of ['/api/board', '/api/blog', '/api/closer', '/api/concierge', '/api/voice-report', '/api/flipspeak/access', '/api/book', '/api/inquiries']) assert.equal((await call(path, { signedIn: false })).status, 404, path);
    assert.ok([403, 404].includes((await call('/api/admin/tenants')).status), 'the platform console is closed');

    for (const path of cronPaths(JSON.parse(readFileSync('vercel.json', 'utf8')))) { const run = await ground.runCron(path); assert.ok(run.status < 500 || /is not configured/.test(run.body), `${path} answered ${run.status}: ${run.body}`); look(`scheduled ${path}`, run.body); }
    await ground.idle();

    assert.ok(ground.outside.mail.length >= 4, `${ground.outside.mail.length} emails`);
    for (const [index, message] of ground.outside.mail.entries()) {
      look(`email "${message.subject}"`, JSON.stringify({ ...message, attachments: undefined })); keep(`email-${index + 1}.html`, message.html || `<pre>${message.text}</pre>`);
      assert.deepEqual([message.to].flat(), ['owner@fixture-sewer.example.test'], 'practice mail reaches only the owner');
      for (const [at, file] of (message.attachments || []).entries()) { const response = await fetch(`${ground.origin}/__proving/mail/${message.id}/attachment/${at}`), bytes = Buffer.from(await response.arrayBuffer()); assert.ok(bytes.length > 500, file.filename); look(`file name ${file.filename}`, file.filename); keep(`email-${index + 1}-${String(file.filename).replace(/[^\w.-]+/g, '-')}`, bytes); }
    }
    if (process.env.WALK_PICTURES) keep('seen.txt', seen.join('\n'));
  } finally { await ground.close(); }
});
