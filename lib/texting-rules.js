import { createHash } from 'node:crypto';

// The words and rules of customer texting, with no database and no network: which numbers
// can be texted, and exactly what a visitor agrees to.
// The website keeps the agreement (lib/text-consent.js) and sends no texts.

// The hours the texting terms name, Indiana time.
export const DEFAULT_HOURS = Object.freeze({ opens: 9, closes: 20 });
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

// Two switches, both off until they are set to true: Douglas's own word that texts may go
// out, and that the carriers have approved the registration. Only the missed-call demo sends.
export const textingAllowed = (env = process.env) => env.SITE_TEXTING_ENABLED === 'true' && env.TEXTING_REGISTRATION_APPROVED === 'true';
// Whether Book Online asks for permission to text: from the moment the website is given a
// texting number. The carriers look at that page before they approve a registration, so it
// does not wait for the switches above.
export const textingSignupShown = (env = process.env) => /^\+1[2-9]\d{2}[2-9]\d{6}$/.test(String(env.SITE_TEXT_NUMBER || '').trim());
