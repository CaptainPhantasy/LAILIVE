import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createOwnerDocumentHandler } from '../lib/owner-documents.js';
import { createOwnerDocumentsListHandler } from '../lib/owner-documents-list.js';
import { pinDigits } from '../lib/owner-documents-core.js';
import { OWNER_ADDRESSES } from '../lib/frontdesk.js';
const salt = '0123456789abcdef0123456789abcdef';
const env = { RECEPTIONIST_WEBHOOK_SECRET: 'test-webhook', RECEPTIONIST_SESSION_SECRET: 'test-session-secret-at-least24characters', FRONTDESK_OWNER_PIN_HASH: `${salt}:${scryptSync('123456', salt, 32).toString('hex')}`, FRONTDESK_PUBLIC_ORIGIN: 'https://legacyai.space' }; // steward:allow
const req = (payload, url = 'https://legacyai.space/api/frontdesk/owner', secret = true) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-frontdesk-secret': 'test-webhook' } : {}) }, body: JSON.stringify(payload) });
test('PIN owner draft PDF edit and explicit approval use durable records with no automatic customer delivery', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 try {
  assert.equal((await handlers.owner(req({ call_id: 'call-owner', arguments: { content: 'forged' } }))).status, 401);
  const denied = await (await handlers.owner(req({ call: { call_id: 'call-owner', from: '+19999999999' }, vars: { prompt_value: '123456' } }))).json();
  assert.ok(!JSON.stringify(denied).includes('save_owner_draft'));
  assert.match(denied.sections.main[0].play.url, /^say:/);
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-owner', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  assert.ok(verified.sections.main.find(step=>step.record_call));
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  assert.ok(!JSON.stringify(verified).includes('123456'));
  const draft = { call_id: 'call-owner', argument: { kind: 'field_report', title: 'Test report', content: 'Inspected the entrance. No damage observed.', recipient: 'customer@example.test' } };
  const saved = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(saved.response, /saved/); assert.equal(sent.length, 1); assert.deepEqual(sent[0].to, OWNER_ADDRESSES, 'both owner addresses share one review email');
  assert.ok(sent.every(mail => mail.to !== 'customer@example.test'));
  const link = sent[0].body.match(/https:\/\/legacyai.space\/api\/frontdesk\/document\?token=\S+/)[0];
  assert.equal((await handlers.document(new Request(link))).status, 200);
  const pdf = await handlers.document(new Request(link + '&pdf=1')); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const edit = new FormData(); edit.set('action', 'edit'); edit.set('version', '1'); edit.set('title', 'Test report'); edit.set('content', 'Corrected report.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: edit }))).status, 303);
  const unsaved = new FormData(); unsaved.set('action', 'approve'); unsaved.set('version', '2'); unsaved.set('title', 'Test report'); unsaved.set('content', 'Unsaved edits');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: unsaved }))).status, 409);
  const stale = new FormData(); stale.set('action', 'approve'); stale.set('version', '1'); stale.set('title', 'Test report'); stale.set('content', 'Inspected the entrance. No damage observed.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: stale }))).status, 409);
  const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '2'); approve.set('title', 'Test report'); approve.set('content', 'Corrected report.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 303);
  assert.equal(sent[1].to, 'customer@example.test'); assert.match(sent[1].body, /Corrected report/);
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 409);
  assert.equal(sent.length, 2);
 } finally { await pg.close(); }
});

test('a saved Board question generates an analysis, PDF, and owner email from the review page', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const question = 'Should I raise my diagnostic fee from $89 to $109?';
 const handlers = createOwnerDocumentHandler({
  getDb: () => db, env, mail: async value => sent.push(value),
  generateBoard: async value => { assert.equal(value, question); return 'Recommendation: raise the fee to $109.\nDissent: keep $89 for repeat customers.\nRisks: price-sensitive callers.'; },
 });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-board', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: 'call-board', arguments: { kind: 'board_request', title: 'Diagnostic fee decision', content: question } };
  const saved = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(saved.response, /saved/);
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  assert.match(sent[0].body, /Generate Board analysis/);
  const generate = new FormData(); generate.set('action', 'board'); generate.set('version', '1');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: generate }))).status, 303);
  const row = (await pg.query('SELECT content,version FROM legacy_owner_documents')).rows[0];
  assert.equal(row.version, 2);
  assert.match(row.content, /Board analysis:/);
  assert.match(row.content, /Recommendation: raise the fee to \$109/);
  const pdf = await handlers.document(new Request(link + '&pdf=1'));
  assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const memos = sent.filter(mail => mail.subject === 'Board memo: Diagnostic fee decision');
  assert.equal(memos.length, OWNER_ADDRESSES.length);
  assert.ok(memos.every(mail => /Board analysis:/.test(mail.body) && /Download PDF/.test(mail.body)));
  const again = new FormData(); again.set('action', 'board'); again.set('version', '1');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: again }))).status, 409);
 } finally { await pg.close(); }
});

test('failed owner review emails retry for the existing draft and PDF validation leaves it editable', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const attempts = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => { attempts.push(value); if (attempts.length <= 1) throw new Error('mail unavailable'); } });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-review', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const badTitle = { call_id: 'call-review', arguments: { kind: 'quote', title: '“PDF title”', content: 'Price pending', recipient: 'customer@example.test' } };
  assert.equal((await handlers.owner(req(badTitle, tool.web_hook_url, false))).status, 400);
  const draft = { call_id: 'call-review', arguments: { kind: 'quote', title: 'PDF title', content: 'Price: 部件', recipient: 'customer@example.test' } };
  const first = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(first.response, /email is incomplete/);
  const retry = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(retry.response, /review link was emailed/);
  assert.deepEqual(attempts.map(email => email.to), [OWNER_ADDRESSES, OWNER_ADDRESSES]);
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1);
  const link = attempts[1].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const row = (await pg.query('SELECT title,content FROM legacy_owner_documents')).rows[0];
  assert.equal(row.content, 'Price: 部件');
  const pdf = await handlers.document(new Request(link + '&pdf=1'));
  assert.equal(pdf.status, 400); assert.match((await pdf.json()).error, /Edit the draft/);
  const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '1'); approve.set('title', 'PDF title'); approve.set('content', 'Price: 部件');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 400);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
  const edit = new FormData(); edit.set('action', 'edit'); edit.set('version', '1'); edit.set('title', 'PDF title'); edit.set('content', 'Price pending');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: edit }))).status, 303);
  assert.equal((await handlers.document(new Request(link + '&pdf=1'))).status, 200);
 } finally { await pg.close(); }
});
test('multiline drafts approve across CRLF and LF line endings while unsaved edits still conflict', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-crlf', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: 'call-crlf', arguments: { kind: 'field_report', title: 'Multiline report', content: 'Line one.\nLine two.', recipient: 'customer@example.test' } };
  const saved = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(saved.response, /review link was emailed/);
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const unsaved = new FormData(); unsaved.set('action', 'approve'); unsaved.set('version', '1'); unsaved.set('title', 'Multiline report'); unsaved.set('content', 'Line one.\r\nUnsaved wording.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: unsaved }))).status, 409);
  const edit = new FormData(); edit.set('action', 'edit'); edit.set('version', '1'); edit.set('title', 'Multiline report'); edit.set('content', 'Line one.\r\nLine three.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: edit }))).status, 303);
  assert.equal((await pg.query('SELECT content FROM legacy_owner_documents')).rows[0].content, 'Line one.\nLine three.');
  const stale = new FormData(); stale.set('action', 'approve'); stale.set('version', '1'); stale.set('title', 'Multiline report'); stale.set('content', 'Line one.\r\nLine three.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: stale }))).status, 409);
  const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '2'); approve.set('title', 'Multiline report'); approve.set('content', 'Line one.\r\nLine three.');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 303);
  assert.equal(sent[1].to, 'customer@example.test'); assert.ok(sent[1].body.includes('Line one.\nLine three.'));
 } finally { await pg.close(); }
});

test('concurrent identical owner drafts notify each owner address exactly once', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-race', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: 'call-race', arguments: { kind: 'quote', title: 'Race report', content: 'Concurrent save.', recipient: 'customer@example.test' } };
  const responses = await Promise.all([handlers.owner(req(draft, tool.web_hook_url, false)), handlers.owner(req(draft, tool.web_hook_url, false))]);
  assert.ok(responses.every(response => response.status === 200));
  assert.equal(sent.length, 1, 'one review email, shared by both owner addresses');
  assert.deepEqual([sent[0].to].flat().sort(), [...OWNER_ADDRESSES].sort());
  assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1);
  assert.deepEqual([...(await pg.query('SELECT notified_to FROM legacy_owner_documents')).rows[0].notified_to].sort(), [...OWNER_ADDRESSES].sort());
 } finally { await pg.close(); }
});

test('missing configured PIN fails closed', async () => {
 const pg = new PGlite(); const db = drizzle(pg);
 try {
 const h = createOwnerDocumentHandler({ getDb: () => db, env: { ...env, FRONTDESK_OWNER_PIN_HASH: '' }, mail: async () => assert.fail('must not send') });
 const result = await (await h.owner(req({ call: { call_id: 'x', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
 assert.ok(!JSON.stringify(result).includes('save_owner_draft'));
 } finally { await pg.close(); }
});

test('owner PIN setup requires owner sign-in and stores only a salted hash', async () => {
 const {createOwnerPinHandler,ownerPinHash}=await import('../lib/owner-pin.js');
 const {verifyOwnerPin}=await import('../lib/owner-documents-core.js');
 const pg=new PGlite();const db=drizzle(pg);
 try {
  const handler=createOwnerPinHandler({getDb:()=>db,authorize:async r=>{if(r.headers.get('authorization')!=='Bearer owner'){const e=new Error();e.status=401;throw e;}}});
  const req=(authorization,pin='619247',confirm=pin)=>new Request('https://example.com/api/owner/pin',{method:'POST',headers:{authorization},body:JSON.stringify({pin,confirm})});
  assert.equal((await handler(req(''))).status,401);
  assert.equal((await handler(req('Bearer owner','619247','999999'))).status,400);
  assert.equal((await handler(req('Bearer owner'))).status,200);
  const stored=await ownerPinHash(db);assert.ok(!stored.includes('619247'));assert.ok(verifyOwnerPin('619247',stored));assert.equal(verifyOwnerPin('999999',stored),false);
 }finally{await pg.close();}
});

test('one-time PIN setup expires, rejects wrong setup key and cannot overwrite an existing PIN', async()=>{
 const {createHash}=await import('node:crypto');
 const {createOwnerPinHandler}=await import('../lib/owner-pin.js');
 const pg=new PGlite();const db=drizzle(pg);
 const env={FRONTDESK_PIN_SETUP_HASH:createHash('sha256').update('test-only-setup').digest('hex'),FRONTDESK_PIN_SETUP_EXPIRES:String(Date.now()+60000)};
 const handler=createOwnerPinHandler({getDb:()=>db,env,authorize:async()=>{const e=new Error();e.status=401;throw e;}});
 const req=key=>new Request('https://example.com/api/owner/pin',{method:'POST',headers:{'x-owner-pin-setup':key},body:JSON.stringify({pin:'619247',confirm:'619247'})});
 try{assert.equal((await handler(req('wrong'))).status,401);assert.equal((await handler(req('test-only-setup'))).status,200);assert.equal((await handler(req('test-only-setup'))).status,409);env.FRONTDESK_PIN_SETUP_EXPIRES='1';assert.equal((await handler(req('test-only-setup'))).status,401);}finally{await pg.close();}
});

test('a correct PIN survives spacing, clears the failure count, and only wrong tries lock the call', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async () => true });
  const pin = (callId, value) => req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: value } });
  try {
    // Digits relayed with spaces still verify.
    const spaced = await (await handlers.owner(pin('call-spaced', '1 2 3 4 5 6'))).json();
    assert.ok(spaced.sections.main.find(step => step.record_call));
    const rows = (await pg.query('SELECT count(*)::int AS count FROM legacy_owner_pin_attempts')).rows[0];
    assert.equal(rows.count, 0);

    // Two wrong tries accrue, the correct one still works, and the row is cleared.
    for (const value of ['000000', '111111']) await handlers.owner(pin('call-tries', value));
    const afterTwo = (await pg.query("SELECT attempts FROM legacy_owner_pin_attempts WHERE call_id='call-tries'")).rows[0];
    assert.equal(afterTwo.attempts, 2);
    const correct = await (await handlers.owner(pin('call-tries', '123456'))).json();
    assert.ok(correct.sections.main.find(step => step.record_call));
    const cleared = (await pg.query("SELECT count(*)::int AS count FROM legacy_owner_pin_attempts WHERE call_id='call-tries'")).rows[0];
    assert.equal(cleared.count, 0);

    // Three wrong tries end that call; a fourth try is refused with the lockout message.
    for (const value of ['000000', '111111', '999999']) await handlers.owner(pin('call-lock', value));
    const locked = await (await handlers.owner(pin('call-lock', '123456'))).json();
    assert.match(JSON.stringify(locked), /Too many PIN attempts/);
  } finally { await pg.close(); }
});

test('a PIN spoken as words or dialed as digits both verify', async () => {
  assert.equal(pinDigits('05282014'), '05282014');
  assert.equal(pinDigits('0 5 2 8 2 0 1 4'), '05282014');
  assert.equal(pinDigits('05282014#'), '05282014');
  assert.equal(pinDigits('zero five two eight two zero one four'), '05282014');
  assert.equal(pinDigits('oh five two eight two oh one four'), '05282014');
  assert.equal(pinDigits('cero cinco dos ocho dos cero uno cuatro'), '05282014');
  assert.equal(pinDigits('nothing useful here'), '');

  const pg = new PGlite(); const db = drizzle(pg);
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async () => true });
  const call = value => req({ call: { call_id: 'call-spoken', from: '+18123405761' }, vars: { prompt_value: value } });
  try {
    const spoken = await (await handlers.owner(call('one two three four five six'))).json();
    assert.ok(spoken.sections.main.find(step => step.record_call));
  } finally { await pg.close(); }
});

import { net7Due } from '../lib/document-records.js';

test('the SWAIG schema offers optional items while the prompt stays small and secret-free', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  try {
    const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async () => true });
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-schema', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    assert.ok(!JSON.stringify(verified).includes('123456'));
    const items = tool.parameters.properties.items;
    assert.equal(items.type, 'array');
    assert.equal(items.maxItems, 50);
    assert.deepEqual(items.items.required, ['description', 'qty', 'unit_price']);
    assert.deepEqual(tool.parameters.required, ['kind', 'title', 'content'], 'items stay optional');
    assert.match(tool.parameters.properties.items.items.properties.qty.type, /^number$/);
    // Owner mode is rendered by the SignalWire SDK (lib/darla-owner-agent.js):
    // a sectioned prompt, a named model that is not retired on 2026-12-11, and
    // no internal agent URL or generated credentials.
    const ai = verified.sections.main.find(step => step.ai).ai;
    const prompt = JSON.stringify(ai.prompt.pom);
    assert.match(prompt, /line items exactly as he states them/);
    assert.match(prompt, /Never invent a price/);
    assert.match(prompt, /MANUAL draft only/);
    assert.equal(ai.params.ai_model, 'gpt-5.4-mini');
    assert.doesNotMatch(ai.params.ai_model, /^gpt-5-(mini|nano)/);
    assert.equal(ai.SWAIG.defaults, undefined);
    assert.doesNotMatch(JSON.stringify(verified), /localhost|darla-owner:/);
    assert.equal(tool.web_hook_url.startsWith('https://'), true);
    assert.ok(prompt.length < 4000, `the owner prompt stays focused (${prompt.length} chars)`);
    // Letters and the kit's document details are reachable from the phone.
    assert.ok(tool.parameters.properties.kind.enum.includes('letter'));
    assert.match(prompt, /letter/);
    assert.equal(tool.parameters.properties.fields.type, 'object');
    assert.ok(tool.parameters.properties.fields.properties.client);
    assert.equal(items.items.properties.unit.type, 'string');
  } finally { await pg.close(); }
});

test('items ride along on the draft, dedupe identical retries, and refuse on non-quote kinds', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
  try {
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-items', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const items = [{ description: 'Cabinet install labor', qty: 4, unit_price: 85 }, { description: 'Hardware kit', qty: 2, unit_price: 19.99 }];
    const report = { call_id: 'call-items', arguments: { kind: 'field_report', title: 'Report with items', content: 'Not allowed.', recipient: 'customer@example.test', items } };
    assert.equal((await handlers.owner(req(report, tool.web_hook_url, false))).status, 400);
    const draft = { call_id: 'call-items', arguments: { kind: 'invoice', title: 'Cabinet invoice', content: 'Work completed as discussed.', recipient: 'customer@example.test', items } };
    const saved = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
    assert.match(saved.response, /saved/);
    const retry = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
    assert.match(retry.response, /already saved/);
    const rows = (await pg.query('SELECT id,items FROM legacy_owner_documents')).rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].items, [{ description: 'Cabinet install labor', qty: '4', unit_price: '85' }, { description: 'Hardware kit', qty: '2', unit_price: '19.99' }], 'quantities normalize to their plain-decimal String() form');
    const differing = await (await handlers.owner(req({ ...draft, arguments: { ...draft.arguments, items: [items[0]] } }, tool.web_hook_url, false))).json();
    assert.match(differing.response, /saved/, 'differing items create a distinct draft');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 2);
  } finally { await pg.close(); }
});

test('approving an invoiced dictation registers one legacy invoice with Net 7 and INV-001, and replays cannot double-register', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
  try {
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-inv', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const draft = { call_id: 'call-inv', arguments: { kind: 'invoice', title: 'Cabinet invoice', content: 'Work completed as discussed.', recipient: 'customer@example.test', items: [{ description: 'Cabinet install labor', qty: 4, unit_price: 85 }] } };
    await handlers.owner(req(draft, tool.web_hook_url, false));
    const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
    const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '1'); approve.set('title', 'Cabinet invoice'); approve.set('content', 'Work completed as discussed.');
    assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 303);
    assert.equal(sent.at(-1).to, 'customer@example.test');
    const invoice = (await pg.query('SELECT document,amount_cents,due_date::text AS due_date,status FROM legacy_invoices')).rows;
    assert.equal(invoice.length, 1);
    assert.equal(invoice[0].amount_cents, 34000);
    assert.equal(invoice[0].due_date, net7Due(new Date()), 'due date is the approval day plus seven');
    assert.equal(invoice[0].status, 'open');
    const doc = (await pg.query('SELECT reference,items FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.reference, 'INV-001');
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='registered'")).rows[0].n, 1);
    assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 409);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_invoices')).rows[0].n, 1, 'the replay created no second row');
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_invoice_events WHERE event='registered'")).rows[0].n, 1);
  } finally { await pg.close(); }
});

test('approving a quote creates one contact and inquiry pair and reuses the contact for the next quote', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
  try {
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-quote', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const approveFor = async (callId, title, content) => {
      await handlers.owner(req({ call_id: callId, arguments: { kind: 'quote', title, content, recipient: 'customer@example.test' } }, tool.web_hook_url, false));
      const link = sent.at(-1).body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
      const form = new FormData(); form.set('action', 'approve'); form.set('version', '1'); form.set('title', title); form.set('content', content);
      assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form }))).status, 303);
    };
    await pg.query('CREATE TABLE IF NOT EXISTS legacy_consent_events (id uuid PRIMARY KEY, inquiry_id uuid, contact_id uuid, purpose text, channel text, choice text, notice_version text, notice_text text, action text, created_at timestamptz NOT NULL DEFAULT now())');
    await approveFor('call-quote', 'Kitchen quote', 'Cabinet and hardware quote.');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_contacts')).rows[0].n, 1);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_inquiries')).rows[0].n, 1);
    assert.equal((await pg.query('SELECT reference FROM legacy_owner_documents')).rows[0].reference, 'Q-001');
    const inquiry = (await pg.query('SELECT message,catalog_version,status FROM legacy_inquiries')).rows[0];
    assert.equal(inquiry.message, 'Kitchen quote\nCabinet and hardware quote.');
    assert.equal(inquiry.status, 'received');
    await approveFor('call-quote', 'Bathroom quote', 'Vanity and mirror quote.');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_contacts')).rows[0].n, 1, 'the contact is reused by email');
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_inquiries')).rows[0].n, 2);
    assert.equal((await pg.query("SELECT count(*)::int AS n FROM legacy_consent_events")).rows[0].n, 0, 'no fabricated consent');
  } finally { await pg.close(); }
});

test('a prose-only invoice registers nothing; the review copy is already the branded draft', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
  try {
    await pg.query(`CREATE TABLE IF NOT EXISTS legacy_invoices (document uuid PRIMARY KEY, amount_cents integer NOT NULL, due_date date NOT NULL, status text NOT NULL DEFAULT 'open', paid_at timestamptz, last_reminded_at timestamptz, last_due_notice_at timestamptz, job uuid, version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now())`);
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-prose', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const draft = { call_id: 'call-prose', arguments: { kind: 'invoice', title: 'Service invoice', content: 'Labor and materials as discussed on the call.', recipient: 'customer@example.test' } };
    await handlers.owner(req(draft, tool.web_hook_url, false));
    const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
    const reviewCopy = Buffer.from(await (await handlers.document(new Request(link + '&pdf=1'))).arrayBuffer());
    // On Legacy AI's stationery the review copy is the branded draft page.
    assert.equal(reviewCopy.subarray(0, 5).toString(), '%PDF-');
    assert.ok(reviewCopy.length > 20000, 'the draft PDF is the branded review copy');
    const approve = new FormData(); approve.set('action', 'approve'); approve.set('version', '1'); approve.set('title', 'Service invoice'); approve.set('content', 'Labor and materials as discussed on the call.');
    assert.equal((await handlers.document(new Request(link, { method: 'POST', body: approve }))).status, 303);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_invoices')).rows[0].n, 0, 'a prose-only invoice never fabricates an amount');
    const doc = (await pg.query('SELECT reference,items FROM legacy_owner_documents')).rows[0];
    assert.equal(doc.reference, 'INV-001', 'the reference is still issued for the document');
    assert.equal(doc.items, null);
    const branded = Buffer.from(await (await handlers.document(new Request(link + '&pdf=1'))).arrayBuffer());
    assert.ok(branded.length > 15000, 'the delivered document renders through the branded stationery');
    const { PDFDocument } = await import('pdf-lib');
    assert.equal((await PDFDocument.load(branded)).getTitle(), 'Service invoice');
  } finally { await pg.close(); }
});

// The phone line reaches this endpoint through an SWML transfer. Two credential shapes
// have to work or the owner hears silence after entering the PIN: the secret inside the
// body's params object, and a percent-encoded password rewritten into a Basic header.
// A caller that presents neither must still be refused.
test('owner transfer accepts a body params secret and an encoded Basic password, and refuses neither', async () => {
 const pg = new PGlite(); const db = drizzle(pg);
 const encodedEnv = { ...env, RECEPTIONIST_WEBHOOK_SECRET: 's3cr3t+value/with=chars' }; // steward:allow
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env: encodedEnv, mail: async () => {} });
 const body = { call: { call_id: 'call-transfer-auth', from: '+19999999999' }, vars: { prompt_value: '123456' } };
 const post = (headers, payload = body) => new Request('https://legacyai.space/api/frontdesk/owner', { method: 'POST', headers, body: JSON.stringify(payload) });
 const encoded = encodeURIComponent(encodedEnv.RECEPTIONIST_WEBHOOK_SECRET);
 const basic = password => `Basic ${Buffer.from(`frontdesk:${password}`).toString('base64')}`;
 try {
  assert.equal((await handlers.owner(post({}))).status, 401);
  assert.equal((await handlers.owner(post({}, { ...body, params: { secret: 'wrong' } }))).status, 401);
  const fromParams = await handlers.owner(post({}, { ...body, params: { secret: encodedEnv.RECEPTIONIST_WEBHOOK_SECRET } }));
  assert.equal(fromParams.status, 200);
  assert.match((await fromParams.json()).sections.main[0].play.url, /^say:Owner access is unavailable/);
  const fromEncodedBasic = await handlers.owner(post({ authorization: basic(encoded) }));
  assert.equal(fromEncodedBasic.status, 200);
  const fromPlainBasic = await handlers.owner(post({ authorization: basic(encodedEnv.RECEPTIONIST_WEBHOOK_SECRET) }));
  assert.equal(fromPlainBasic.status, 200);
 } finally { await pg.close(); }
});

// The review page used to render the line-item inputs above the only form, with no
// form attribute, so a browser never submitted them and "Save changes" kept the old
// items. They must be inside the form, and an edit must persist the changed items.
test('editable line items submit with the review form and persist changes', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-line-items', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const items = [{ description: 'Cabinet install labor', qty: 4, unit_price: 85 }, { description: 'Hardware kit', qty: 2, unit_price: 19.99 }];
  const draft = { call_id: 'call-line-items', arguments: { kind: 'invoice', title: 'Cabinet invoice', content: 'Work completed as discussed.', recipient: 'customer@example.test', items } };
  const saved = await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  assert.match(saved.response, /saved/);
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const page = await handlers.document(new Request(link));
  const html = await page.text();
  assert.equal(page.status, 200);
  const formStart = html.indexOf('<form method="post">');
  const formEnd = html.indexOf('</form>', formStart);
  assert.ok(formStart > -1 && formEnd > formStart, 'the review page has one form');
  for (const name of ['item_description', 'item_qty', 'item_unit_price']) {
   const at = html.indexOf(`name="${name}"`);
   assert.ok(at > formStart && at < formEnd, `${name} must be inside the review form`);
  }
  const edit = new FormData();
  edit.set('action', 'edit'); edit.set('version', '1'); edit.set('title', 'Cabinet invoice'); edit.set('content', 'Work completed as discussed.');
  edit.append('item_description', 'Cabinet install labor'); edit.append('item_qty', '5'); edit.append('item_unit_price', '90');
  edit.append('item_description', 'Hardware kit'); edit.append('item_qty', '2'); edit.append('item_unit_price', '19.99');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: edit }))).status, 303);
  const row = (await pg.query('SELECT items FROM legacy_owner_documents')).rows[0];
  assert.deepEqual(row.items, [
   { description: 'Cabinet install labor', qty: '5', unit_price: '90' },
   { description: 'Hardware kit', qty: '2', unit_price: '19.99' },
  ]);
 } finally { await pg.close(); }
});

// Approval must deliver the items the owner is looking at. A change typed into
// the review form but never saved must be refused, exactly like an unsaved title.
test('unsaved line-item changes are refused at approval and saved changes are delivered', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-approve-items';
 const title = 'Approved invoice', content = 'Work completed as discussed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 4, unit_price: 85 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const form = (action, version, items) => { const f = new FormData(); f.set('action', action); f.set('version', String(version)); f.set('title', title); f.set('content', content); for (const item of items) { f.append('item_description', item.description); f.append('item_qty', String(item.qty)); f.append('item_unit_price', String(item.unit_price)); } return f; };
  const changed = [{ description: 'Labor', qty: 5, unit_price: 90 }];
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form('approve', 1, changed) }))).status, 409);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form('edit', 1, changed) }))).status, 303);
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form('approve', 2, changed) }))).status, 303);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
  assert.equal(sent.at(-1).to, 'customer@example.test');
  assert.equal((await pg.query('SELECT amount_cents FROM legacy_invoices')).rows[0].amount_cents, 45000);
 } finally { await pg.close(); }
});

test('an over-cap line-item edit is refused before it is stored', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-over-cap-edit';
 const title = 'Over-cap invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const over = [{ description: 'Labor', qty: 2, unit_price: 999999.99 }];
  const f = new FormData(); f.set('action', 'edit'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  for (const item of over) { f.append('item_description', item.description); f.append('item_qty', String(item.qty)); f.append('item_unit_price', String(item.unit_price)); }
  const response = await handlers.document(new Request(link, { method: 'POST', body: f }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /register cap/);
  assert.deepEqual((await pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items, [{ description: 'Labor', qty: '1', unit_price: '100' }]);
 } finally { await pg.close(); }
});

test('an edited line item the branded renderer cannot print is refused', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-glyph-edit';
 const title = 'Glyph invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const bad = [{ description: 'Labor 部件', qty: 1, unit_price: 100 }];
  const f = new FormData(); f.set('action', 'edit'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  for (const item of bad) { f.append('item_description', item.description); f.append('item_qty', String(item.qty)); f.append('item_unit_price', String(item.unit_price)); }
  const response = await handlers.document(new Request(link, { method: 'POST', body: f }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /cannot be printed/);
  assert.deepEqual((await pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items, [{ description: 'Labor', qty: '1', unit_price: '100' }]);
 } finally { await pg.close(); }
});

test('a structured draft the branded renderer accepts can be downloaded for review', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-draft-preview';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title: 'Preview invoice', content: 'Work completed.', recipient: 'customer@example.test', items: [{ description: 'Labor — installation', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const pdf = await handlers.document(new Request(link + '&pdf=1'));
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
 } finally { await pg.close(); }
});

test('a validation failure at approval returns the draft to editable', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-approve-lock';
 const title = 'Lock invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const over = [{ description: 'Labor', qty: '2', unit_price: '999999.99' }];
  await pg.query('UPDATE legacy_owner_documents SET items=$1::jsonb', [JSON.stringify(over)]);
  const f = new FormData(); f.set('action', 'approve'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  for (const item of over) { f.append('item_description', item.description); f.append('item_qty', item.qty); f.append('item_unit_price', item.unit_price); }
  const response = await handlers.document(new Request(link, { method: 'POST', body: f }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /positive amount/);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
 } finally { await pg.close(); }
});

test('a prose draft the plain renderer cannot print is still downloadable', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-prose-preview';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title: 'Prose invoice', content: 'Work completed — final.', recipient: 'customer@example.test' } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const pdf = await handlers.document(new Request(link + '&pdf=1'));
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
 } finally { await pg.close(); }
});

test('clearing every line item saves a prose-only draft', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-clear-items', title = 'Clear invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'edit'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  f.append('item_description', ''); f.append('item_qty', ''); f.append('item_unit_price', '');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: f }))).status, 303);
  assert.equal((await pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items, null);
 } finally { await pg.close(); }
});

test('a max-size review form is accepted', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-large-form', title = 'Large invoice', content = 'A'.repeat(10000);
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content: 'Work completed.', recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'edit'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  for (let i = 0; i < 50; i += 1) { f.append('item_description', `Item ${i + 1} ${'A'.repeat(190)}`); f.append('item_qty', '1'); f.append('item_unit_price', '1'); }
  const probe = new Request(link, { method: 'POST', body: f });
  assert.ok((await probe.arrayBuffer()).byteLength > 20000, 'the body exercises the old 20 KB bound');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: f }))).status, 303);
  assert.equal((await pg.query('SELECT jsonb_array_length(items) AS n FROM legacy_owner_documents')).rows[0].n, 50);
  const huge = new FormData(); huge.set('action', 'edit'); huge.set('version', '1'); huge.set('title', title); huge.set('content', 'A'.repeat(50000));
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: huge }))).status, 413);
 } finally { await pg.close(); }
});

test('a max-size owner dictation is accepted and an oversized one is refused', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-large-dictation';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const items = Array.from({ length: 50 }, (_, i) => ({ description: `Item ${i + 1} ${'A'.repeat(190)}`, qty: 1, unit_price: 1 }));
  const draft = { call_id: callId, arguments: { kind: 'invoice', title: 'Large dictation', content: 'A'.repeat(10000), recipient: 'customer@example.test', items } };
  assert.ok(Buffer.byteLength(JSON.stringify(draft)) > 16000, 'the payload exercises the old 16 KB bound');
  const saved = await handlers.owner(req(draft, tool.web_hook_url, false));
  assert.equal(saved.status, 200);
  assert.match((await saved.json()).response, /saved/);
  const huge = { ...draft, arguments: { ...draft.arguments, content: 'A'.repeat(50000) } };
  assert.equal((await handlers.owner(req(huge, tool.web_hook_url, false))).status, 413);
 } finally { await pg.close(); }
});

test('the owner document list requires a session and links review, download, and sign-off', async () => {
 const pg = new PGlite(); const db = drizzle(pg);
 const now = () => Date.parse('2026-11-28T17:00:00Z');
 try {
  const handler = createOwnerDocumentsListHandler({ getDb: () => db, requireOwner: async () => ({ subject: 'owner' }), env, now });
  const empty = await (await handler(new Request('https://legacyai.space/api/owner/documents'))).json();
  assert.deepEqual(empty.documents, []);
  const ids = ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'cccccccc-dddd-4eee-8fff-000000000000'];
  await pg.query(`INSERT INTO legacy_owner_documents(id,call_id,kind,title,content,recipient,status) VALUES ($1::uuid,'c1','invoice','Draft invoice','x','customer@example.com','draft'),($2::uuid,'c2','quote','Sent quote','y','customer@example.com','sent'),($3::uuid,'c3','letter','Signed letter','z','customer@example.com','signed')`, ids);
  const body = await (await handler(new Request('https://legacyai.space/api/owner/documents'))).json();
  assert.equal(body.documents.length, 3);
  const draft = body.documents.find(doc => doc.status === 'draft');
  assert.match(draft.reviewUrl, /\/api\/frontdesk\/document\?token=/);
  assert.match(draft.pdfUrl, /&pdf=1/);
  const sent = body.documents.find(doc => doc.status === 'sent');
  assert.match(sent.signoffUrl, /\/api\/frontdesk\/signoff\?token=/);
  const signed = body.documents.find(doc => doc.status === 'signed');
  assert.match(signed.signedPdfUrl, /&pdf=1/);
  assert.equal('client' in sent, false);
  await pg.query(`UPDATE legacy_owner_documents SET fields='{"client":{"name":"Kim Doe"},"revises":"aaaaaaaa-0000-4000-8000-000000000000"}'::jsonb WHERE id=$1::uuid`, [ids[1]]);
  const named = (await (await handler(new Request('https://legacyai.space/api/owner/documents'))).json()).documents.find(doc => doc.status === 'sent');
  assert.equal(named.client, 'Kim Doe'); assert.equal(named.revises, 'aaaaaaaa-0000-4000-8000-000000000000');
  const denied = createOwnerDocumentsListHandler({ getDb: () => db, requireOwner: async () => { const error = new Error('Sign in to the owner workspace.'); error.status = 401; throw error; }, env, now });
  assert.equal((await denied(new Request('https://legacyai.space/api/owner/documents'))).status, 401);
 } finally { await pg.close(); }
});

test('approval stores the company brand snapshot on the document', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-brand-snapshot', title = 'Brand invoice', content = 'Work completed.';
 try {
  await pg.query(`CREATE TABLE legacy_tenants (slug text PRIMARY KEY, config jsonb NOT NULL, status text, updated_at timestamptz DEFAULT now(), platform jsonb)`);
  await pg.query(`INSERT INTO legacy_tenants(slug,config,status,platform) VALUES ('legacy-ai','{}'::jsonb,'ready',$1::jsonb)`, [JSON.stringify({ company: { name: 'PSI Test', domain: 'psi.example', brandColor: '#123456' }, owner: { signInEmail: 'o@psi.example', notificationEmails: ['o@psi.example'], mobile: '+18123405761' } })]);
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'approve'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  f.append('item_description', 'Labor'); f.append('item_qty', '1'); f.append('item_unit_price', '100');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: f }))).status, 303);
  const row = (await pg.query('SELECT brand FROM legacy_owner_documents')).rows[0];
  assert.equal(row.brand.name, 'PSI Test');
  assert.equal(row.brand.color, '#123456');
  assert.equal(sent[0].to, 'o@psi.example', 'the review email follows the company record owner');
 } finally { await pg.close(); }
});

test('a draft with branded-only characters is approved and delivered', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-approved-branded', title = 'Euro invoice', content = 'Balance due €500 — thanks.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor — install', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'approve'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  f.append('item_description', 'Labor — install'); f.append('item_qty', '1'); f.append('item_unit_price', '100');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: f }))).status, 303);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'sent');
  assert.equal(sent.at(-1).to, 'customer@example.test');
  const pdf = await handlers.document(new Request(link + '&pdf=1'));
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
 } finally { await pg.close(); }
});

test('an edit with no item fields leaves the stored items intact', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-no-item-fields', title = 'Item invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const items = [{ description: 'Labor', qty: 1, unit_price: 100 }, { description: 'Parts', qty: 2, unit_price: 25 }];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'edit'); f.set('version', '1'); f.set('title', title); f.set('content', 'Updated text.');
  const response = await handlers.document(new Request(link, { method: 'POST', body: f }));
  assert.equal(response.status, 303);
  const stored = (await pg.query('SELECT items FROM legacy_owner_documents')).rows[0].items;
  assert.ok(Array.isArray(stored));
  assert.equal(stored.length, 2);
 } finally { await pg.close(); }
});

test('clearing line items and approving without saving is refused', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 const callId = 'call-clear-approve', title = 'Clear approve invoice', content = 'Work completed.';
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: callId, from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: callId, arguments: { kind: 'invoice', title, content, recipient: 'customer@example.test', items: [{ description: 'Labor', qty: 1, unit_price: 100 }] } };
  await (await handlers.owner(req(draft, tool.web_hook_url, false))).json();
  const link = sent[0].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  const f = new FormData(); f.set('action', 'approve'); f.set('version', '1'); f.set('title', title); f.set('content', content);
  f.append('item_description', ''); f.append('item_qty', ''); f.append('item_unit_price', '');
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: f }))).status, 409);
  assert.equal((await pg.query('SELECT status FROM legacy_owner_documents')).rows[0].status, 'draft');
 } finally { await pg.close(); }
});

test('the workspace form saves the same draft the phone does, for the owner only', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let signedIn = false;
  const requireOwner = async () => { if (!signedIn) throw Object.assign(new Error('Sign in'), { status: 401 }); return { subject: 'owner' }; };
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value), requireOwner });
  const url = 'https://legacyai.space/api/owner/new-document';
  try {
    const anonymous = await handlers.create(new Request(url));
    assert.equal(anonymous.status, 303);
    assert.match(anonymous.headers.get('location'), /\/owner\/$/);
    signedIn = true;
    assert.match(await (await handlers.create(new Request(url))).text(), /Save draft and open review/);
    // Start something in the workspace opens the form on the kind picked there; anything else is a quote.
    const picked = async query => (await (await handlers.create(new Request(url + query))).text()).match(/<option value="([a-z_]+)" selected/)?.[1];
    assert.deepEqual([await picked('?kind=letter'), await picked('?kind=field_report'), await picked('?kind=nonsense'), await picked('')], ['letter', 'field_report', 'quote', 'quote']);
    // No dead end: the form and the review page both lead back to the workspace.
    assert.match(await (await handlers.create(new Request(url))).text(), /<a href="\/owner\/">Back to your workspace<\/a>/);
    const form = new FormData();
    for (const [key, value] of Object.entries({ kind: 'invoice', title: 'Receptionist setup', recipient: 'Customer@Example.test', content: 'Setup and test calls as quoted.', f_client_name: 'Pat Rivera', f_client_company: 'Rivera Properties', f_paid: '250', f_payment: 'Check to Legacy AI LLC.' })) form.set(key, value);
    for (const [d, q, u, p] of [['Receptionist setup', '1', '', '640'], ['Test calls', '2', 'hr', '95'], ['', '', '', '']]) { form.append('item_description', d); form.append('item_detail', ''); form.append('item_qty', q); form.append('item_unit', u); form.append('item_unit_price', p); }
    const saved = await handlers.create(new Request(url, { method: 'POST', body: form, headers: { origin: 'https://legacyai.space' } }));
    assert.equal(saved.status, 303);
    assert.match(saved.headers.get('location'), /\/api\/frontdesk\/document\?token=/);
    assert.match(await (await handlers.document(new Request(saved.headers.get('location')))).text(), /<a href="\/owner\/">Back to your workspace<\/a>/);
    const row = (await pg.query('SELECT kind,title,recipient,items,fields,status FROM legacy_owner_documents')).rows[0];
    assert.equal(row.kind, 'invoice'); assert.equal(row.status, 'draft'); assert.equal(row.recipient, 'customer@example.test');
    assert.equal(row.items.length, 2); assert.equal(row.items[1].unit, 'hr');
    assert.deepEqual(row.fields.client, { name: 'Pat Rivera', company: 'Rivera Properties' });
    assert.equal(row.fields.paid, '250');
    assert.equal(sent.length, 1, 'the owner addresses share one review email'); assert.deepEqual(sent[0].to, OWNER_ADDRESSES);
    assert.ok(sent.every(message => message.attachment?.url), 'with the draft PDF attached');
    const crossSite = await handlers.create(new Request(url, { method: 'POST', body: form, headers: { origin: 'https://evil.example' } }));
    assert.equal(crossSite.status, 403);
  } finally { await pg.close(); }
});

// Found by dogfooding on 2026-12-03: the form page asked browsers for no referrer,
// and a browser then posts that page's own form with "Origin: null", which the
// cross-site check refused. The owner could not save any document from the form.
test('the workspace form can be submitted by the browser that loaded it', async () => {
  const pg = new PGlite(); const db = drizzle(pg);
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async () => true, requireOwner: async () => ({ subject: 'owner' }) });
  const url = 'https://legacyai.space/api/owner/new-document';
  const form = title => { const f = new FormData(); for (const [key, value] of Object.entries({ kind: 'letter', title, content: 'Thank you for meeting with us on Tuesday.' })) f.set(key, value); return f; };
  try {
    const page = await handlers.create(new Request(url));
    // "no-referrer" is what makes a browser send "Origin: null" on this page's own form.
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    // A page already open under the old policy still posts "Origin: null"; the browser's
    // own Sec-Fetch-Site header, which page script cannot set, says it is the same site.
    const sameSite = await handlers.create(new Request(url, { method: 'POST', body: form('Open tab'), headers: { origin: 'null', 'sec-fetch-site': 'same-origin' } }));
    assert.equal(sameSite.status, 303);
    assert.match(sameSite.headers.get('location'), /\/api\/frontdesk\/document\?token=/);
    // An opaque origin from anywhere else is still refused, with or without the hint.
    for (const headers of [{ origin: 'null' }, { origin: 'null', 'sec-fetch-site': 'cross-site' }, { origin: 'null', 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' }]) {
      assert.equal((await handlers.create(new Request(url, { method: 'POST', body: form('Refused'), headers }))).status, 403, JSON.stringify(headers));
    }
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1);
  } finally { await pg.close(); }
});

test('the workspace form refuses misplaced details, keeps one draft per form, and offers an email retry', async () => {
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  let failMail = true;
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => { if (failMail) throw new Error('mail down'); sent.push(value); }, requireOwner: async () => ({ subject: 'owner' }) });
  const url = 'https://legacyai.space/api/owner/new-document';
  const post = form => handlers.create(new Request(url, { method: 'POST', body: form, headers: { origin: 'https://legacyai.space' } }));
  try {
    const page = await (await handlers.create(new Request(url))).text();
    const key = page.match(/name="form_key" value="([0-9a-f-]{36})"/)?.[1];
    assert.ok(key, 'each served form carries its own key');
    const letter = new FormData();
    for (const [k, v] of Object.entries({ form_key: key, kind: 'letter', title: 'Thank you', content: 'Thank you for the visit.', f_terms: 'Net 7' })) letter.set(k, v);
    const refused = await post(letter);
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /Terms is not printed on a/);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 0);
    letter.delete('f_terms');
    const unsent = await post(letter);
    assert.equal(unsent.status, 400, 'a saved draft whose review email failed says so');
    const text = await unsent.text();
    assert.match(text, /review email did not reach/);
    assert.match(text, /Retry the review email/);
    assert.ok(text.includes(`value="${key}"`), 'the retry keeps the same form key');
    failMail = false;
    const retried = await post(letter);
    assert.equal(retried.status, 303);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM legacy_owner_documents')).rows[0].n, 1, 'the retry reuses the saved draft');
    assert.equal(sent.length, 1);
    const stored = (await pg.query('SELECT fields FROM legacy_owner_documents')).rows[0].fields;
    assert.equal(stored?.terms, undefined);
  } finally { await pg.close(); }
});

test('a failed claim sends nothing and marks no address, so a retry emails both', async () => {
 const pg = new PGlite(); const real = drizzle(pg); const sent = []; let appends = 0; let breakOnce = true;
 const text = query => (query?.queryChunks || []).map(chunk => Array.isArray(chunk?.value) ? chunk.value.join('') : '').join('');
 const db = new Proxy(real, { get: (target, prop) => prop === 'execute' ? async query => { if (/notified_to \|\|/.test(text(query)) && ++appends === 1 && breakOnce) { breakOnce = false; throw new Error('db hiccup'); } return target.execute(query); } : target[prop] });
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-claim', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step=>step.ai).ai.SWAIG.functions[0];
  const draft = { call_id: 'call-claim', arguments: { kind: 'letter', title: 'Claim test', content: 'Hello.', recipient: 'customer@example.test' } };
  assert.match((await (await handlers.owner(req(draft, tool.web_hook_url, false))).json()).response, /email is incomplete/);
  assert.equal(sent.length, 0);
  assert.deepEqual([...(await pg.query('SELECT notified_to FROM legacy_owner_documents')).rows[0].notified_to], []);
  assert.match((await (await handlers.owner(req(draft, tool.web_hook_url, false))).json()).response, /review link was emailed/);
  assert.deepEqual(sent[0].to, OWNER_ADDRESSES);
 } finally { await pg.close(); }
});

// Rigid rule 3 (2026-12-03): the review page approves a Board memo to the person he named, once analysed.
test('the review page sends an analysed Board memo to the named person and refuses one with no recipient', async () => {
 const pg = new PGlite(); const db = drizzle(pg); const sent = [];
 const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value), generateBoard: async () => 'Recommendation: hire part-time first.' });
 try {
  const verified = await (await handlers.owner(req({ call: { call_id: 'call-memo', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
  const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
  const save = async (title, recipient) => {
   const before = sent.length;
   await handlers.owner(req({ call_id: 'call-memo', arguments: { kind: 'board_request', title, content: 'Should I hire a second technician?', recipient } }, tool.web_hook_url, false));
   return sent[before].body.match(/https:\/\/legacyai\.space\/api\/frontdesk\/document\?token=\S+/)[0];
  };
  const form = (action, version, content) => { const f = new FormData(); f.set('action', action); f.set('version', String(version)); f.set('title', 'Hiring'); if (content) f.set('content', content); return f; };
  const link = await save('Hiring', 'sam@partner.test');
  assert.match((await (await handlers.document(new Request(link))).text()), /Approve and email the memo<\/button>/);
  const early = await handlers.document(new Request(link, { method: 'POST', body: form('approve', 1, 'Should I hire a second technician?') }));
  assert.equal(early.status, 400); assert.match((await early.json()).error, /only once its Board analysis is in it/);
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form('board', 1) }))).status, 303);
  const memo = (await pg.query("SELECT content FROM legacy_owner_documents WHERE title='Hiring'")).rows[0].content;
  assert.equal((await handlers.document(new Request(link, { method: 'POST', body: form('approve', 2, memo) }))).status, 303);
  const out = sent.find(m => m.to === 'sam@partner.test');
  assert.ok(out); assert.match(out.subject, /^Board memo from Legacy AI/); assert.doesNotMatch(out.body, /Sign off/);
  const lone = await save('Hiring alone', '');
  await handlers.document(new Request(lone, { method: 'POST', body: (() => { const f = form('board', 1); f.set('title', 'Hiring alone'); return f; })() }));
  const content = (await pg.query("SELECT content FROM legacy_owner_documents WHERE title='Hiring alone'")).rows[0].content;
  const refused = await handlers.document(new Request(lone, { method: 'POST', body: (() => { const f = form('approve', 2, content); f.set('title', 'Hiring alone'); return f; })() }));
  assert.equal(refused.status, 400); assert.match((await refused.json()).error, /only to a person you name/);
 } finally { await pg.close(); }
});

test('a phone dictation that sends empty detail fields saves, as it did on the live line 2026-12-24', async () => {
  // The owner call at 12:54 AM Dec 24 sent fields with until: "" three times and was refused
  // ("Use a date like 2026-12-31") before it saved without them. An empty field means "not said".
  const pg = new PGlite(); const db = drizzle(pg); const sent = [];
  const handlers = createOwnerDocumentHandler({ getDb: () => db, env, mail: async value => sent.push(value) });
  try {
    const verified = await (await handlers.owner(req({ call: { call_id: 'call-blank', from: '+18123405761' }, vars: { prompt_value: '123456' } }))).json();
    const tool = verified.sections.main.find(step => step.ai).ai.SWAIG.functions[0];
    const items = [{ description: 'All prior work', qty: 1, unit_price: 500 }];
    const blank = { call_id: 'call-blank', arguments: { kind: 'invoice', title: 'January 2027 invoice', content: 'Hey, Dave. This is your invoice for January 2027.', items,
      fields: { client: { name: 'Dave', company: '', address: [] }, subject: '', until: '', pricing: '', billing: '', revises: '', terms: [], tax: '' } } };
    const saved = await handlers.owner(req(blank, tool.web_hook_url, false));
    assert.equal(saved.status, 200);
    assert.match((await saved.json()).response, /saved/);
    const [row] = (await pg.query('SELECT fields FROM legacy_owner_documents')).rows;
    assert.deepEqual(row.fields, { client: { name: 'Dave' } }, 'only what he said is kept');
    // A real date that is not in the stored form is still refused with the reason.
    const wrong = await handlers.owner(req({ call_id: 'call-blank', arguments: { kind: 'quote', title: 'Quote', content: 'Quote.', items, fields: { until: 'January 2027' } } }, tool.web_hook_url, false));
    assert.equal(wrong.status, 400);
    assert.match((await wrong.json()).response, /Use a date like 2026-12-31/);
  } finally { await pg.close(); }
});
