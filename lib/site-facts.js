import catalog from './concierge/catalog-data.js';

// What this website says about its own company. It is written here and nowhere else: the
// website reads no company record from another system.
export const SITE = Object.freeze({
  name: 'Legacy AI',
  domain: 'legacyai.space',
  color: '#244337',
  phone: '812-412-3454',
  trade: 'technology partner for owner-operated businesses',
  area: Object.freeze(['Indiana']),
  pricingNote: 'Custom websites start around $3,500, and the client owns the site outright after handoff. Ongoing services and management are quoted separately. Scope, price and timeline are agreed in writing before work begins. Service trades, advertising exchanges and combined arrangements are welcome. Step one is a free 30-minute call about what is broken.',
});
// Who is told when a visitor books, or leaves a message in the chat. SITE_NOTICE_EMAILS
// (comma separated) replaces the list.
export const NOTICE_ADDRESSES = Object.freeze(['douglas@legacyai.space', 'douglastalley1977@gmail.com']);
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function noticeAddresses(env = process.env) {
  const named = String(env.SITE_NOTICE_EMAILS || '').split(',').map(value => value.trim()).filter(value => ADDRESS.test(value));
  return named.length ? [...new Set(named)] : [...NOTICE_ADDRESSES];
}

// The hours people are told, when SITE_HOURS states them (for example "Monday-Friday 8am-5pm").
// Without it the page offers the booking engine's own window and states no hours.
export const siteHours = (env = process.env) => String(env.SITE_HOURS || '').trim().slice(0, 120);
export const siteOfferings = () => catalog.services.map(service => `${service.name}: ${service.description}`);
