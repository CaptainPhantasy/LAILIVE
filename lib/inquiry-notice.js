import { noticeAddresses } from './site-facts.js';
import { serviceById } from './concierge/contracts.js';

// Tells the owner about each inquiry the website has just saved, so a new customer reaches
// him from the website alone. The visitor's words are carried as they were typed.
export function createInquiryNotice({ mail, env = process.env, log = entry => console.info(JSON.stringify(entry)) }) {
  return async inquiry => {
    const name = String(inquiry.name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120);
    const services = (inquiry.serviceIds || []).map(id => serviceById.get(id)?.name).filter(Boolean);
    const message = { subject: `Website inquiry: ${name}`, body: [`${name} <${inquiry.email}>${inquiry.company ? `, ${inquiry.company}` : ''} sent this from your website:`, '', inquiry.message, ...(services.length ? ['', 'Services they picked:', ...services.map(service => `- ${service}`)] : []), '', `Reply to them at ${inquiry.email}.`].join('\n') };
    const results = await Promise.allSettled(noticeAddresses(env).map(async to => mail({ to, ...message })));
    const told = results.some(result => result.status === 'fulfilled' && result.value !== false);
    if (!told) log({ event: 'inquiry_notice_failed', inquiry: inquiry.id });
    return told;
  };
}
