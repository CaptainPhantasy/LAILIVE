import { createHash } from 'node:crypto';

// The words and rules of customer texting, with no database and no network: which numbers
// can be texted, what a reply means, when a text may go out, and exactly what is said.
// The website keeps the agreement (lib/text-consent.js) and sends no texts.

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

// What a person agrees to, word for word. The version is made from the words themselves, so
// a changed sentence can never pass as one agreed to earlier.
export const consentWording = company => `Yes, text me about my appointment. I agree to receive appointment and service texts from ${company} at the number above. Message frequency varies. Message and data rates may apply. Reply STOP to stop or HELP for help. Agreeing is optional and is not a condition of booking or buying anything.`;
export const wordingVersion = wording => createHash('sha256').update(String(wording)).digest('hex').slice(0, 16);

// Two switches, both off until they are set to true: the owner's own word that customer
// texts may go out, and that this company's own texting registration has been approved.
export const textingAllowed = (env = process.env) => env.FRONTDESK_CUSTOMER_SMS_ENABLED === 'true' && env.TEXTING_REGISTRATION_APPROVED === 'true';
// Whether this install asks people for permission to text them: from the moment it has its own
// texting number. The carriers look at that page before they approve a registration, so it does
// not wait for the switches above. Every company's install follows the same rule.
export const textingSignupShown = (env = process.env) => /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(String(env.FRONTDESK_SMS_FROM || '').trim());
// A number the way people write it: 812-555-0123.
export const readablePhone = value => { const phone = textablePhone(value); return phone ? `${phone.slice(2, 5)}-${phone.slice(5, 8)}-${phone.slice(8)}` : ''; };
