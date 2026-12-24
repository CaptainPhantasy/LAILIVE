import { createAppGateway } from './gateway.js';
import { ownDeployment } from './brand.js';

// Checks the outside services a client depends on, so the operator hears about a
// failure before a caller or customer does. Each check is read-only and runs only
// when its credentials are configured; a check the credentials are not allowed to
// make is reported as skipped, never as an outage.
const HOSTINGER_MAIL_API = 'https://api.mail.hostinger.com/api/v1';
const DEFAULT_PUBLIC_NUMBER = '+18124123454';
const TIMEOUT_MS = 10000;

const short = value => String(value || '').replace(/\s+/g, ' ').slice(0, 200);
const skipped = (target, detail) => ({ kind: 'service', target, ok: true, skipped: true, detail });
const result = (target, ok, detail) => ({ kind: 'service', target, ok, detail: short(detail) });
const denied = status => status === 401 || status === 403;

// One quiet retry absorbs a provider's momentary blip (the mail API answered 503
// once on 2026-12-02 and recovered on the next read), so an hourly check does
// not page the owner for a single dropped request.
async function twice(attempt, wait) {
  const first = await attempt();
  if (first.ok || first.skipped) return first;
  await wait();
  return attempt();
}

export function createServiceChecks({ env = process.env, fetcher = fetch, credits, wait = () => new Promise(resolve => setTimeout(resolve, 2000)) } = {}) {
  const get = (url, headers) => fetcher(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });

  async function email() {
    const target = 'Email sending (Resend)';
    if (!env.RESEND_API_KEY) return skipped(target, 'Resend is not configured; mail goes through the fallback.');
    const domain = (String(env.RESEND_FROM || '').match(/@([^>\s]+)/)?.[1] || (ownDeployment(env) ? 'legacyai.space' : '')).toLowerCase();
    if (!domain) return result(target, false, 'No sending address is set for this company (RESEND_FROM), so no email can go out.');
    try {
      const response = await get('https://api.resend.com/domains', { Authorization: `Bearer ${env.RESEND_API_KEY}` });
      if (denied(response.status)) return skipped(target, 'The Resend key can send but cannot read domain status.');
      if (!response.ok) return result(target, false, `Resend answered ${response.status}.`);
      const found = ((await response.json())?.data || []).find(row => String(row?.name || '').toLowerCase() === domain);
      if (!found) return result(target, false, `${domain} is not on the Resend account, so mail from it will be refused.`);
      if (found.status === 'verified') return result(target, true, `${domain} verified`);
      // A domain is "partially verified" when sending works but receiving (which
      // this product does not use Resend for) or a spare sending record is still
      // pending, so the sending records decide, not the domain's overall status.
      if (['partially_verified', 'partially_failed'].includes(found.status) && found.id) {
        const detail = await get(`https://api.resend.com/domains/${encodeURIComponent(found.id)}`, { Authorization: `Bearer ${env.RESEND_API_KEY}` });
        if (detail.ok) {
          const records = (await detail.json())?.records || [];
          const sending = kind => records.some(row => row?.record === kind && row?.status === 'verified');
          if (sending('DKIM') && sending('SPF')) return result(target, true, `${domain} verified for sending (${found.status} overall)`);
        }
      }
      return result(target, false, `${domain} is ${found.status}, so mail from it may be refused.`);
    } catch (error) { return result(target, false, `Resend could not be reached: ${error?.message || 'error'}`); }
  }

  async function phone() {
    const number = env.FRONTDESK_PUBLIC_NUMBER || (ownDeployment(env) ? DEFAULT_PUBLIC_NUMBER : '');
    if (!number) return skipped('Phone line (SignalWire)', 'No business number is set up here yet.');
    const target = `Phone line ${number} (SignalWire)`;
    const host = env.SIGNALWIRE_SPACE_HOST, project = env.SIGNALWIRE_PROJECT_ID, token = env.SIGNALWIRE_API_TOKEN;
    if (!host || !project || !token) return skipped(target, 'SignalWire credentials are not configured here.');
    try {
      const url = `https://${host}/api/relay/rest/phone_numbers?filter_number=${encodeURIComponent(number)}`;
      const response = await get(url, { Authorization: `Basic ${Buffer.from(`${project}:${token}`).toString('base64')}` });
      if (denied(response.status)) return skipped(target, 'The SignalWire token is not allowed to read numbers.');
      if (!response.ok) return result(target, false, `SignalWire answered ${response.status}.`);
      const digits = value => String(value || '').replace(/\D/g, '');
      const row = ((await response.json())?.data || []).find(entry => digits(entry?.number) === digits(number));
      if (!row) return result(target, false, `${number} is no longer on the SignalWire project, so calls to it will fail.`);
      return result(target, Boolean(row.call_handler), row.call_handler ? `answering with ${row.call_handler}` : `${number} has no call handler, so calls go unanswered.`);
    } catch (error) { return result(target, false, `SignalWire could not be reached: ${error?.message || 'error'}`); }
  }

  async function ai() {
    const target = 'AI credits (Vercel AI Gateway)';
    if (!credits && !env.VERCEL && !env.AI_GATEWAY_API_KEY) return skipped(target, 'No AI Gateway credential here.');
    const floor = Number(env.MONITOR_MIN_AI_CREDITS || 5);
    try {
      const read = credits || (() => createAppGateway(env).getCredits());
      const balance = Number((await read())?.balance);
      if (!Number.isFinite(balance)) return skipped(target, 'The Gateway did not report a balance.');
      return result(target, balance >= floor, balance >= floor ? `$${balance.toFixed(2)} left` : `Only $${balance.toFixed(2)} of AI credit left; email answers, briefs and the Board stop when it runs out.`);
    } catch (error) {
      const status = Number(error?.statusCode || error?.status);
      if (denied(status)) return skipped(target, 'This deployment cannot read the Gateway balance.');
      return result(target, false, `The AI Gateway could not be reached: ${error?.message || 'error'}`);
    }
  }

  async function intake() {
    const target = 'Owner email intake (Hostinger mailbox)';
    const mailbox = env.OWNER_INTAKE_MAILBOX_ID;
    if (!env.HOSTINGER_MAIL_API_TOKEN || !mailbox) return skipped(target, 'The intake mailbox is not configured.');
    try {
      const response = await get(`${HOSTINGER_MAIL_API}/mailboxes/${encodeURIComponent(mailbox)}/folders/INBOX/messages?perPage=1&page=1&sort=-uid`, { Authorization: `Bearer ${env.HOSTINGER_MAIL_API_TOKEN}` });
      if (denied(response.status)) return skipped(target, 'The mailbox token is not allowed to list messages here.');
      return result(target, response.ok, response.ok ? 'mailbox readable' : `The mail API answered ${response.status}, so emails to Darla are waiting.`);
    } catch (error) { return result(target, false, `The mail API could not be reached: ${error?.message || 'error'}`); }
  }

  return async function run() {
    return Promise.all([email, phone, ai, intake].map(check => twice(check, wait)));
  };
}
