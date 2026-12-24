import { createHash } from 'node:crypto';

// The words and rules of customer texting, with no database and no network: which numbers
// can be texted, what a reply means, when a text may go out, and exactly what is said.
// lib/texting.js keeps the records and does the sending.

const TIME_ZONE = 'America/Indiana/Indianapolis';
// The hours customer texts go out, Indiana time. The owner picks them; these hold until then.
// They are a choice and not a law: the texts sent here are service texts a person agreed to.
// (Sales texts are another matter, and none are sent here: federal rules keep those to 8 AM to 9 PM.)
export const DEFAULT_HOURS = Object.freeze({ opens: 9, closes: 20 });
// Whole hours of one day, from 0 (midnight) to 24 (the midnight that ends it), or null.
export function textHours(value) {
  const { opens, closes } = value && typeof value === 'object' ? value : {};
  return Number.isInteger(opens) && Number.isInteger(closes) && opens >= 0 && opens < closes && closes <= 24 ? { opens, closes } : null;
}
export const hourLabel = hour => hour % 24 === 0 ? 'midnight' : hour === 12 ? 'noon' : `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;

// A US or Canadian number in the form the carrier takes (+18125550123), or '' when it is not
// one. An extension, a short number or another country's number is never guessed at.
export function textablePhone(value) {
  const text = String(value ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return '';
  const digits = text.replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits.length === 10 && !text.startsWith('+') ? digits : '';
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(ten) ? `+1${ten}` : '';
}

const STOP = new Set(['stop', 'stopall', 'stop all', 'unsubscribe', 'cancel', 'end', 'quit', 'revoke', 'opt out', 'optout', 'opt-out']);
const START = new Set(['start', 'unstop']);
const HELP = new Set(['help', 'info']);
// What an incoming text asks for: 'stop', 'start', 'help', or '' for an ordinary message.
// "Please stop texting me." counts as STOP: a person need not know the exact word.
export function textKeyword(body) {
  const text = String(body ?? '').toLowerCase().replace(/[’']/g, "'").replace(/[.!?,"]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (STOP.has(text)) return 'stop';
  if (START.has(text)) return 'start';
  if (HELP.has(text)) return 'help';
  if (/^(please )?(stop|quit) (texting|messaging|sending)( me)?( texts| messages)?( please)?$/.test(text)) return 'stop';
  if (/^(please )?(do not|don't|dont) (text|message) me( again| anymore)?( please)?$/.test(text)) return 'stop';
  if (/^(please )?(unsubscribe|remove|stop) me( please)?$/.test(text) || /^(please stop|stop please)$/.test(text)) return 'stop';
  return '';
}

const localHour = at => Number(new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, hour: 'numeric', hourCycle: 'h23' }).format(new Date(at)));
export const withinTextHours = (at, hours = DEFAULT_HOURS) => { const hour = localHour(at); return hour >= hours.opens && hour < hours.closes; };
// The first moment, now or later, that a text may go out.
export function nextTextTime(at, hours = DEFAULT_HOURS) {
  if (withinTextHours(at, hours)) return at;
  const quarter = 15 * 60000;
  let next = (Math.floor(at / quarter) + 1) * quarter;
  while (!withinTextHours(next, hours)) next += quarter;
  return next;
}

// One line of plain characters, so a name typed on a form can neither break a text into two
// nor switch it to the costly 70-character kind.
export const textLine = (value, max = 60) => String(value ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
  .replace(/[^\x20-\x7e]+/g, ' ').replace(/[\[\]\\^{}|~`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

// What a person agrees to, word for word. The version is made from the words themselves, so
// a changed sentence can never pass as one agreed to earlier.
export const consentWording = company => `Yes, text me about my appointment. I agree to receive appointment and service texts from ${company} at the number above. Message frequency varies. Message and data rates may apply. Reply STOP to stop or HELP for help. Agreeing is optional and is not a condition of booking or buying anything.`;
export const wordingVersion = wording => createHash('sha256').update(String(wording)).digest('hex').slice(0, 16);

const call = phone => phone ? ` Call ${textLine(phone, 24)}` : '';
export const TEXTS = {
  stopped: company => `${textLine(company)}: You are unsubscribed and will get no more texts from us. Reply START to get them again.`,
  restarted: company => `${textLine(company)}: You will get appointment and service texts again. Message frequency varies. Msg and data rates may apply. Reply HELP for help, STOP to stop.`,
  // START from a number that never agreed is not an agreement by itself.
  notStarted: company => `${textLine(company)}: You can text us and we will answer. To get appointment texts, tick the box when you book online. Reply STOP to stop.`,
  help: (company, phone) => `${textLine(company)} appointment and service texts.${phone ? `${call(phone)} for help.` : ''} Message frequency varies. Msg and data rates may apply. Reply STOP to stop.`,
  received: company => `${textLine(company)}: Thanks, your message was passed to the owner. No appointment is confirmed by this text. Reply STOP to stop texts.`,
  booked: (company, when, phone) => `${textLine(company)}: You're booked for ${textLine(when, 80)}.${phone ? ` To change it, call ${textLine(phone, 24)}.` : ''} Reply STOP to stop texts.`,
  onTheWay: (company, who, phone) => `${textLine(company)}: ${textLine(who, 40) || 'We'} ${textLine(who, 40) ? 'is' : 'are'} on the way to you now.${phone ? ` Questions? Call ${textLine(phone, 24)}.` : ''} Reply STOP to stop texts.`,
};

// Two switches, both off until they are set to true: the owner's own word that customer
// texts may go out, and that this company's own texting registration has been approved.
export const textingAllowed = (env = process.env) => env.FRONTDESK_CUSTOMER_SMS_ENABLED === 'true' && env.TEXTING_REGISTRATION_APPROVED === 'true';
// Whether this install asks people for permission to text them: from the moment it has its own
// texting number. The carriers look at that page before they approve a registration, so it does
// not wait for the switches above. Every company's install follows the same rule.
export const textingSignupShown = (env = process.env) => /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(String(env.FRONTDESK_SMS_FROM || '').trim());
// A number the way people write it: 812-555-0123.
export const readablePhone = value => { const phone = textablePhone(value); return phone ? `${phone.slice(2, 5)}-${phone.slice(5, 8)}-${phone.slice(8)}` : ''; };
