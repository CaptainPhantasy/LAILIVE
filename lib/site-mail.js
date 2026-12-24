import { createHash } from 'node:crypto';
import { NOTICE_ADDRESSES, noticeAddresses } from './site-facts.js';
import { isPractice } from './practice.js';

// The website's own mail: a note to the owner when a visitor books or leaves a message.
// It can reach only the owner's addresses in site-facts.js, never a visitor. It goes
// through Resend when RESEND_API_KEY is set, and otherwise, or when Resend refuses it,
// through the OWNER_NOTIFY_WEBHOOK_URL webhook. The practice copy sends nothing.
export function createSiteMailer({ env = process.env, fetcher = fetch, log = entry => console.info(JSON.stringify(entry)) } = {}) {
  return async ({ to, subject, body }) => {
    if (isPractice(env)) { log({ event: 'practice_mail_not_sent' }); return true; }
    const allowed = new Set([...noticeAddresses(env), ...NOTICE_ADDRESSES].map(value => value.toLowerCase()));
    const recipients = (Array.isArray(to) ? to : [to]).map(value => String(value || '').trim()).filter(Boolean);
    if (!recipients.length || recipients.some(value => !allowed.has(value.toLowerCase()))) throw new Error('The website writes only to its owner.');
    const url = String(env.OWNER_NOTIFY_WEBHOOK_URL || '').trim(), webhook = /^https:\/\//i.test(url);
    if (env.RESEND_API_KEY) {
      const key = createHash('sha256').update(JSON.stringify([recipients, subject, body])).digest('hex').slice(0, 48);
      const response = await fetcher('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify({ from: env.SITE_MAIL_FROM || 'Legacy AI website <website@legacyai.space>', to: recipients, subject, text: body }), signal: AbortSignal.timeout(15000) });
      if (response.ok || response.status === 409) return true;
      if (!webhook) throw new Error(`Resend returned ${response.status}.`);
    }
    if (!webhook) throw new Error('No mail service is connected.');
    const response = await fetcher(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: recipients.join(', '), subject, body }), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`The mail webhook returned ${response.status}.`);
    return true;
  };
}
