import { quotedHistoryStart } from './owner-reply.js';
import { OWNER_ADDRESSES } from './frontdesk.js';

// The one gate that decides whether Douglas's email sends a document to a
// customer. No word lists that try to understand him: his email is reduced
// to its remainder by a fixed grammar, and the remainder must EQUAL a fixed
// approval (a reply to a review notice) or match ONE plain send sentence (a
// new request). Anything else, however harmless it looks, holds the document
// and he is told in one line what to reply. A false hold costs him one
// APPROVE; a false send puts a wrong document in a customer's inbox.
//
//   1. Quoted history is removed only when nothing he typed follows it. Text
//      below or between quoted lines (bottom-posting, inline replies) is his
//      and makes the email not a plain approval or send.
//   2. At the very start: a greeting to Darla, and courtesy words that are
//      followed by punctuation ("Ok, ", "Thanks. ").
//   3. At the very end: a sign-off line, his own name or signature lines, and
//      the exact known mail-app footers. Nothing else is a footer.
//   4. Approval: the remainder equals one entry of APPROVALS, or one of the
//      kind forms ("approve the invoice") naming the draft's own kind.
//   5. Direct send: the remainder is one plain send sentence (see
//      sendRequested) naming this document's kind and customer.

// ---- 1. Quoted history -----------------------------------------------------

const SPACES = /[\u00a0\u2007\u2009\u202f]/g;
const tidyLine = line => String(line ?? '').replace(SPACES, ' ').trim();
const HEADER_FIELD = /^(?:sent|date|to|cc|subject):\s/i;
// Outlook's "From: ... / Sent: ... / To: ... / Subject: ..." block: a From:
// line with at least one more header field right under it.
const fromBlockAt = (lines, i) => /^from:\s/i.test(lines[i] || '') && lines.slice(i + 1, i + 5).some(line => HEADER_FIELD.test(line));
const dividerAt = (lines, i) => {
  const value = lines[i] || '';
  if (/^-{2,}\s*original message\s*-{2,}$/i.test(value)) return true;
  if (fromBlockAt(lines, i)) return true;
  // The rule Outlook draws above its From: block.
  if (/^_{5,}$/.test(value)) { let j = i + 1; while (j < lines.length && !lines[j]) j++; return fromBlockAt(lines, j); }
  return false;
};
// "On <date> <name> wrote:", on one line or wrapped by Gmail onto two.
// (quotedHistoryStart also takes a lone "From:" line as history; here only an
// "On ..." line can open an attribution, and From: needs its header block.)
const attributionAt = (lines, i) => /^on\s/i.test(lines[i]) && quotedHistoryStart([lines[i], lines[i + 1] ?? '']) === 0 ? (/\swrote:$/i.test(lines[i]) ? 1 : 2) : 0;

// His own lines, or null when he wrote anything below or between quoted
// history (then the email is not a plain approval or send).
export function ownLines(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(tidyLine);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    // A forwarded or "Original Message" block carries the earlier email
    // unquoted below it, by design: everything from here on is history.
    if (dividerAt(lines, i)) return lines.slice(0, i).filter(Boolean);
    const span = line.startsWith('>') ? 0 : attributionAt(lines, i);
    if (!line.startsWith('>') && !span) continue;
    // Quoted lines or an attribution: only blank or quoted lines may follow.
    const after = lines.slice(i + span);
    if (after.some(rest => rest && !rest.startsWith('>'))) return null;
    return lines.slice(0, i).filter(Boolean);
  }
  return lines.filter(Boolean);
}

// ---- 3. The very end: sign-off, his name and signature, app footers ------

const flat = value => tidyLine(value).toLowerCase().replace(/[‘’`]/g, "'");
// "Sent from my <device>": only device and carrier words, so "Sent from my
// phone with the old price" is his own sentence, not a footer.
const DEVICE_WORDS = new Set(['iphone', 'ipad', 'ipod', 'android', 'phone', 'mobile', 'device', 'smartphone', 'tablet', 'galaxy', 'samsung', 'pixel', 'google', 'motorola', 'moto', 'oneplus', 'blackberry', 'lg', 'nokia', 'sony', 'verizon', 't-mobile', 'at&t', 'sprint', 'cricket', 'wireless', '4g', '5g', 'lte', 'note', 'fold', 'flip', 'pro', 'max', 'plus', 'mini', 'ultra', 'fe', 'se', 'air', 'watch', 'apple']);
const sentFromMy = value => {
  const match = /^sent from my (.+)$/.exec(value);
  if (!match) return false;
  const words = match[1].replace(/,/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && words.every(word => DEVICE_WORDS.has(word) || /^[a-z]?\d{1,2}[a-z]?$/.test(word));
};
const FOOTERS = [
  /^sent from yahoo mail (?:for|on) (?:iphone|ipad|android)$/,
  /^sent from mail for windows(?: 1[01])?$/,
  /^sent from outlook for (?:ios|android)$/,
  /^get outlook for (?:ios|android|mac)(?:\s*<https:\/\/aka\.ms\/[a-z0-9]+>)?$/,
  /^sent via (?:verizon|t-mobile|at&t|samsung|superhuman)$/,
  /^sent (?:from|via) (?:the )?samsung galaxy smartphone$/,
  /^sent via the samsung galaxy [a-z0-9]{1,6}(?: (?:ultra|plus|fe))?(?: 5g)?, an at&t (?:5g|4g lte) smartphone$/,
];
export const footerLine = line => {
  const value = flat(line).replace(/[.!]+$/, '');
  return sentFromMy(value) || FOOTERS.some(pattern => pattern.test(value));
};
// His own name, and his signature lines exactly as he writes them. Another
// client adds theirs in OWNER_SIGNATURE_LINES (separated by ";").
const OWN_NAMES = ['douglas', 'doug', 'douglas talley', 'doug talley', 'dt', 'd'];
const OWN_LINES = ['legacy ai', 'legacy ai llc', "floyd's labs", 'floyds labs', 'precision sewer & drain inspections', 'precision sewer and drain inspections'];
const OWN_PHONES = ['8123405761', '8124123454'];
const OWN_SITES = ['legacyai.space', 'floydslabs.com'];
const ownPart = part => {
  const value = flat(part).replace(/[.,]+$/, '');
  if (OWN_NAMES.includes(value.replace(/^[-–—~]+\s*/, ''))) return true;
  const extra = String(process.env.OWNER_SIGNATURE_LINES || '').split(';').map(flat).filter(Boolean);
  if (OWN_LINES.includes(value) || extra.includes(value)) return true;
  const phone = /^(?:(?:cell|mobile|office|phone|tel|m|o|p|c)\s*[:.]?\s*)?(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})$/.exec(value);
  if (phone) return OWN_PHONES.includes(phone[1].replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''));
  const bare = value.replace(/^(?:email|e-mail|web)\s*[:.]?\s*/, '');
  if (bare.includes('@')) return OWNER_ADDRESSES.includes(bare);
  return OWN_SITES.some(site => new RegExp(`^(?:https?://)?(?:www\\.)?${site.replace(/\./g, '\\.')}/?$`).test(bare));
};
const signatureLine = line => {
  const value = flat(line);
  if (/^[-–—_]{2,}$/.test(value)) return true; // the "--" above a signature
  const parts = value.split(/\s+[|·•]\s+/).filter(Boolean);
  return parts.length > 0 && parts.every(ownPart);
};
const SIGN_OFF = /^(?:thanks|thank you|thx|cheers|best|regards|best regards|kind regards|warm regards|many thanks|thanks again|thanks so much|thank you so much|thanks a lot)(?:,?\s+(?:darla|doug|douglas|douglas talley))?[.,!]*$/;
const signOffLine = line => SIGN_OFF.test(flat(line));

// ---- 2. The very start, and the remainder --------------------------------

const COURTESY = String.raw`(?:thanks|thank you|thx|ok|okay|good|great|fine|perfect|sounds good|yes|yep|yeah)`;
const GREETING = /^(?:(?:hi|hey|hello)\s+)?darla\b\s*[,.!:;\-–—]*\s*/;
const LEADING_COURTESY = new RegExp(String.raw`^${COURTESY}(?:,?\s+darla)?\s*[,.!:;\-–—]+\s*`);
const TRAILING_THANKS = /[\s,;\-–—]*(?:\.\s*)?\b(?:thanks|thank you|thx)(?:,?\s+darla)?[.!]*$/;
const TRAILING_NAME = /[\s,;\-–—]+(?:doug|douglas|douglas talley|dt)[.!]*$/;

// His email reduced to the words that carry an instruction, lowercased, or
// null when he wrote below or between quoted history.
export function remainder(text, { subject } = {}) {
  let lines = ownLines(text);
  if (lines === null) return null;
  while (lines.length > 1 && (footerLine(lines.at(-1)) || signatureLine(lines.at(-1)) || signOffLine(lines.at(-1)))) lines = lines.slice(0, -1);
  // A subject is his words too, unless it is empty or names only the kind.
  const topic = flat(subject).replace(/^(?:(?:re|fwd?|fw)\s*:\s*)+/, '').replace(/[.!]+$/, '');
  if (topic && !['(no subject)', 'invoice', 'quote', 'estimate'].includes(topic)) lines = [topic, ...lines];
  let rest = lines.map(flat).join(' ').replace(/\s+/g, ' ').trim();
  for (let before; before !== rest;) {
    before = rest;
    for (const pattern of [GREETING, LEADING_COURTESY]) {
      const next = rest.replace(pattern, '');
      if (next && next !== rest) rest = next;
    }
    for (const pattern of [TRAILING_THANKS, TRAILING_NAME]) {
      const next = rest.replace(pattern, '').trim();
      if (next && next !== rest) rest = next;
    }
  }
  return rest;
}

// ---- 4. Approval -----------------------------------------------------------

// Every approval past reviews required (findings/pr56.md and the tests),
// each an exact remainder. Apostrophes are dropped and commas, semicolons,
// colons, dashes and full stops between words count as one space, so "Yes,
// correct. Send it." is "correct send it" once the leading "Yes," is gone.
const APPROVALS = new Set([
  'approve', 'approved', 'yes', 'yes please', 'yep', 'yeah', 'yup', 'ok', 'okay', 'sure', 'lgtm', 'approve it', 'approve this', 'approved please send it', 'approve looks good', 'approved looks good', 'yes approved', 'approve and send', 'approve and send it',
  'send', 'send it', 'send it now', 'send it today', 'send it right now', 'send it right now please', 'send it out', 'send it over', 'send this', 'send this out', 'send that', 'send that to the customer', 'send it to the customer', 'send it to customer', 'send it out to the customer', 'send it to her', 'send it to him', 'send it to them', 'send to customer', 'send to the customer', 'please send it', 'please send it to the customer',
  'yes send it', 'yep send it', 'yes send it now', 'yes send it today', 'yes send it right now', 'yes send it right now please', 'yes please send it', 'yes please send it to the customer', 'yes go ahead', 'yes go ahead and send it',
  'ok send it', 'ok send it now', 'ok go ahead', 'ok right send it', 'right send it', 'correct send it', 'yes correct send it',
  'go ahead', 'go ahead and send', 'go ahead and send it', 'go ahead and send it out', 'go ahead and send it now', 'go ahead and send it to the customer', 'go for it', 'do it', 'ship it', 'good to go', 'its good to go', 'it is good to go',
  'looks good', 'it looks good', 'that looks good', 'this looks good', 'all looks good', 'looks great', 'looks good send it', 'looks good send it out', 'looks right send it', 'sounds good', 'sounds good go ahead and send', 'sounds good send it', 'sounds good send it out', 'sounds good send it over',
  'ok to send', 'ok to send it', 'okay to send', 'okay to send it', 'fine to send it', 'good to send it', 'good to send it out', 'ok to send it to her', 'ok to send it to the customer',
  'thats correct', 'that is correct', 'thats right', 'that is right', 'yes thats right', 'yes that is right', 'all good',
]);
// Approvals that name the document: "approve the invoice", "send the quote
// to the customer". The kind named must be the draft's own.
const KIND_NAMES = String.raw`(?<kind>field report|invoice|bill|quote|estimate|letter|report|memo|document)`;
const KIND_FORMS = ['approve the K', 'approve this K', 'approve K', 'K approved', 'the K is approved', 'send the K', 'send K', 'send this K', 'send out the K', 'send the K out', 'send the K now', 'send the K to the customer', 'send the K to customer', 'send the K to her', 'send the K to him', 'send the K to them', 'yes send the K', 'go ahead and send the K', 'ok to send the K']
  .map(form => new RegExp(`^${form.replace('K', KIND_NAMES)}$`));
// "Send an invoice" on a quote draft names another document: he is told which
// document this is. On a draft of that same kind it may mean a new one, so
// it never approves.
const OTHER_FORMS = ['send a K', 'send an K', 'approve a K', 'approve an K'].map(form => new RegExp(`^${form.replace('K', KIND_NAMES)}$`));
const KIND_WORDS = { invoice: ['invoice', 'bill'], quote: ['quote', 'estimate'], letter: ['letter'], field_report: ['report', 'field report'], board_request: ['memo'] };
export const kindOfWord = word => Object.keys(KIND_WORDS).find(kind => KIND_WORDS[kind].includes(word)) || null;
const approvalForm = rest => rest.replace(/'/g, '').replace(/[.!]+$/, '').replace(/\s*(?:[,;:]|\.(?=\s)|\s[-–—]\s)\s*/g, ' ').replace(/\s+/g, ' ').trim();

// { approved, belowQuote, namedKind }: namedKind is set when the reply
// approves in so many words but names another kind of document.
export function approvalDecision(text, kind) {
  const rest = remainder(text);
  if (rest === null) return { approved: false, belowQuote: true };
  const form = approvalForm(rest);
  if (APPROVALS.has(form)) return { approved: true };
  for (const pattern of KIND_FORMS) {
    const match = pattern.exec(form);
    if (!match) continue;
    const named = match.groups.kind;
    if (named === 'document' || kind === undefined || kind === null || (KIND_WORDS[kind] || []).includes(named)) return { approved: true };
    return { approved: false, namedKind: kindOfWord(named) };
  }
  for (const pattern of OTHER_FORMS) {
    const named = pattern.exec(form)?.groups.kind;
    if (named && named !== 'document' && kind && !(KIND_WORDS[kind] || []).includes(named)) return { approved: false, namedKind: kindOfWord(named) };
  }
  return { approved: false };
}
export const isApproval = (text, kind) => approvalDecision(text, kind).approved;

// ---- 5. Direct send ----------------------------------------------------------

const escape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mailboxOf = value => {
  const raw = String(value || '');
  const match = /<([^<>\s]+)>/.exec(raw);
  const text = (match ? match[1] : raw).trim().toLowerCase();
  return /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(text) ? text : '';
};
// Whether a new request is ONE plain send sentence and nothing else:
//   (please |just )?(send|email) (it|this|the <kind>|the document)( off| out)?
//   ( to (<the customer's address>|<the customer's name>))?( now| today| asap| right now)?[.!]?
// for a quote or an invoice with a customer address.
export function sendRequested(emailText, recipient, facts = {}, { subject } = {}) {
  const to = mailboxOf(recipient);
  if (!to || !['invoice', 'quote'].includes(facts?.kind)) return false;
  // The address the reading found must be in what he wrote, even when the
  // sentence names the customer by name.
  if (!`${subject || ''}\n${emailText || ''}`.toLowerCase().includes(to)) return false;
  const rest = remainder(emailText, { subject });
  if (!rest) return false;
  const kinds = facts.kind === 'quote' ? 'quote|estimate' : 'invoice';
  const name = flat(facts?.fields?.client?.name || '').replace(/\s+/g, ' ');
  const who = [escape(to), ...(name ? [escape(name)] : [])].join('|');
  return new RegExp(`^(?:please |just )?(?:send|email) (?:it|this|the (?:${kinds})|the document)(?: off| out)?(?: to (?:${who}))?(?: now| today| asap| right now)?[.!]?$`).test(rest);
}
// Whether his email reads as a request to send this document (a send verb
// and the customer's address), so a hold can tell him how to send it.
export const sendAsked = (emailText, recipient) => {
  const to = mailboxOf(recipient);
  const text = String(emailText || '').toLowerCase();
  // "Send me a quote" asks for a draft for him, not a customer send.
  return Boolean(to) && text.includes(to) && /\b(?:send|email|e-mail|mail|forward)\b(?!\s+(?:me|us|myself|it to me|it back|this to me|that to me)\b)/.test(text);
};
