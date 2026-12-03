import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerMailer } from '../lib/assistant.js';

const recorder = (status = 200) => {
  const calls = [];
  return { calls, fetcher: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response('{}', { status: url.includes('resend') ? status : 200 }); } };
};
const base = { OWNER_NOTIFY_WEBHOOK_URL: 'https://hooks.example.test/zap' };

test('with a Resend key, one email goes to every listed owner address from darla@, with the PDF by URL', async () => {
  const { calls, fetcher } = recorder();
  const mail = createOwnerMailer({ env: { ...base, RESEND_API_KEY: 're_test' }, fetcher });
  await mail({ to: ['a@one.test', 'b@two.test'], subject: 'Draft', body: 'Hello', idempotencyKey: 'draft-notice:1', replyTo: 'darla@legacyai.space', attachment: { url: 'https://site.test/doc.pdf', filename: 'Quote.pdf' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.deepEqual(calls[0].body.to, ['a@one.test', 'b@two.test']);
  assert.match(calls[0].body.from, /darla@legacyai\.space/);
  assert.equal(calls[0].body.reply_to, 'darla@legacyai.space');
  assert.deepEqual(calls[0].body.attachments, [{ path: 'https://site.test/doc.pdf', filename: 'Quote.pdf' }]);
  assert.ok(calls[0].init.headers['Idempotency-Key']);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test');
});

test('a refused Resend send falls back to the webhook; without a key the webhook gets a joined To line', async () => {
  const refused = recorder(422);
  await createOwnerMailer({ env: { ...base, RESEND_API_KEY: 're_test' }, fetcher: refused.fetcher })({ to: 'a@one.test', subject: 'S', body: 'B' });
  assert.deepEqual(refused.calls.map(call => call.url), ['https://api.resend.com/emails', 'https://hooks.example.test/zap']);
  const plain = recorder();
  await createOwnerMailer({ env: base, fetcher: plain.fetcher })({ to: ['a@one.test', 'b@two.test'], subject: 'S', body: 'B' });
  assert.equal(plain.calls.length, 1);
  assert.equal(plain.calls[0].body.to, 'a@one.test, b@two.test');
});

test('a caller key keeps the idempotency key stable when links change, and a 409 counts as already sent', async () => {
  const first = recorder(); const second = recorder(409);
  const env = { ...base, RESEND_API_KEY: 're_test' };
  await createOwnerMailer({ env, fetcher: first.fetcher })({ to: 'a@one.test', subject: 'S', body: 'link ?exp=1', idempotencyKey: 'draft-notice:x:v1' });
  await createOwnerMailer({ env, fetcher: second.fetcher })({ to: 'a@one.test', subject: 'S', body: 'link ?exp=2', idempotencyKey: 'draft-notice:x:v1' });
  assert.equal(first.calls[0].init.headers['Idempotency-Key'], second.calls[0].init.headers['Idempotency-Key']);
  assert.equal(second.calls.length, 1, 'no webhook resend after a 409');
});

test('without a caller key no idempotency key is sent, and a send still in progress at Resend is not resent through Zapier', async () => {
  const env = { ...base, RESEND_API_KEY: 're_test' };
  const plain = recorder();
  await createOwnerMailer({ env, fetcher: plain.fetcher })({ to: 'a@one.test', subject: 'S', body: 'B' });
  assert.equal(plain.calls[0].init.headers['Idempotency-Key'], undefined);
  const calls = [];
  const busy = async (url, init) => { calls.push(url); return new Response(JSON.stringify({ name: 'concurrent_idempotent_requests' }), { status: 409 }); };
  await assert.rejects(createOwnerMailer({ env, fetcher: busy })({ to: 'a@one.test', subject: 'S', body: 'B', idempotencyKey: 'k' }), /still sending/);
  assert.deepEqual(calls, ['https://api.resend.com/emails']);
});

// A preview or development deployment emails only Douglas's own addresses.
test('a preview deployment refuses any recipient but the owner and sends nothing', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return Response.json({ id: 'x' }); };
  const mail = createOwnerMailer({ env: { VERCEL_ENV: 'preview', RESEND_API_KEY: 're_test_fixture' }, fetcher }); // steward:allow (fixture)
  await assert.rejects(mail({ to: 'jane@doe.test', subject: 'Invoice', body: 'x' }), /preview deployment emails only the owner/);
  await assert.rejects(mail({ to: ['douglas@legacyai.space', 'jane@doe.test'], subject: 'Invoice', body: 'x' }), /1 other recipient was refused/);
  assert.equal(calls.length, 0, 'nothing reached Resend');
  assert.equal(await mail({ to: ['douglas@legacyai.space', 'DouglasTalley1977@gmail.com'], subject: 'Copy', body: 'x' }), true);
  assert.deepEqual(calls[0].body.to, ['douglas@legacyai.space', 'DouglasTalley1977@gmail.com']);
  const prod = createOwnerMailer({ env: { VERCEL_ENV: 'production', RESEND_API_KEY: 're_test_fixture' }, fetcher }); // steward:allow (fixture)
  assert.equal(await prod({ to: 'jane@doe.test', subject: 'Invoice', body: 'x' }), true, 'production is unchanged');
});
