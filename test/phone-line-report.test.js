import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhoneLineHandler, readPhoneLine, phoneLineText, redact } from '../lib/phone-line-report.js';

const env = { SIGNALWIRE_SPACE_HOST: 'legacyai.signalwire.com', SIGNALWIRE_PROJECT_ID: 'proj-1', SIGNALWIRE_API_TOKEN: 'PTsecret' };
const now = () => new Date('2026-12-20T18:30:00Z');
// Made-up sign-ins inside addresses, the kind SignalWire settings can hold; built at run time
// so the file holds no address with a password in it.
const signedIn = (user, word, rest) => `https://${[user, word].join(':')}@${rest}`;
function signalwire({ status = 200 } = {}) {
  const asked = [];
  const fetcher = async (url, init) => {
    asked.push({ url: String(url), auth: init.headers.Authorization });
    if (status !== 200) return new Response('Unauthorized', { status });
    const path = new URL(url).pathname;
    if (path === '/api/relay/rest/phone_numbers') return Response.json({ data: [{ number: '+18124123454', name: 'Legacy main', call_handler: 'relay_script', call_relay_script_url: signedIn('darla', 'hunter2', 'legacyai.space/api/receptionist-swml?password=hunter2&mode=voice'), call_receive_mode: 'voice', call_fallback_url: null }] });
    if (path === '/api/fabric/resources') return Response.json({ data: [{ id: 'res-1', type: 'ai_agent', display_name: 'Darla dashboard script', updated_at: '2026-11-30T10:00:00Z', ai_agent: { prompt: { text: 'You are the Legacy Solutions SI receptionist.' }, SWAIG: { functions: [{ function: 'transfer', web_hook_url: signedIn('user', 'pw', 'legacyai.space/x'), web_hook_auth_password: 'pw' }] } } }] });
    if (path === '/api/voice/logs') return Response.json({ data: [{ created_at: '2026-12-19T15:00:00Z', direction: 'inbound', from: '+13175550100', to: '+18124123454', status: 'completed', duration: 74, type: 'relay_call' }] });
    return new Response('nope', { status: 404 });
  };
  return { fetcher, asked };
}

test('the phone line is read through the server\'s project token, read only, with every password hidden', async () => {
  const { fetcher, asked } = signalwire();
  const report = await readPhoneLine({ env, fetcher, now });
  assert.deepEqual(asked.map(a => new URL(a.url).pathname), ['/api/relay/rest/phone_numbers', '/api/fabric/resources', '/api/voice/logs']);
  assert.ok(asked.every(a => a.auth === `Basic ${Buffer.from('proj-1:PTsecret').toString('base64')}`));
  assert.equal(report.line.handler, 'relay_script');
  assert.equal(report.calls[0].seconds, 74);
  const text = phoneLineText(report);
  assert.match(text, /Handler: relay_script · number name: Legacy main/);
  assert.match(text, /call_relay_script_url: https:\/\/\(hidden\)@legacyai\.space\/api\/receptionist-swml\?password=\(hidden\)&mode=voice/);
  assert.match(text, /Darla dashboard script · ai_agent · res-1/);
  assert.match(text, /You are the Legacy Solutions SI receptionist\./);
  assert.match(text, /2026-12-19T15:00:00Z · inbound · \+13175550100 to \+18124123454 · completed · 74s/);
  assert.doesNotMatch(text, /hunter2|"pw"|:pw@|PTsecret/, 'no password or token appears');
  assert.match(text, /Read only: nothing on SignalWire was changed\./);
});

test('showing the line sends nothing; emailing it goes only to the owner', async () => {
  const sent = [];
  const handler = createPhoneLineHandler({ requireOwner: async () => ({}), mail: async message => { sent.push(message); return true; }, env, fetcher: signalwire().fetcher, now });
  const shown = await handler(new Request('https://legacyai.space/api/owner/phone-line'));
  assert.equal(shown.status, 200);
  assert.equal(sent.length, 0);
  const mailed = await (await handler(new Request('https://legacyai.space/api/owner/phone-line', { method: 'POST', body: '{}' }))).json();
  assert.equal(mailed.sent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, undefined, 'no address is named, so the mailer uses the owner\'s own');
  assert.match(sent[0].subject, /Phone line setup for \+18124123454/);
  const denied = createPhoneLineHandler({ requireOwner: async () => { throw Object.assign(new Error('Sign in to the owner workspace.'), { status: 401 }); }, mail: async () => true, env, fetcher: signalwire().fetcher });
  assert.equal((await denied(new Request('https://legacyai.space/api/owner/phone-line'))).status, 401);
});

test('missing credentials and a refused token are said plainly', async () => {
  const missing = await readPhoneLine({ env: { SIGNALWIRE_SPACE_HOST: 'x.signalwire.com' }, fetcher: async () => { throw new Error('must not call'); }, now });
  assert.match(phoneLineText(missing), /no SignalWire credentials.*Missing: SIGNALWIRE_PROJECT_ID, SIGNALWIRE_API_TOKEN\./);
  const refused = await readPhoneLine({ env, fetcher: signalwire({ status: 401 }).fetcher, now });
  assert.match(phoneLineText(refused), /SignalWire refused the server's token here \(401\)\. The token may lack the Calling scope\./);
});

test('redact hides secret fields and URL credentials but keeps ordinary settings', () => {
  assert.deepEqual(redact({ api_key: 'k', max_tokens: 400, url: signedIn('a', 'b', 'h/p?token=t&x=1'), nested: { password: 'p', name: 'n' } }),
    { api_key: '(hidden)', max_tokens: 400, url: 'https://(hidden)@h/p?token=(hidden)&x=1', nested: { password: '(hidden)', name: 'n' } });
});
