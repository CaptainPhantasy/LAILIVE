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
//   1. Quoted history (after a divider, an attribution or ">") is removed
//      only when every line of it is in the email Darla sent him. Any other
//      line there is his (bottom-posting, inline replies, a correction typed
//      under Outlook's From: block) and makes the email not a plain approval
//      or send. Without her email, no history is removed.
//   2. At the very start: a greeting to Darla, and courtesy words that are
//      followed by punctuation ("Ok, ", "Thanks. ").
//   3. At the very end: a sign-off line, his own name or signature lines, and
//      the exact known mail-app footers. Nothing else is a footer.
//   4. Approval: the remainder equals one entry of APPROVALS, or one of the
//      kind forms ("approve the invoice") naming the draft's own kind.
//   5. Direct send: the remainder is one plain send sentence (see
//      sendRequested) naming this document's kind and customer.
//   6. Subject: a reply approves only when its subject is the subject of an
//      email Darla sent about that draft, give or take "Re:"/"Fwd:" markers,
//      spacing, case and words he removed. Any word he added holds it.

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
// A mail app's attribution about the email Darla sent, at any quote depth:
// iPhone Mail quotes its own "> On Dec 3, 2026, at 5:00 PM, Darla <...>
// wrote:", and a reply to a reply quotes Gmail's one as ">> On ...". The
// line, after its ">" marks, must be exactly "On", date words with a time
// and a date, Darla's name or address, and "wrote:", on one line or wrapped
// onto up to three. Returns how many lines it spans, or 0. Any other quoted
// line is still checked against her email.
const MONTH_OR_DATE = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{2,4})?|(?:19|20)\d{2})$/;
const darlaAddresses = () => [process.env.RESEND_FROM, process.env.OWNER_INTAKE_ADDRESS]
  .map(value => /<?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?\s*$/.exec(String(value || '').trim())?.[1]?.toLowerCase()).filter(Boolean);
// Her display name: "Darla", "Darla at Legacy AI", or the name in RESEND_FROM.
const darlaNames = () => ['darla', 'darla at legacy ai', /^\s*"?([^"<]+?)"?\s*</.exec(String(process.env.RESEND_FROM || ''))?.[1]?.trim().toLowerCase()].filter(Boolean);
const darlaSender = who => {
  const match = /^(?:"?([a-z][a-z.'’ -]{0,60}?)"?\s*)?(?:<\s*([^\s<>@]+@[^\s<>@]+)\s*>|([^\s<>@]+@[^\s<>@]+))?$/i.exec(who.trim());
  if (!match || !(match[1] || match[2] || match[3])) return false;
  const name = (match[1] || '').trim().toLowerCase(), address = (match[2] || match[3] || '').toLowerCase();
  if (address && !/^darla@/.test(address) && !darlaAddresses().includes(address)) return false;
  if (name && !darlaNames().includes(name.replace(/\s+/g, ' '))) return false;
  return Boolean(name || address);
};
const darlaAttributionLine = text => {
  const match = /^on\s+(.+?)\s+wrote:$/i.exec(text);
  if (!match) return false;
  const words = match[1].split(/\s+/);
  let n = 0;
  while (n < words.length && DATE_WORD.test(words[n].replace(/,+$/, '').toLowerCase())) n++;
  const date = words.slice(0, n).map(word => word.replace(/,+$/, '').toLowerCase());
  if (!date.some(word => /^\d{1,2}:\d{2}(?::\d{2})?$/.test(word)) || !date.some(word => MONTH_OR_DATE.test(word))) return false;
  return darlaSender(words.slice(n).join(' ').replace(/^,\s*/, ''));
};
const darlaAttributionAt = (lines, i) => {
  const unquote = line => String(line || '').replace(/^(?:>\s?)+/, '').trim();
  if (!/^on\s/i.test(unquote(lines[i]))) return 0;
  let text = '';
  for (let span = 1, j = i; span <= 3 && j < lines.length; span++, j++) {
    const part = unquote(lines[j]);
    if (!part) return 0;
    text = `${text}${text && !/<$/.test(text) ? ' ' : ''}${part}`.replace(/\s+/g, ' ');
    if (darlaAttributionLine(text)) return span;
    if (/\swrote:$/i.test(text)) return 0;
  }
  return 0;
};

// A line of Darla's notice that stands for its review link: the token in the
// link differs every time it is minted, so any review-page link matches it.
export const NOTICE_LINK = '\u0001review-link';
const REVIEW_LINK = /^https?:\/\/\S+\/api\/frontdesk\/document\?token=[\w.~%=-]+$/i;
const noticeKey = line => tidyLine(line).replace(/^(?:>\s?)+/, '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[‘’`]/g, "'");
// A divider's header block: "From:" and the fields under it, up to the first
// blank line. Each field must read as the header of Darla's email: From: her
// name or an address; Sent:/Date: only date words; Subject: one of her notice
// subjects; To:/Cc: addresses or his own name. Any other field is his words
// ("From: Doug / Subject: use 450 not 500"): { end, bad } names it.
const DATE_WORD = /^(?:\d[\d:/.,-]*|mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|am|pm|a\.m\.|p\.m\.|at|gmt|utc|est|edt|cst|cdt|mst|mdt|pst|pdt|\(gmt[+-]\d\d:\d\d\)|[+-]\d{4})$/;
const NOTICE_SUBJECT = /^(?:(?:re|fwd?|fw|aw)\s*:\s*)*(?:draft for approval|reply applied|not sent yet|not sent|not changed|check your draft|already sent|sent|check before resending)\b/;
const headerFieldOk = line => {
  const match = /^(from|sent|date|to|cc|subject):\s*(.*)$/i.exec(line);
  if (!match) return false;
  const field = match[1].toLowerCase(), value = flat(match[2]);
  if (field === 'from') return /@|\bdarla\b/.test(value);
  if (field === 'sent' || field === 'date') return value.split(/[\s,]+/).filter(Boolean).every(word => DATE_WORD.test(word));
  if (field === 'subject') return NOTICE_SUBJECT.test(value);
  return value.split(/[;,]\s*/).filter(Boolean).every(part => part.includes('@') || OWN_NAMES.includes(part.replace(/["']/g, '').trim()));
};
const headerBlock = (lines, i) => {
  let j = i;
  while (j < lines.length && lines[j] && (/^from:\s/i.test(lines[j]) || HEADER_FIELD.test(lines[j]))) {
    if (!headerFieldOk(lines[j])) return { end: j, bad: lines[j] };
    j++;
  }
  return { end: j, bad: null };
};

// Where his own words end and quoted history starts, and the first line of
// that history which is not in the email Darla sent him (sent: her email's
// text, or a list of texts). Quoted history is taken off only when every line
// of it is Darla's own: below a divider or an attribution, or after ">", any
// other line is his (a correction typed below Outlook's From: block reads
// exactly like the history). Without Darla's email, every line is his.
export function splitHistory(text, { sent } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).map(tidyLine);
  const known = new Set();
  let link = false;
  for (const body of [sent].flat().filter(value => typeof value === 'string' && value)) {
    for (const line of body.split(/\r?\n/)) {
      if (line === NOTICE_LINK) { link = true; continue; }
      const key = noticeKey(line);
      if (key) known.add(key);
    }
  }
  const knownLines = [...known];
  let start = -1;
  for (let i = 0; i < lines.length && start < 0; i++) {
    if (lines[i] && (lines[i].startsWith('>') || dividerAt(lines, i) || attributionAt(lines, i) || darlaAttributionAt(lines, i))) start = i;
  }
  const own = (start < 0 ? lines : lines.slice(0, start)).filter(Boolean);
  if (start < 0) return { own, history: false, stop: null };
  // Mail apps wrap a long line of her email onto several quoted lines: a
  // piece that starts one of her lines must be followed by the rest of it.
  // A line that is not hers at all is named first; failing that, the piece
  // of hers left unfinished.
  const unquote = line => line.replace(/^(?:>\s?)+/, '');
  let pending = [], last = '', broken = null;
  const endPiece = () => { if (pending.length) broken ??= unquote(last); pending = []; };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const darla = darlaAttributionAt(lines, i);
    if (darla) { endPiece(); i += darla - 1; continue; }
    if (!line.startsWith('>')) {
      if (/^-{2,}\s*original message\s*-{2,}$/i.test(line) || /^_{5,}$/.test(line)) { endPiece(); continue; }
      if (fromBlockAt(lines, i)) {
        endPiece();
        const block = headerBlock(lines, i);
        if (block.bad) return { own, history: true, stop: block.bad };
        i = block.end - 1; continue;
      }
      const span = attributionAt(lines, i);
      if (span) { endPiece(); i += span - 1; continue; }
    }
    const key = noticeKey(line);
    if (!key) continue;
    if (pending.length) {
      const next = pending.filter(rest => rest === key || rest.startsWith(`${key} `)).map(rest => rest.slice(key.length).trim());
      if (next.length) { pending = next.includes('') ? [] : next; last = line; continue; }
      endPiece();
    }
    if (known.has(key) || (link && REVIEW_LINK.test(key))) continue;
    pending = knownLines.filter(entry => entry.startsWith(`${key} `)).map(entry => entry.slice(key.length).trim());
    last = line;
    if (!pending.length) return { own, history: true, stop: unquote(line) };
  }
  endPiece();
  return { own, history: true, stop: broken };
}

// His own lines, or null when the quoted history holds a line that is not in
// Darla's email (then the email is not a plain approval or send).
export function ownLines(text, { sent } = {}) {
  const { own, stop } = splitHistory(text, { sent });
  return stop === null ? own : null;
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
// null when quoted history holds a line that is not in Darla's email (sent).
export function remainder(text, { subject, sent } = {}) {
  let lines = ownLines(text, { sent });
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
  'send', 'send it', 'send it now', 'send it today', 'send it right now', 'send it right now please', 'send it out', 'send it over', 'send this', 'send this out', 'send that', 'send that to the customer', 'send it to the customer', 'send it to customer', 'send it out to the customer', 'send to customer', 'send to the customer', 'please send it', 'please send it to the customer',
  'yes send it', 'yep send it', 'yes send it now', 'yes send it today', 'yes send it right now', 'yes send it right now please', 'yes please send it', 'yes please send it to the customer', 'yes go ahead', 'yes go ahead and send it',
  'ok send it', 'ok send it now', 'ok go ahead', 'ok right send it', 'right send it', 'correct send it', 'yes correct send it',
  'go ahead', 'go ahead and send', 'go ahead and send it', 'go ahead and send it out', 'go ahead and send it now', 'go ahead and send it to the customer', 'go for it', 'do it', 'ship it', 'good to go', 'its good to go', 'it is good to go',
  'looks good', 'it looks good', 'that looks good', 'this looks good', 'all looks good', 'looks great', 'looks good send it', 'looks good send it out', 'looks right send it', 'sounds good', 'sounds good go ahead and send', 'sounds good send it', 'sounds good send it out', 'sounds good send it over',
  'ok to send', 'ok to send it', 'okay to send', 'okay to send it', 'fine to send it', 'good to send it', 'good to send it out', 'ok to send it to the customer',
  'thats correct', 'that is correct', 'thats right', 'that is right', 'yes thats right', 'yes that is right', 'all good',
]);
// Approvals that name the document: "approve the invoice", "send the quote
// to the customer". The kind named must be the draft's own.
const KIND_NAMES = String.raw`(?<kind>field report|invoice|bill|quote|estimate|letter|report|memo|document)`;
const KIND_FORMS = ['approve the K', 'approve this K', 'approve K', 'K approved', 'the K is approved', 'send the K', 'send K', 'send this K', 'send out the K', 'send the K out', 'send the K now', 'send the K to the customer', 'send the K to customer', 'yes send the K', 'go ahead and send the K', 'ok to send the K']
  .map(form => new RegExp(`^${form.replace('K', KIND_NAMES)}$`));
// "Send an invoice" on a quote draft names another document: he is told which
// document this is. On a draft of that same kind it may mean a new one, so
// it never approves.
const OTHER_FORMS = ['send a K', 'send an K', 'approve a K', 'approve an K'].map(form => new RegExp(`^${form.replace('K', KIND_NAMES)}$`));
const KIND_WORDS = { invoice: ['invoice', 'bill'], quote: ['quote', 'estimate'], letter: ['letter'], field_report: ['report', 'field report'], board_request: ['memo'] };
export const kindOfWord = word => Object.keys(KIND_WORDS).find(kind => KIND_WORDS[kind].includes(word)) || null;
const approvalForm = rest => rest.replace(/'/g, '').replace(/[.!]+$/, '').replace(/\s*(?:[,;:]|\.(?=\s)|\s[-–—]\s)\s*/g, ' ').replace(/\s+/g, ' ').trim();

// "Ok thanks", "Ok, thank you", "Okay thanks Darla": his whole reply is an
// acknowledgement, so it approves nothing (findings/pr56.md QB8).
const COURTESY_ONLY = /^(?:ok|okay|k|kk)\s+(?:thanks|thank you|thx|ty)(?:\s+(?:darla|doug|douglas|douglas talley|dt))?$/;
const courtesyOnly = (text, { sent } = {}) => {
  let lines = ownLines(text, { sent });
  if (!lines) return false;
  while (lines.length > 1 && (footerLine(lines.at(-1)) || signatureLine(lines.at(-1)))) lines = lines.slice(0, -1);
  return COURTESY_ONLY.test(approvalForm(lines.map(flat).join(' ')));
};

// ---- 6. Subject ------------------------------------------------------------

// Reply and forward markers mail apps put in front of a subject (and, after a
// second reply, inside it): Re:, RE:, Fwd:, Fw:, AW:, WG:, SV:, Antw:, Re[2]:.
const SUBJECT_MARKER = /(?<![\p{L}\p{N}])(?:re|fwd?|aw|wg|sv|antw)(?:\s*\[\d+\])?\s*:/giu;
const subjectWords = value => String(value ?? '').replace(SPACES, ' ').replace(SUBJECT_MARKER, ' ').split(/\s+/)
  .map(word => word.replace(/^[^\p{L}\p{N}$@]+|[^\p{L}\p{N}$@%]+$/gu, '')).filter(Boolean);
// The words of his subject that are not in the subject of the email Darla sent
// (the closest of subjects), in his order and as he wrote them; '' when he
// added none. A missing or emptied subject adds nothing.
export function subjectAdded(subject, subjects = []) {
  const his = subjectWords(subject);
  if (!his.length || flat(subject) === '(no subject)') return '';
  let best = null;
  for (const expected of subjects) {
    const ours = subjectWords(expected).map(word => word.toLowerCase());
    const mine = his.map(word => word.toLowerCase());
    // Longest common subsequence: his words outside it are the ones he added.
    const table = Array.from({ length: mine.length + 1 }, () => new Array(ours.length + 1).fill(0));
    for (let i = mine.length - 1; i >= 0; i--) for (let j = ours.length - 1; j >= 0; j--)
      table[i][j] = mine[i] === ours[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    const added = [];
    for (let i = 0, j = 0; i < mine.length;) {
      if (j < ours.length && mine[i] === ours[j]) { i++; j++; }
      else if (j < ours.length && table[i][j + 1] >= table[i + 1][j]) j++;
      else added.push(his[i++]);
    }
    if (!best || added.length < best.length) best = added;
    if (!best.length) return '';
  }
  return best ? best.join(' ') : his.join(' ');
}

// { approved, belowQuote, line, namedKind, subjectWords }: belowQuote (with the first line
// of the quoted history that is not in Darla's email, sent) when the reply
// has history that is not hers; namedKind is set when the reply approves in
// so many words but names another kind of document; subjectWords (the words
// he added) when it would approve but its subject is not the subject of an
// email Darla sent about the draft (subjects, see subjectAdded).
export function approvalDecision(text, kind, { sent, subject, subjects } = {}) {
  const { stop } = splitHistory(text, { sent });
  if (stop !== null) return { approved: false, belowQuote: true, line: stop };
  // "Ok thanks" on its own acknowledges the email; it approves nothing.
  if (courtesyOnly(text, { sent })) return { approved: false };
  const rest = remainder(text, { sent });
  const form = approvalForm(rest);
  // An approval whose subject carries words he added is not a plain approval.
  const approve = () => {
    const added = subjects ? subjectAdded(subject, subjects) : '';
    return added ? { approved: false, subjectWords: added } : { approved: true };
  };
  if (APPROVALS.has(form)) return approve();
  for (const pattern of KIND_FORMS) {
    const match = pattern.exec(form);
    if (!match) continue;
    const named = match.groups.kind;
    if (named === 'document' || kind === undefined || kind === null || (KIND_WORDS[kind] || []).includes(named)) return approve();
    return { approved: false, namedKind: kindOfWord(named) };
  }
  for (const pattern of OTHER_FORMS) {
    const named = pattern.exec(form)?.groups.kind;
    if (named && named !== 'document' && kind && !(KIND_WORDS[kind] || []).includes(named)) return { approved: false, namedKind: kindOfWord(named) };
  }
  return { approved: false };
}
export const isApproval = (text, kind, options) => approvalDecision(text, kind, options).approved;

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
// A new request answers no email of Darla's that can be checked, so any
// quoted history under it means it is not one plain send sentence.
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
