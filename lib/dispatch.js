import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { ZCTA_CENTROIDS } from './data/zip-centroids.js';
import { signOwnerToken, readOwnerToken } from './owner-documents-core.js';
import { loadCompanyRecord, ownerFacts, companyBrand } from './company-record.js';
import { DEFAULT_CONTACT } from './stationery/email.js';

// The Dispatcher: for a new job, which technician to send, and why.
//
// It answers three questions from what the system holds, and says what it could not know:
//   who is closest   straight-line miles between ZIP code centres (a bundled public table,
//                    lib/data/zip-centroids.js), from the technician's home base, or from the
//                    job they finish just before this one. It is not drive time: no roads, no traffic.
//   who is free      no other assigned, unfinished job of theirs overlaps this job's window.
//                    A job with no time cannot be checked and the reason says so.
//   who is equipped  everything the job needs is in the technician's skills, equipment or truck.
// The owner decides. A suggestion is never an assignment: a wrong guess sends a truck.

export const COMPANY_ZONE = 'America/Indiana/Indianapolis';
const bounded = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const missingTable = error => ['42P01', '42703'].includes(error?.code || error?.cause?.code);

// ---- distance -------------------------------------------------------------------------------
let centroids;
export function zipPoint(zip) {
  const key = (/\b(\d{5})(?:-\d{4})?\b/.exec(String(zip || '')) || [])[1];
  if (!key) return null;
  if (!centroids) { centroids = new Map(); for (const line of ZCTA_CENTROIDS.split('\n')) { const [code, lat, lon] = line.split(' '); centroids.set(code, [Number(lat), Number(lon)]); } }
  const found = centroids.get(key);
  return found ? { zip: key, lat: found[0], lon: found[1] } : null;
}
// The ZIP in a street address: the last five-digit group, so a house number is not taken for one.
export const zipIn = address => { const all = String(address || '').match(/\b\d{5}(?:-\d{4})?\b/g); return all ? all[all.length - 1].slice(0, 5) : ''; };
// Great-circle miles between two ZIP centres. Null when either ZIP is not in the table.
export function milesBetween(fromZip, toZip) {
  const a = zipPoint(fromZip), b = zipPoint(toZip);
  if (!a || !b) return null;
  const rad = degrees => degrees * Math.PI / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return Math.round(2 * 3958.8 * Math.asin(Math.sqrt(h)) * 10) / 10;
}

// ---- words ----------------------------------------------------------------------------------
// A name as people type it: "jose pena" is José Peña. Accents and capitals do not matter.
export const plainName = value => String(value || '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
// The one person a name means: the full name, or its leading words when only one person has them
// ("Sam" or "Sam Ortiz" for "Sam Ortiz (Van 1)"). Returns { match }, { several: [...] } or {}.
export function whoIs(name, people) {
  const clean = value => plainName(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const wanted = clean(name);
  if (!wanted) return {};
  const full = people.filter(person => clean(person.name) === wanted);
  if (full.length === 1) return { match: full[0] };
  const leading = people.filter(person => `${clean(person.name)} `.startsWith(`${wanted} `));
  return leading.length === 1 ? { match: leading[0] } : leading.length > 1 ? { several: leading } : full.length > 1 ? { several: full } : {};
}

// ---- the owner's own reply ----------------------------------------------------------------------
// What the owner wrote, and nothing else: the quoted earlier mail, a phone or mail-program footer,
// a greeting, a thank-you and a sign-off are set aside. Every remaining word is in `body`, because
// an instruction is only followed when the whole reply is that instruction (see replyForm).
const THANKS = String.raw`great|perfect|good deal|good|awesome|excellent|nice|wonderful|cool|got it|thanks|thank you|thx|much appreciated|appreciate it|cheers|so much|a lot|very much`;
// What is known to be the owner's own: their name (from the verified sender of the mail), the
// business name, and the addresses, number and site in the company record. Built by ownSignature().
const NOTHING_KNOWN = { names: new Set(), emails: new Set(), phones: new Set(), hosts: new Set() };
const TITLES = new Set(['owner', 'president', 'founder', 'ceo', 'manager', 'general manager']);
const cleanWords = value => plainName(value).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// A line is a signature only when it IS one of those things: the owner's name, the business name, a
// title with one of them ("Owner, Legacy AI"), or their own address, number or site. A capitalised
// word or two ("Wait", "After Lunch") is not; it is something the owner said.
function ownLine(line, own = NOTHING_KNOWN) {
  const text = String(line || '').replace(/^[-\u2013\u2014]\s*/, '').trim();
  if (!text) return false;
  if (own.emails.has(text.toLowerCase())) return true;
  if (/^[+(]?\d[\d\s().-]{6,}$/.test(text)) return own.phones.has(text.replace(/\D/g, '').slice(-10));
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(text) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?$/i.test(text)) return own.hosts.has(text.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '').toLowerCase());
  const parts = text.split(/\s*[,|]\s*/).map(cleanWords).filter(Boolean);
  return parts.length > 0 && parts.some(part => own.names.has(part)) && parts.every(part => own.names.has(part) || TITLES.has(part));
}
// Greeting, thank-you and "please" set aside from one run of words. `thanksFirst` is true when a
// thank-you came BEFORE what is left ("Thanks, Sam Lee"): a name there is who is being thanked.
function setAside(words) {
  let body = String(words || '').replace(/\s+/g, ' ').trim(), thanked = false, thanksFirst = false;
  // "No thanks" is a polite thank-you, not a no.
  if (new RegExp(String.raw`^(?:no|nope)[\s,.!]*(?:thanks|thank you|thx)(?:[\s,.!]+(?:darla|${THANKS}))*[\s,.!]*$`, 'i').test(body)) return { body: '', thanked: true, thanksFirst: false };
  const lead = new RegExp(String.raw`^(?:(?:hi|hey|hello)\s+darla|darla|(?:${THANKS})(?:\s+darla)?)[\s,.!:-]*[,.!:-]\s*`, 'i'), only = new RegExp(String.raw`^(?:${THANKS}|darla)[\s,.!]*$`, 'i');
  const tail = /(?:^|[\s,.!]+)(?:thanks|thank you|thx|please|darla)[\s,.!]*$/i, spoken = /^(?:thanks|thank you|thx)\s+(?=\p{L})/iu;
  for (let changed = true; changed;) {
    changed = false;
    if (only.test(body)) { if (!/^darla/i.test(body)) thanked = true; body = ''; break; }
    if (lead.test(body)) { if (!/^(?:hi|hey|hello|darla)/i.test(body)) { thanked = true; thanksFirst = true; } body = body.replace(lead, ''); changed = true; }
    if (spoken.test(body)) { thanked = true; thanksFirst = true; body = body.replace(spoken, ''); changed = true; }
    if (tail.test(body)) { if (/th(?:anks|ank you|x)[\s,.!]*$/i.test(body)) thanked = true; body = body.replace(tail, ''); changed = true; }
    if (/^please\s+/i.test(body)) { body = body.replace(/^please\s+/i, ''); changed = true; }
  }
  body = body.replace(/[\s.!]+$/, '').trim();
  return { body, thanked, thanksFirst: thanksFirst && Boolean(body) };
}
export function ownReply(text, own = NOTHING_KNOWN) {
  const raw = String(text ?? '').normalize('NFC').split(/\r?\n/).map(line => line.trim());
  const lines = [];
  for (let index = 0; index < raw.length; index += 1) {
    const line = raw[index];
    const quoted = /^>/.test(line) || /^-{2,}\s*(?:Original|Forwarded) Message/i.test(line) || /^_{5,}$/.test(line) || /^(?:From|Sent):\s/i.test(line)
      || (/^On\s.{4,200}$/i.test(line) && (/wrote:?$/i.test(line) || /^wrote:?$/i.test(raw[index + 1] || '') || /wrote:?$/i.test(raw[index + 1] || '') && /^>/.test(raw[index + 2] || raw[index + 3] || '')));
    const footer = /^--\s?$/.test(line) || /^Sent (?:from|via|with) /i.test(line) || /^Get Outlook for /i.test(line);
    if (quoted || footer) break;
    if (line) lines.push(line);
  }
  let closed = false, signedBy = '';
  while (lines.length && /^(?:hi|hey|hello|good (?:morning|afternoon|evening))?[\s,]*(?:darla)?[\s,.!:-]*$/i.test(lines[0])) lines.shift();
  // From the end: lines that are the owner's own name or business are the signature, and so is a sign-off
  // word with that name on the same line ("Thanks, Douglas"). Nothing else is ever taken for a signature.
  const closingWord = String.raw`thanks|thank you|thx|regards|best regards|kind regards|best|cheers|sincerely`;
  const signedOff = new RegExp(String.raw`^(${closingWord})[,.!]?\s+(.+)$`, 'i');
  for (;;) {
    const last = lines.at(-1) || '', withWord = signedOff.exec(last);
    if (ownLine(last, own)) { signedBy = lines.pop(); continue; }
    if (withWord && ownLine(withWord[2], own)) { signedBy = withWord[2]; if (/^th/i.test(withWord[1])) closed = true; lines.pop(); continue; }
    break;
  }
  // A sign-off word alone on the last line left ("Regards,") closes the reply. It is only ever the LAST
  // line: a courtesy line with anything under it is joined to what follows and read with it.
  if (lines.length && new RegExp(String.raw`^(?:${closingWord})[,.!]*$`, 'i').test(lines.at(-1)) && (signedBy || !/^th/i.test(lines.at(-1)))) { if (/^th/i.test(lines.at(-1))) closed = true; lines.pop(); }
  const whole = setAside(lines.join(' '));
  return { body: whole.body, said: lines.join(' ').replace(/\s+/g, ' ').trim(), thanked: whole.thanked || closed, thanksFirst: whole.thanksFirst, signedBy, lines };
}
// ---- a signature block under a whole answer ----
// A line under "Yes" (or a name, or "undo") is a signature only when it is POSITIVELY recognised as contact
// or stationery: the owner's own name (the display name on the verified mail), the business name, a title
// with either, a sign-off word, a phone number, an email address, a web address, a street address or a
// city/state/ZIP line. ('-- ' and everything under it is already set aside by ownReply.) Every other line,
// whatever words it uses ("Only if he has the jetter", "Call the customer first", "Licensed and insured"),
// is something the owner said, so the reply is not a plain answer. No list of instruction words is kept.
const STATE_LIST = ['Alabama', 'Alaska', 'Arizona', 'Arkansas', 'California', 'Colorado', 'Connecticut', 'Delaware', 'Florida', 'Georgia', 'Hawaii', 'Idaho', 'Illinois', 'Indiana', 'Iowa', 'Kansas', 'Kentucky', 'Louisiana', 'Maine', 'Maryland', 'Massachusetts', 'Michigan', 'Minnesota', 'Mississippi', 'Missouri', 'Montana', 'Nebraska', 'Nevada', 'New Hampshire', 'New Jersey', 'New Mexico', 'New York', 'North Carolina', 'North Dakota', 'Ohio', 'Oklahoma', 'Oregon', 'Pennsylvania', 'Rhode Island', 'South Carolina', 'South Dakota', 'Tennessee', 'Texas', 'Utah', 'Vermont', 'Virginia', 'Washington', 'West Virginia', 'Wisconsin', 'Wyoming', 'District of Columbia'];
// Written as they are on stationery: "Indiana" or "INDIANA", never "indiana".
const STATE_NAMES = STATE_LIST.flatMap(name => [name, name.toUpperCase()]).join('|');
const STATE_CODES = 'AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC';
const ZIP = String.raw`\d{5}(?:-\d{4})?`;
// A recognised line never starts with a word that makes it a condition or an instruction: "If he is in
// Indiana", "Not in Ohio", "Ask Georgia", "Wait.Tomorrow". A word followed by a colon is a label
// ("Call: 812-412-3454"), not an instruction.
const NOT_CONTACT_START = /^(?:if|only|not|no|ask|unless|until|when|whenever|after|before|once|call|check|wait|hold|tell|let|make|have|send|text|please|just|but|and|or|so|then|also|except|provided|assuming|as|he|she|they|we|i|you|don'?t|do|maybe|tomorrow|today|tonight|later|first)(?![\p{L}'])(?!\s*:)/iu;
// "Nashville, IN 47448", "Brown County, Indiana", "Bloomington, Indiana 47404": one to four words that each
// start with a capital (case matters: no i flag), a comma, then a state name, or a state code with its ZIP,
// so "Wait, OK" or "Later, OR" is never read as a place.
const PLACE_WORD = String.raw`\p{Lu}[\p{L}.'-]*`;
const PLACE = String.raw`${PLACE_WORD}(?:\s+${PLACE_WORD}){0,3}`;
const CITY_LINE = new RegExp(String.raw`^${PLACE},\s*(?:(?:${STATE_CODES})\.?\s+${ZIP}|(?:${STATE_NAMES})(?:\s+${ZIP})?)$`, 'u');
// "123 Main St", "4500 N. College Ave, Suite 2": a house number, a capitalised street name (or "2nd") and
// a street suffix ("St", "Street" or "ST"; never "road" or "drive" in lower case).
const STREET_WORDS = ['St', 'Street', 'Ave', 'Avenue', 'Rd', 'Road', 'Blvd', 'Boulevard', 'Dr', 'Drive', 'Ln', 'Lane', 'Way', 'Ct', 'Court', 'Pl', 'Place', 'Pkwy', 'Parkway', 'Hwy', 'Highway', 'Cir', 'Circle', 'Ter', 'Terrace', 'Trl', 'Trail', 'Pike', 'Sq', 'Square', 'Loop', 'Row'];
const STREET = STREET_WORDS.flatMap(word => [word, word.toUpperCase()]).join('|');
const STREET_LINE = new RegExp(String.raw`^\d{1,6}[A-Z]?\s+(?:[NSEW]\.?\s+|(?:North|South|East|West)\s+)?(?:\p{Lu}[\p{L}.'-]*|\d{1,3}(?:st|nd|rd|th|ST|ND|RD|TH))(?:\s+\p{Lu}[\p{L}.'-]*){0,3}\s+(?:${STREET})\.?(?:\s+(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\.?)?(?:,?\s+(?:Suite|SUITE|Ste\.?|STE\.?|Unit|UNIT|Apt\.?|APT\.?|#)\s*[\w-]+)?$`, 'u');
const PO_BOX = /^p\.?\s*o\.?\s*box\s+\d{1,8}$/i;
const CONTACT_LABEL = /^(?:cell|mobile|mob|office|phone|ph|tel|telephone|fax|direct|main|text|call|c|m|o|p|t|f|e|email|e-mail|web|website|site|url|www)\s*[:.]\s*|^(?:cell|mobile|office|phone|tel|fax|direct|main|email|e-mail|web|website)\s+/i;
const isPhone = text => /^[+(]?\d[\d\s().-]{5,}\d(?:\s*(?:x|ext\.?)\s*\d{1,6})?$/i.test(text) && text.replace(/\D/g, '').length >= 7 && text.replace(/\D/g, '').length <= 15;
const isEmail = text => /^<?[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}>?$/i.test(text);
// A web address ends in a known top-level domain (".test" is the reserved one used in tests), and no part after a dot starts with a capital
// ("legacyai.space", "www.Example.com" is not; "Wait.Tomorrow" is not).
const WEB_TLDS = 'com|net|org|edu|gov|us|biz|info|co|io|ai|app|dev|me|tv|pro|site|space|online|tech|store|shop|services|solutions|company|business|plumbing|construction|contractors|repair|homes|house|build|builders|energy|tools|works|team|group|llc|inc|land|farm|cc|ca|uk|de|au|nz|ie|test';
const WEB = new RegExp(String.raw`^(?:https?:\/\/)?(?:www\.)?[A-Za-z0-9-]+(?:\.[a-z0-9][a-z0-9-]*)*\.(?:${WEB_TLDS})(?:\/\S*)?$`);
const isWeb = text => WEB.test(text) && !/@/.test(text);
const SIGN_OFF = String.raw`thanks|thank you|thx|regards|best regards|kind regards|warm regards|best|all the best|cheers|sincerely|respectfully|take care`;
const MORE_TITLES = new Set(['co owner', 'coowner', 'owner operator', 'vice president', 'vp', 'co founder', 'cofounder', 'coo', 'cfo', 'cto', 'office manager', 'operations manager', 'service manager', 'principal', 'partner', 'proprietor', 'director', 'master plumber', 'licensed plumber', 'master electrician']);
const isTitle = part => TITLES.has(part) || MORE_TITLES.has(part);
// One piece of a line: a contact item, an address, the owner's own name or business, or a title.
function contactPiece(piece, own, titled) {
  const text = String(piece || '').trim().replace(/^[-–—•·*]\s*/, '').trim();
  if (!text) return false;
  if (ownLine(text, own)) return true;
  if (NOT_CONTACT_START.test(text)) return false;
  const bare = text.replace(CONTACT_LABEL, '').trim();
  if (bare && bare !== text && (isPhone(bare) || isEmail(bare) || isWeb(bare))) return true;
  if (isPhone(text) || isEmail(text) || isWeb(text)) return true;
  if (CITY_LINE.test(text) || PO_BOX.test(text) || STREET_LINE.test(text)) return true;
  // "123 Main St, Nashville, IN 47448": a street, then a city/state/ZIP.
  const comma = text.indexOf(',');
  if (comma > 0 && STREET_LINE.test(text.slice(0, comma).trim()) && contactPiece(text.slice(comma + 1), own, titled)) return true;
  if (own.names.has(cleanWords(text))) return true;
  return titled && isTitle(cleanWords(text));
}
// `titled` is true when the block also holds the owner's name or business, so a title on its own line
// ("Owner") is a title with one of them.
export function signatureLine(line, own = NOTHING_KNOWN, titled = false) {
  const text = String(line || '').normalize('NFC').trim();
  if (!text) return true;
  if (contactPiece(text, own, titled)) return true;
  // A sign-off word, alone or with the owner's name ("Thanks,", "Regards, Douglas").
  const signOff = new RegExp(String.raw`^(?:${SIGN_OFF})[,.!]*(?:\s+(.+))?$`, 'i').exec(text);
  if (signOff) return !signOff[1] || ownLine(signOff[1], own);
  // Several items on one line: "Douglas | Owner", "812-412-3454 | legacyai.space", "Cell: 812... · Office: 317...".
  const pieces = text.split(/\s*[|•·]\s*|\s{2,}/).filter(Boolean);
  return pieces.length > 1 && pieces.every(piece => contactPiece(piece, own, titled || pieces.some(other => ownLine(other, own))));
}
// The first line under a whole answer that is not recognised as a signature, or '' when they all are.
export function notSignature(lines, own = NOTHING_KNOWN, { all = false } = {}) {
  const titled = lines.some(line => ownLine(line, own) || String(line).split(/\s*[,|]\s*/).some(part => ownLine(part, own)));
  const other = lines.filter(line => !signatureLine(line, own, titled));
  return all ? other : other[0] || '';
}
// The few things a reply about a job can be. The WHOLE reply has to be one of them; a sentence that
// merely contains a name, or the word "wrong" or "stop", is none of them (kind "other").
//   yes      yes / ok / confirm / go ahead / yes, go ahead
//   yesName  yes <name> · yes, send <name>        (a yes only when <name> is who was asked about)
//   name     <name> · send <name> · <name> instead · actually <name> · no, <name> · I meant <name>
//            · <name> please · <name> should take it · not <name>, <name> · <name> (<their truck>)
//            (anyway: "... anyway"; bare: nothing but the name)
//   undo     undo · undo that · cancel · cancel that · take him off · nobody ("wrong, undo that");
//            bare: a lone "no", which counts only as a reply to the Assigned notice
//   several / unknown   a name form whose name fits more than one person, or nobody on the crew
//   empty    nothing left;  other   anything else
export function replyForm(body, people) {
  let rest = String(body || '').trim();
  if (!rest) return { kind: 'empty' };
  if (rest.includes('?')) return { kind: 'other' };
  const agree = String.raw`go ahead|do it|confirm|confirmed|sounds good|send (?:him|her|them)`;
  if (new RegExp(String.raw`^(?:(?:yes|yep|yeah|ok|okay)(?:[\s,.!]+(?:${agree}))*|${agree})$`, 'i').test(rest)) return { kind: 'yes' };
  // "Ok, got it", "ok cool", "ok great": an acknowledgement. It is not a yes and not a note.
  if (new RegExp(String.raw`^(?:yes|yep|yeah|ok|okay)(?:[\s,.!]+(?:${THANKS}))+$`, 'i').test(rest)) return { kind: 'other', acknowledged: true };
  const yesThen = /^(?:yes|yep|yeah|ok|okay)[\s,.!]+(.+)$/i.exec(rest);
  if (yesThen) { const inner = replyForm(yesThen[1], people); return inner.kind === 'name' && !inner.corrects ? { kind: 'yesName', person: inner.person, anyway: inner.anyway } : { kind: 'other' }; }
  if (/^(?:no|nope)$/i.test(rest)) return { kind: 'undo', bare: true };
  const leadIn = /^(?:no|nope|actually|oops|sorry|wrong one|wrong person|wrong|my mistake|scratch that|correction)[\s,.!:;-]+/i;
  let corrects = false;
  while (leadIn.test(rest)) { rest = rest.replace(leadIn, ''); corrects = true; }
  if (/^(?:undo|undo that|undo it|cancel|cancel that|cancel it|unassign|unassign (?:him|her|them|it)|take (?:him|her|them) off(?: it)?|nobody|not (?:him|her|them))$/i.test(rest)) return { kind: 'undo', bare: false };
  const refusal = /^not\s+(.+?)[,;.]\s*(.+)$/iu.exec(rest);
  if (refusal) { if (!whoIs(refusal[1], people).match) return { kind: 'other' }; rest = refusal[2]; corrects = true; }
  let anyway = false, dressed = corrects;
  for (let tail; (tail = /[\s,]+(instead|anyway)$/i.exec(rest));) { if (/anyway/i.test(tail[1])) anyway = true; rest = rest.slice(0, tail.index); dressed = true; }
  const taking = /\s+should (?:take|do|have|get) (?:it|this one|that one)$/i;
  if (taking.test(rest)) { rest = rest.replace(taking, ''); dressed = true; }
  const verb = /^(?:i meant|send|assign|use|make it|give it to)\s+/i.exec(rest);
  if (verb) { rest = rest.slice(verb[0].length); dressed = true; }
  // A name, or a name as Darla lists it: "Alex Rivers (Truck 2)".
  const listed = /^(.+?)\s*\(([^()]{1,120})\)$/.exec(rest);
  const tries = [rest, ...(listed ? [listed[1]] : [])].filter(words => /^\p{L}[\p{L} .'()-]{0,60}$/u.test(words));
  let who = {};
  for (const words of tries) { who = whoIs(words, people); if (who.match || who.several) break; }
  if (who.match) return { kind: 'name', person: who.match, anyway, corrects, bare: !dressed };
  if (who.several) return { kind: 'several', people: who.several, said: rest };
  return tries.length && verb && /^(?:send|assign|use|give it to)\s/i.test(verb[0]) && rest.split(/\s+/).length <= 3 ? { kind: 'unknown', said: rest } : { kind: 'other' };
}
const term = value => String(value || '').toLowerCase().replace(/[^a-z0-9+ ]+/g, ' ').replace(/\s+/g, ' ').trim();
export const listOf = value => [...new Set((Array.isArray(value) ? value : String(value || '').split(/[,;\n]/)).map(item => bounded(String(item), 60)).filter(Boolean))].slice(0, 20);
const when = (value, zone = COMPANY_ZONE) => {
  const time = value ? new Date(value) : null;
  if (!time || Number.isNaN(time.getTime())) return '';
  const part = options => time.toLocaleString('en-US', { timeZone: zone, ...options });
  return `${part({ weekday: 'long', month: 'long', day: 'numeric' })} at ${part({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}`;
};
const clock = (value, zone = COMPANY_ZONE) => new Date(value).toLocaleString('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' });
const dayKey = (value, zone = COMPANY_ZONE) => new Date(value).toLocaleDateString('en-CA', { timeZone: zone });

// What a technician can bring: skills, equipment, and the truck as written.
const carries = tech => [...(tech.skills || []), ...(tech.equipment || []), tech.truck || ''].map(term).filter(Boolean);
// A need is met by the same thing or a more specific one, in whole words: a "sewer camera" is a
// "camera"; a plain "camera" is not proof of a "sewer camera", and a "van" is not a "vanity".
const has = (tech, need) => { const wanted = term(need); return Boolean(wanted) && carries(tech).some(item => ` ${item} `.includes(` ${wanted} `)); };
// What a job needs when nobody listed it: any skill or equipment the crew has that the job's own
// wording names ("sewer camera inspection" names "sewer camera"). Only whole phrases are matched.
export function needsFromWording(job, technicians) {
  const text = ` ${term(`${job.service || ''} ${job.notes || ''}`)} `;
  const known = [...new Set(technicians.flatMap(tech => [...(tech.skills || []), ...(tech.equipment || [])]).map(item => bounded(item, 60)).filter(item => term(item).length >= 4))];
  const named = known.filter(item => text.includes(` ${term(item)} `));
  // "sewer camera" already says "camera": the general word is not listed a second time.
  return named.filter(item => !named.some(other => other !== item && ` ${term(other)} `.includes(` ${term(item)} `)));
}

// ---- ranking (pure) -------------------------------------------------------------------------
// job: { zip, needs[], start (ms|null), minutes }, technicians: [{ id, name, home_zip, skills, equipment, truck, active }],
// booked: [{ technician, job_id, zip, start (ms), end (ms), done }] their other assigned jobs. A finished one
// (done) never makes them busy, but it still says where they are coming from.
export function rankTechnicians({ job, technicians, booked = [], zone = COMPANY_ZONE }) {
  const start = Number.isFinite(job.start) ? job.start : null, end = start === null ? null : start + (job.minutes || 120) * 60000;
  const ranked = technicians.filter(tech => tech.active !== false).map(tech => {
    const mine = booked.filter(entry => entry.technician === tech.id);
    const clash = start === null ? null : mine.find(entry => !entry.done && entry.start < end && start < entry.end) || null;
    // Where they set out from: the job they finish last before this one on the same day, else home base.
    const before = start === null ? null : mine.filter(entry => entry.end <= start && dayKey(entry.end, zone) === dayKey(start, zone)).sort((a, b) => b.end - a.end)[0] || null;
    const fromZip = before?.zip || tech.home_zip || '';
    const miles = job.zip && fromZip ? milesBetween(fromZip, job.zip) : null;
    const missing = (job.needs || []).filter(need => !has(tech, need)), matched = (job.needs || []).filter(need => has(tech, need));
    const reasons = [];
    if (miles !== null) reasons.push(`${miles} miles from ${before ? `${before.job_id} (${fromZip}), the job before this one` : `home base (${fromZip})`}, straight line`);
    else reasons.push(!job.zip ? 'distance unknown: the job has no ZIP code' : !fromZip ? 'distance unknown: no home base ZIP on file' : `distance unknown: ZIP ${zipPoint(job.zip) ? fromZip : job.zip} is not in the table`);
    if (start === null) reasons.push('the job has no time yet, so their day was not checked');
    else if (clash) reasons.push(`busy then: ${clash.job_id}, ${clock(clash.start, zone)} to ${clock(clash.end, zone)}`);
    else reasons.push(`free ${clock(start, zone)} to ${clock(end, zone)}`);
    if (matched.length) reasons.push(`has ${matched.join(', ')}`);
    if (missing.length) reasons.push(`does not have ${missing.join(', ')}`);
    if (!(job.needs || []).length) reasons.push('the job lists no special equipment');
    return { id: tech.id, name: tech.name, truck: tech.truck || '', miles, from: fromZip, free: !clash, checkedTime: start !== null, missing, eligible: !clash && !missing.length, reasons };
  });
  // Those who can do it first, nearest first; an unknown distance comes after a known one.
  return ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible) || (a.miles ?? 1e9) - (b.miles ?? 1e9) || a.name.localeCompare(b.name));
}

// ---- storage --------------------------------------------------------------------------------
export async function ensureDispatchSchema(db) {
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_technicians (id uuid PRIMARY KEY, name text NOT NULL, email text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', home_zip text NOT NULL DEFAULT '', skills text[] NOT NULL DEFAULT '{}', equipment text[] NOT NULL DEFAULT '{}', truck text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`));
  await db.execute(sql.raw('CREATE UNIQUE INDEX IF NOT EXISTS legacy_technicians_name_idx ON legacy_technicians (lower(name))'));
  // What dispatch knows about a job, kept beside the job row so the job tables are not altered:
  // where it is, what it needs, how long it takes, who was suggested and who the owner chose.
  await db.execute(sql.raw(`CREATE TABLE IF NOT EXISTS legacy_job_dispatch (job uuid PRIMARY KEY, zip text NOT NULL DEFAULT '', needs text[] NOT NULL DEFAULT '{}', needs_listed boolean NOT NULL DEFAULT false, minutes integer NOT NULL DEFAULT 120, suggested uuid, technician uuid, decided_by text NOT NULL DEFAULT '', decided_at timestamptz, asked_at timestamptz, revision integer NOT NULL DEFAULT 0, owner_notes text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`));
  // Each time a job changes hands its revision goes up, so every assignment is told once and only once.
  await db.execute(sql.raw('ALTER TABLE legacy_job_dispatch ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0'));
  // What the owner wrote to Darla about a job that was not an instruction. Owner-only: it is shown on the
  // dispatch board, never on the technician's page, and it is not read for what the job needs.
  await db.execute(sql.raw("ALTER TABLE legacy_job_dispatch ADD COLUMN IF NOT EXISTS owner_notes text NOT NULL DEFAULT ''"));
  for (const table of ['legacy_technicians', 'legacy_job_dispatch']) await db.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
}

export function createDispatcher({ getDb, mail, env = process.env, now = Date.now, zone = COMPANY_ZONE } = {}) {
  const db = () => getDb();
  let ready;
  const ensure = () => ready ||= ensureDispatchSchema(db()).catch(error => { ready = null; throw error; });
  const rows = async query => { try { return (await db().execute(query)).rows; } catch (error) { if (missingTable(error)) return []; throw error; } };
  const origin = () => new URL(env.FRONTDESK_PUBLIC_ORIGIN || 'https://legacyai.space').origin;
  const secret = () => env.RECEPTIONIST_SESSION_SECRET;
  const sign = (payload, days) => signOwnerToken({ ...payload, exp: now() + days * 86400000 }, secret());
  const links = {
    // `was` is who had the job when the link was made: a link from an earlier question cannot undo a later choice.
    confirm: (job, technician, was = '') => `${origin()}/api/frontdesk/dispatch?confirm=${sign({ scope: 'dispatch-confirm', id: job, tech: technician, was: was || '' }, 7)}`,
    crew: technician => `${origin()}/api/frontdesk/dispatch?crew=${sign({ scope: 'dispatch-crew', id: technician }, 30)}`,
    // A technician's link to a job also says whose link it is (`as`). The job page is asked through
    // gate() below, so the link stops working the moment the job is given to someone else.
    job: (job, technician) => `${origin()}/api/frontdesk/jobs?token=${sign({ scope: 'job', id: job }, 7)}${technician ? `&as=${sign({ scope: 'dispatch-as', id: technician }, 30)}` : ''}`,
    board: () => `${origin()}/owner/dispatch/`,
  };
  const owners = async () => { try { return ownerFacts(await loadCompanyRecord({ getDb: db, env })).addresses; } catch { return []; } };

  const technicians = async () => { await ensure(); return rows(sql`SELECT * FROM legacy_technicians ORDER BY active DESC, lower(name)`); };
  async function saveTechnician(input = {}) {
    await ensure();
    const name = bounded(String(input.name ?? '').normalize('NFC'), 80), homeZip = bounded(String(input.home_zip ?? ''), 10), email = bounded(input.email, 254).toLowerCase();
    if (!name) return { ok: false, status: 400, error: 'A technician needs a name.' };
    if (homeZip && !zipPoint(homeZip)) return { ok: false, status: 400, error: `ZIP code ${homeZip} is not one this page knows. Use the five-digit ZIP where their day starts.` };
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, status: 400, error: 'That email address does not look complete.' };
    const values = { name, email, phone: bounded(input.phone, 40), home: homeZip ? zipPoint(homeZip).zip : '', skills: listOf(input.skills), equipment: listOf(input.equipment), truck: bounded(input.truck, 120), active: input.active !== false && input.active !== 'false' };
    const array = list => sql`ARRAY[${sql.join(list.map(item => sql`${item}`), sql`, `)}]::text[]`;
    const skills = values.skills.length ? array(values.skills) : sql`'{}'::text[]`, equipment = values.equipment.length ? array(values.equipment) : sql`'{}'::text[]`;
    const id = /^[0-9a-f-]{36}$/.test(String(input.id || '')) ? String(input.id) : null;
    try {
      if (id) {
        const updated = await db().execute(sql`UPDATE legacy_technicians SET name=${values.name},email=${values.email},phone=${values.phone},home_zip=${values.home},skills=${skills},equipment=${equipment},truck=${values.truck},active=${values.active},updated_at=now() WHERE id=${id}::uuid RETURNING *`);
        if (!updated.rows.length) return { ok: false, status: 404, error: 'That technician is no longer on the list.' };
        return { ok: true, technician: updated.rows[0] };
      }
      const created = await db().execute(sql`INSERT INTO legacy_technicians(id,name,email,phone,home_zip,skills,equipment,truck,active) VALUES (${randomUUID()}::uuid,${values.name},${values.email},${values.phone},${values.home},${skills},${equipment},${values.truck},${values.active}) RETURNING *`);
      return { ok: true, technician: created.rows[0] };
    } catch (error) {
      if ((error?.code || error?.cause?.code) === '23505') return { ok: false, status: 409, error: `There is already a technician called ${values.name}.` };
      throw error;
    }
  }

  const jobRow = async id => (await rows(sql`SELECT * FROM legacy_jobs WHERE id=${id}::uuid`))[0] || null;
  // A job by the id people read. The exact id wins. Different capitals are accepted only when
  // one job matches; two jobs that differ only by capitals are never guessed between (ambiguous).
  const jobsByReadableId = async jobId => { const wanted = String(jobId || ''); const found = await rows(sql`SELECT * FROM legacy_jobs WHERE lower(job_id)=${wanted.toLowerCase()}`); const exact = found.filter(job => job.job_id === wanted); return exact.length ? exact : found; };
  const jobByReadableId = async jobId => { const found = await jobsByReadableId(jobId); return found.length === 1 ? found[0] : null; };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // The job a request means: its own key when given (the board always sends it), else its readable id.
  const findJob = async ref => {
    if (UUID.test(String(ref || ''))) { const job = await jobRow(ref); return job ? { job } : { error: 'No job matches that job id.', status: 404 }; }
    const found = await jobsByReadableId(ref);
    return found.length === 1 ? { job: found[0] } : found.length ? { error: `More than one job is called ${String(ref).slice(0, 64)} (they differ only by capitals). Use the dispatch board to pick the one you mean. Nothing was changed.`, status: 409 } : { error: 'No job matches that job id.', status: 404 };
  };
  const dispatchRow = async id => (await rows(sql`SELECT * FROM legacy_job_dispatch WHERE job=${id}::uuid`))[0] || null;
  // Other jobs that already have a technician, as time windows. Recent finished ones are kept:
  // they do not make anyone busy, but they say where a technician's next drive starts.
  // A finished job counts for two days, by the dispatcher's own clock (not the database's), so it
  // agrees with every other time this dispatcher reads.
  const booked = async exceptJob => (await rows(sql`SELECT d.technician, d.zip, d.minutes, j.job_id, j.scheduled_at, j.status FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE d.technician IS NOT NULL AND j.scheduled_at IS NOT NULL AND d.job <> ${exceptJob}::uuid AND j.status <> 'cancelled' AND (j.status <> 'done' OR j.scheduled_at > ${new Date(now() - 2 * 86400000).toISOString()}::timestamptz)`))
    .map(row => ({ technician: row.technician, job_id: row.job_id, zip: row.zip, done: row.status === 'done', start: new Date(row.scheduled_at).getTime(), end: new Date(row.scheduled_at).getTime() + Number(row.minutes || 120) * 60000 }));

  // What dispatch knows about one job, with every active technician ranked for it.
  async function consider(job) {
    await ensure();
    const crew = (await technicians()).filter(tech => tech.active);
    const kept = await dispatchRow(job.id);
    const zip = kept?.zip || zipIn(job.address);
    const listed = Boolean(kept?.needs_listed);
    const needs = listed ? kept.needs : needsFromWording(job, crew);
    const start = job.scheduled_at ? new Date(job.scheduled_at).getTime() : null;
    const minutes = Number(kept?.minutes || 120);
    const ranked = rankTechnicians({ job: { zip, needs, start, minutes }, technicians: crew, booked: await booked(job.id), zone });
    const best = ranked.find(entry => entry.eligible) || null;
    const assigned = kept?.technician ? (await rows(sql`SELECT id,name FROM legacy_technicians WHERE id=${kept.technician}::uuid`))[0] || null : null;
    return { job, zip, needs, needsListed: listed, minutes, when: when(job.scheduled_at, zone), ranked, suggested: best, assigned, decidedBy: kept?.decided_by || '', crewSize: crew.length };
  }
  const keep = async (jobId, fields) => {
    await ensure();
    await db().execute(sql`INSERT INTO legacy_job_dispatch(job) VALUES (${jobId}::uuid) ON CONFLICT (job) DO NOTHING`);
    if ('zip' in fields) await db().execute(sql`UPDATE legacy_job_dispatch SET zip=${fields.zip},updated_at=now() WHERE job=${jobId}::uuid`);
    if ('minutes' in fields) await db().execute(sql`UPDATE legacy_job_dispatch SET minutes=${fields.minutes},updated_at=now() WHERE job=${jobId}::uuid`);
    if ('needs' in fields) { const list = fields.needs; await db().execute(sql`UPDATE legacy_job_dispatch SET needs=${list.length ? sql`ARRAY[${sql.join(list.map(item => sql`${item}`), sql`, `)}]::text[]` : sql`'{}'::text[]`},needs_listed=true,updated_at=now() WHERE job=${jobId}::uuid`); }
    if ('suggested' in fields) await db().execute(sql`UPDATE legacy_job_dispatch SET suggested=${fields.suggested}::uuid,asked_at=now(),updated_at=now() WHERE job=${jobId}::uuid`);
  };
  // Keep a line the owner wrote about a job (newest last, the oldest dropped past 2,000 characters).
  async function keepOwnerNote(jobId, words) {
    const note = bounded(String(words || '').replace(/\s+/g, ' '), 400);
    if (!note) return '';
    await keep(jobId, {});
    const stamp = new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(now()));
    const all = `${(await dispatchRow(jobId))?.owner_notes || ''}\n${stamp}: ${note}`.trim().split('\n');
    while (all.join('\n').length > 2000 && all.length > 1) all.shift();
    await db().execute(sql`UPDATE legacy_job_dispatch SET owner_notes=${all.join('\n')},updated_at=now() WHERE job=${jobId}::uuid`);
    return note;
  }
  // The owner's corrections to what a job needs (where, what equipment, how long).
  async function setJobDetails(jobRef, input = {}) {
    const { job, error, status } = await findJob(jobRef);
    if (!job) return { ok: false, status, error };
    const fields = {};
    if (input.zip !== undefined) { const zip = bounded(String(input.zip), 10); if (zip && !zipPoint(zip)) return { ok: false, status: 400, error: `ZIP code ${zip} is not one this page knows.` }; fields.zip = zip ? zipPoint(zip).zip : ''; }
    if (input.needs !== undefined) fields.needs = listOf(input.needs);
    if (input.minutes !== undefined) { const minutes = Number(input.minutes); if (!Number.isInteger(minutes) || minutes < 15 || minutes > 720) return { ok: false, status: 400, error: 'How long the job takes must be between 15 minutes and 12 hours.' }; fields.minutes = minutes; }
    await keep(job.id, fields);
    return { ok: true, ...(await describe(await consider(job))) };
  }

  // The tag Darla puts in a subject: the job, and (when she is asking about one person) who.
  // The owner's own name and business, for telling a signature from an instruction. The name comes from
  // the verified sender of the mail (the company record has no field for it); the rest from the record.
  async function ownSignature(sender = {}) {
    const names = new Set(), emails = new Set(), phones = new Set(), hosts = new Set();
    const person = cleanWords(String(sender.name || '').replace(/["<>]/g, ''));
    if (person && /\p{L}{2}/u.test(person) && !person.includes('@')) { names.add(person); const first = person.split(' ')[0]; if (first.length >= 2) names.add(first); }
    if (sender.address) emails.add(String(sender.address).toLowerCase());
    try {
      const record = await loadCompanyRecord({ getDb: db, env });
      const brand = companyBrand(record), facts = ownerFacts(record);
      if (brand.name) names.add(cleanWords(brand.name));
      if (brand.domain) hosts.add(String(brand.domain).toLowerCase().replace(/^www\./, ''));
      for (const address of [...facts.addresses, facts.signInEmail]) if (address) emails.add(String(address).toLowerCase());
      if (facts.mobile) phones.add(String(facts.mobile).replace(/\D/g, '').slice(-10));
      // The business's stationery contact: the phone, place, site and email Darla prints under her own mail
      // (lib/stationery/email.js prints DEFAULT_CONTACT for every company today), and any contact fields
      // the company record has.
      const company = record?.company || {}, contact = DEFAULT_CONTACT;
      for (const value of [company.phone, company.publicNumber, contact.phone]) if (value) phones.add(String(value).replace(/\D/g, '').slice(-10));
      for (const value of [company.email, contact.email]) if (value) emails.add(String(value).toLowerCase());
      for (const value of [company.website, company.domain, contact.website]) if (value) hosts.add(String(value).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''));
      for (const value of [company.place, company.city, company.address, contact.place]) if (value) { names.add(cleanWords(value)); for (const part of String(value).split(/\s*,\s*/)) if (cleanWords(part)) names.add(cleanWords(part)); }
    } catch { /* with no record, only the sender's own name is known */ }
    return { names, emails, phones, hosts };
  }
  // After the job id: "#xxxxxxxx" when she is asking about one person; "r<n>" on an Assigned notice and
  // "k<n>" on a "No change" notice, <n> being the assignment they are about. A reply is matched against
  // these, so an answer to an old message cannot act on a newer state of the job.
  const tagFor = (job, technician, mark = '') => `[Dispatch ${job.job_id}${technician ? ` #${String(technician).slice(0, 8)}` : ''}${mark ? ` ${mark}` : ''}]`;
  const revisionOf = async jobId => Number((await dispatchRow(jobId))?.revision || 0);
  // How to name someone in an example so it means one person: the first name, or the full name when two share it.
  const callName = (person, crew) => { const first = person.name.split(' ')[0]; return crew.filter(other => plainName(other.name).split(' ')[0] === plainName(first)).length > 1 ? person.name : first; };
  const reasonLine = entry => `${entry.name}${entry.truck ? ` (${entry.truck})` : ''}: ${entry.reasons.join('; ')}`;
  // The same facts in the shape the board and the emails read.
  async function describe(view) {
    return {
      id: view.job.id, jobId: view.job.job_id, customer: view.job.customer_name, service: view.job.service || '', address: view.job.address || '', status: view.job.status,
      zip: view.zip, needs: view.needs, needsListed: view.needsListed, minutes: view.minutes, when: view.when, scheduledAt: view.job.scheduled_at || null,
      assigned: view.assigned ? { id: view.assigned.id, name: view.assigned.name } : null, assignedAs: view.job.assigned_to || '', decidedBy: view.decidedBy,
      suggested: view.suggested ? { id: view.suggested.id, name: view.suggested.name } : null,
      ranked: view.ranked.map(entry => ({ id: entry.id, name: entry.name, truck: entry.truck, miles: entry.miles, eligible: entry.eligible, free: entry.free, missing: entry.missing, reasons: entry.reasons })),
      crewSize: view.crewSize,
      ownerNotes: String((await dispatchRow(view.job.id))?.owner_notes || '').split('\n').filter(Boolean),
    };
  }

  // A new job: work out who to send and ask the owner. Nothing is assigned here.
  async function onJobCreated(jobUuid, extras = {}) {
    const job = await jobRow(jobUuid);
    if (!job) return null;
    const fields = {};
    const zip = bounded(String(extras.zip ?? ''), 10) || zipIn(job.address);
    if (zip && zipPoint(zip)) fields.zip = zipPoint(zip).zip;
    if (extras.needs !== undefined && listOf(extras.needs).length) fields.needs = listOf(extras.needs);
    const minutes = Number(extras.duration_minutes ?? extras.minutes);
    if (Number.isInteger(minutes) && minutes >= 15 && minutes <= 720) fields.minutes = minutes;
    await keep(job.id, fields);
    const view = await consider(job);
    // A job created with a technician already named is the owner's own choice; it is recorded, not second-guessed.
    if (job.assigned_to) {
      const named = view.ranked.find(entry => entry.name.toLowerCase() === String(job.assigned_to).toLowerCase());
      if (named) await db().execute(sql`UPDATE legacy_job_dispatch SET technician=${named.id}::uuid,decided_by='named when the job was created',decided_at=now() WHERE job=${job.id}::uuid AND technician IS NULL`);
      return { asked: false, view };
    }
    if (!view.crewSize) return { asked: false, view };
    await keep(job.id, { suggested: view.suggested?.id || null });
    const others = view.ranked.filter(entry => entry.id !== view.suggested?.id);
    const body = [
      `${job.job_id}: ${job.customer_name}${job.service ? `, ${job.service}` : ''}`,
      [job.address, view.when || 'no time set yet'].filter(Boolean).join(' · '),
      view.needs.length ? `Needs: ${view.needs.join(', ')}${view.needsListed ? '' : ' (read from the job\'s wording)'}` : 'Needs: nothing special listed',
      '',
      view.suggested ? `Suggested: ${reasonLine(view.suggested)}` : 'Nobody on your crew fits this job as it stands. The reasons are below.',
      ...(view.suggested ? ['', `Send ${view.suggested.name}: open this and press Confirm`, links.confirm(job.id, view.suggested.id, view.assigned?.id || ''), `Or reply to this email with: yes`] : []),
      ...(others.length ? ['', view.suggested ? 'The others:' : 'Your crew:', ...others.map(entry => `- ${reasonLine(entry)}`), '', 'To send someone else, reply with their name, for example: send ' + others[0].name] : []),
      '', `See the whole board: ${links.board()}`,
      '', 'Distance is a straight line between ZIP code centres. It is not drive time and knows nothing about traffic. Nobody has been told anything yet.',
    ].join('\n');
    const to = await owners();
    if (to.length) { try { await mail({ to: to.length === 1 ? to[0] : to, idempotencyKey: `dispatch-ask:${job.id}`, subject: `${view.suggested ? `Send ${view.suggested.name} to ${job.customer_name}?` : `No technician fits ${job.customer_name}'s job`} ${tagFor(job, view.suggested?.id)}`, body }); } catch { /* the board still shows the job */ } }
    return { asked: Boolean(to.length), view };
  }

  // The owner's decision. A technician who is busy then is refused unless he says so plainly.
  async function assign(jobRef, technicianRef, { by = 'the owner', anyway = false, was } = {}) {
    await ensure();
    const found = await findJob(jobRef);
    if (!found.job) return { ok: false, status: found.status, error: found.error };
    const job = found.job;
    if (job.status === 'done') return { ok: false, status: 409, error: `${job.job_id} is already complete.` };
    // An older confirmation link must not send anyone to a job the owner has since cancelled.
    if (job.status === 'cancelled') return { ok: false, status: 409, error: `${job.job_id} was cancelled by the owner, so nobody was assigned. Reopen it in the workspace first if it is back on.` };
    // A job drafted from an accepted quote goes on the board when the owner schedules it.
    if (job.status === 'draft') return { ok: false, status: 409, error: `${job.job_id} is a draft from an accepted quote. Schedule it in the workspace first; nobody was assigned.` };
    const view = await consider(job);
    const named = view.ranked.find(item => item.id === technicianRef) ? { match: view.ranked.find(item => item.id === technicianRef) } : whoIs(technicianRef, view.ranked);
    if (named.several) return { ok: false, status: 409, error: `More than one person on your crew is called ${bounded(String(technicianRef), 60)}: ${named.several.map(person => person.name).sort((a, b) => plainName(a).localeCompare(plainName(b))).join(', ')}. Use the full name. Nothing was changed.` };
    const entry = named.match;
    if (!entry) return { ok: false, status: 404, error: `Nobody active on your crew is called "${bounded(String(technicianRef), 60)}".` };
    if (view.assigned?.id === entry.id) return { ok: true, already: true, jobId: job.job_id, technician: { id: entry.id, name: entry.name }, notified: false };
    // A confirmation carries who had the job when it was issued (`was`). If someone else has been
    // given the job since, the confirmation is from an earlier question and changes nothing.
    if (was !== undefined && (view.assigned?.id || '') !== (was || '')) return { ok: false, status: 409, superseded: true, error: `This link is from an earlier question. ${view.assigned ? `${view.assigned.name} has ${job.job_id} now` : `${job.job_id} has nobody assigned now`}. Nothing was changed.` };
    await keep(job.id, {});
    // The check and the write happen together, holding the technician's row: two confirmations at
    // the same moment cannot both find them free.
    const start = job.scheduled_at ? new Date(job.scheduled_at).toISOString() : null, minutes = view.minutes;
    const outcome = await db().transaction(async tx => {
      // The job's own row is held first and its holder read again: two owners giving one job to two
      // people at the same moment cannot both win, and the loser is not told the job is theirs.
      const holder = (await tx.execute(sql`SELECT technician FROM legacy_job_dispatch WHERE job=${job.id}::uuid FOR UPDATE`)).rows[0]?.technician || '';
      if (holder !== (view.assigned?.id || '')) return { moved: holder };
      await tx.execute(sql`SELECT id FROM legacy_technicians WHERE id=${entry.id}::uuid FOR UPDATE`);
      if (start && !anyway) {
        const clash = (await tx.execute(sql`SELECT j.job_id, j.scheduled_at, d.minutes FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE d.technician=${entry.id}::uuid AND j.status NOT IN ('done','cancelled') AND j.scheduled_at IS NOT NULL AND d.job <> ${job.id}::uuid AND j.scheduled_at < ${start}::timestamptz + make_interval(mins => ${minutes}) AND j.scheduled_at + make_interval(mins => d.minutes) > ${start}::timestamptz ORDER BY j.scheduled_at LIMIT 1`)).rows[0];
        if (clash) return { clash };
      }
      const written = (await tx.execute(sql`UPDATE legacy_job_dispatch SET technician=${entry.id}::uuid,decided_by=${bounded(by, 80)},decided_at=now(),revision=revision+1,updated_at=now() WHERE job=${job.id}::uuid RETURNING revision`)).rows[0];
      await tx.execute(sql`UPDATE legacy_jobs SET assigned_to=${entry.name},updated_at=now() WHERE id=${job.id}::uuid`);
      return { revision: Number(written?.revision || 1) };
    });
    if (outcome.moved !== undefined) {
      if (outcome.moved === entry.id) return { ok: true, already: true, jobId: job.job_id, technician: { id: entry.id, name: entry.name }, notified: false };
      const holderName = outcome.moved ? (await rows(sql`SELECT name FROM legacy_technicians WHERE id=${outcome.moved}::uuid`))[0]?.name : '';
      return { ok: false, status: 409, superseded: true, error: `${job.job_id} was changed at the same moment: ${holderName ? `${holderName} has it now` : 'nobody is assigned now'}. Nothing was changed.` };
    }
    if (outcome.clash) { const from = new Date(outcome.clash.scheduled_at).getTime(); return { ok: false, status: 409, busy: true, error: `${entry.name} is busy then: ${outcome.clash.job_id}, ${clock(from, zone)} to ${clock(from + Number(outcome.clash.minutes || 120) * 60000, zone)}. Nothing was changed.` }; }
    try { await db().execute(sql`INSERT INTO legacy_job_events(job,status,detail) VALUES (${job.id}::uuid,'assigned',${entry.name})`); } catch { /* the assignment is authoritative */ }
    // Whoever had the job before is told it is no longer theirs, once, so two trucks do not go to one job.
    const lost = view.assigned ? await tellLost(job, view.assigned.id, entry.name, outcome.revision, view.when) : null;
    // The technician is told once for each time the job becomes theirs (the revision), with the page that lists their jobs.
    const tech = (await rows(sql`SELECT * FROM legacy_technicians WHERE id=${entry.id}::uuid`))[0];
    let notified = false;
    if (tech?.email) {
      try {
        await mail({ to: tech.email, idempotencyKey: `dispatch-tell:${job.id}:${tech.id}:${outcome.revision}`, subject: `New job: ${job.customer_name}${view.when ? `, ${view.when}` : ''}`, body: [`${tech.name}, you have a new job.`, '', job.customer_name, job.service || '', job.address || '', view.when || 'Time to be confirmed', view.needs.length ? `Bring: ${view.needs.join(', ')}` : '', job.notes ? `Notes: ${job.notes}` : '', '', 'Your jobs:', links.crew(tech.id), '', 'This job:', links.job(job.id, tech.id)].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n') });
        notified = true;
      } catch { /* the assignment stands; the owner is told it was not emailed */ }
    }
    return { ok: true, jobId: job.job_id, technician: { id: entry.id, name: entry.name }, notified, revision: outcome.revision, hasEmail: Boolean(tech?.email), replaced: view.assigned?.name || '', lost, underWay: view.assigned ? await underWay(job) : null, missing: entry.missing };
  }
  // A job that is already under way: its status, and who had it when that was pressed (from the job's
  // own history: the last assignment recorded before the status change). Null when it has not started.
  async function underWay(job) {
    if (!job.status || job.status === 'scheduled') return null;
    let by = '';
    try { by = (await rows(sql`SELECT (SELECT a.detail FROM legacy_job_events a WHERE a.job=e.job AND a.status='assigned' AND a.id < e.id ORDER BY a.id DESC LIMIT 1) AS by FROM legacy_job_events e WHERE e.job=${job.id}::uuid AND e.status NOT IN ('assigned','scheduled') ORDER BY e.id DESC LIMIT 1`))[0]?.by || ''; } catch { /* the note is then given without a name */ }
    return { status: String(job.status).replace(/_/g, ' '), by };
  }
  // Take a job off whoever has it: nobody is assigned, and the person who had it is told once.
  async function unassign(jobRef, { by = 'the owner' } = {}) {
    await ensure();
    const found = await findJob(jobRef);
    if (!found.job) return { ok: false, status: found.status, error: found.error };
    const job = found.job, before = await dispatchRow(job.id);
    if (!before?.technician) return { ok: true, already: true, jobId: job.job_id };
    const written = (await db().execute(sql`UPDATE legacy_job_dispatch SET technician=NULL,decided_by=${bounded(by, 80)},decided_at=now(),revision=revision+1,updated_at=now() WHERE job=${job.id}::uuid RETURNING revision`)).rows[0];
    await db().execute(sql`UPDATE legacy_jobs SET assigned_to='',updated_at=now() WHERE id=${job.id}::uuid`);
    const lost = await tellLost(job, before.technician, '', Number(written?.revision || 1), when(job.scheduled_at, zone));
    return { ok: true, jobId: job.job_id, lost, underWay: await underWay(job) };
  }
  // What the owner is told about the person a job was taken from.
  const lostLine = result => !result.lost ? '' : ` ${result.lost.told ? `${result.lost.name} was emailed that it is no longer theirs.` : result.lost.hasEmail ? `The email telling ${result.lost.name} it is no longer theirs did not go out; tell them yourself.` : `${result.lost.name} has no email on file, so tell them yourself it is no longer theirs.`}${!result.underWay ? '' : plainName(result.underWay.by) === plainName(result.lost.name) ? ` Note: ${result.lost.name} had already marked it ${result.underWay.status}.` : result.underWay.by ? ` Note: the job is still marked ${result.underWay.status}, from when ${result.underWay.by} had it.` : ` Note: the job is already marked ${result.underWay.status}.`}`;

  // The person a job was taken from: emailed once per change of hands. Returns how it went, for the owner's notice.
  async function tellLost(job, technicianId, newName, revision, whenText) {
    const old = (await rows(sql`SELECT * FROM legacy_technicians WHERE id=${technicianId}::uuid`))[0];
    if (!old) return null;
    if (!old.email) return { name: old.name, told: false, hasEmail: false };
    try {
      await mail({ to: old.email, idempotencyKey: `dispatch-untell:${job.id}:${old.id}:${revision}`, subject: `No longer yours: ${job.customer_name}${whenText ? `, ${whenText}` : ''}`, body: [`${old.name}, this job is no longer yours.`, '', job.customer_name, job.service || '', job.address || '', whenText || '', '', `${newName ? `${newName} has it now.` : 'It has been taken off your list.'} Please do not go.`, '', 'Your jobs:', links.crew(old.id)].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n') });
      return { name: old.name, told: true, hasEmail: true };
    } catch { return { name: old.name, told: false, hasEmail: true }; }
  }
  // A technician's own link to a job (it carries `as`) is checked before the job page answers:
  // if the job has been given to someone else, they see that instead, and nothing they press counts.
  // A link that names no technician (the owner's own) is not touched. Returns a Response or null.
  async function gate(request) {
    const url = new URL(request.url);
    if (!url.searchParams.has('as')) return null;
    const mine = readOwnerToken(url.searchParams.get('as'), secret(), now()), pass = readOwnerToken(url.searchParams.get('token'), secret(), now());
    if (!mine || mine.scope !== 'dispatch-as' || !pass || pass.scope !== 'job' || !/^[0-9a-f-]{36}$/.test(String(pass.id || ''))) return null;
    const kept = await dispatchRow(pass.id);
    if (kept?.technician === mine.id) return null;
    const job = await jobRow(pass.id);
    const holder = kept?.technician ? (await rows(sql`SELECT name FROM legacy_technicians WHERE id=${kept.technician}::uuid`))[0] : null;
    return page('No longer your job', `<p class="kicker">Your jobs</p><h1>This job is no longer yours.</h1><p class="said warn" role="status">${esc(job ? `${job.customer_name}${job.address ? `, ${job.address}` : ''}. ` : '')}${esc(holder ? `${holder.name} has it now.` : job?.assigned_to ? `${job.assigned_to} has it now.` : 'It has been taken off your list.')} Please do not go. Nothing you press here is recorded.</p><p style="margin-top:14px"><a class="go" href="${esc(links.crew(mine.id))}">See your jobs</a></p>`, 410);
  }

  // The job route has its own "assign" action that writes only the name on the job. Dispatch records
  // the same person (or nobody, when the name is not on the crew list) so the board, the technician's
  // page and the free-or-busy check agree with it.
  async function syncNamed(jobId, name) {
    await ensure();
    const { job } = await findJob(jobId);
    if (!job) return false;
    const tech = whoIs(name, (await technicians()).filter(person => person.active)).match || null;
    await keep(job.id, {});
    const before = await dispatchRow(job.id);
    if ((before?.technician || null) === (tech?.id || null)) return true;
    const written = (await db().execute(sql`UPDATE legacy_job_dispatch SET technician=${tech?.id || null}::uuid,decided_by='assigned through the job route',decided_at=now(),revision=revision+1,updated_at=now() WHERE job=${job.id}::uuid RETURNING revision`)).rows[0];
    if (before?.technician) await tellLost(job, before.technician, String(name || '').trim(), Number(written?.revision || 1), when(job.scheduled_at, zone));
    return true;
  }
  const said = result => result.already ? `${result.technician.name} already has ${result.jobId}.`
    : `${result.technician.name} has ${result.jobId}${result.replaced ? ` (it was ${result.replaced}'s)` : ''}. ${result.notified ? `${result.technician.name} was emailed the job and the page that lists their jobs.` : result.hasEmail ? `The email to ${result.technician.name} did not go out; tell them yourself.` : `${result.technician.name} has no email on file, so nobody was emailed; tell them yourself.`}${result.missing?.length ? ` Note: their record does not list ${result.missing.join(', ')}.` : ''}${lostLine(result)}`;

  // The whole board for the owner's page.
  async function board() {
    await ensure();
    const crew = await technicians();
    const jobs = await rows(sql`SELECT * FROM legacy_jobs WHERE status NOT IN ('done','cancelled','draft') ORDER BY scheduled_at NULLS LAST, created_at DESC LIMIT 100`);
    const described = [];
    for (const job of jobs) described.push(await describe(await consider(job)));
    return {
      technicians: crew.map(tech => ({ id: tech.id, name: tech.name, email: tech.email, phone: tech.phone, homeZip: tech.home_zip, skills: tech.skills || [], equipment: tech.equipment || [], truck: tech.truck, active: tech.active, jobs: described.filter(job => job.assigned?.id === tech.id).map(job => ({ jobId: job.jobId, customer: job.customer, when: job.when })) })),
      jobs: described,
      note: 'Distance is a straight line between ZIP code centres. It is not drive time and knows nothing about traffic.',
    };
  }

  // An owner email about dispatch, read by rule. Returns null when the email is not about dispatch.
  //   a reply to Darla's question ("[Dispatch JOB-1]" in the subject): "yes", or a name, or "send Sam"
  //   a fresh instruction: "send Sam to JOB-1", "assign JOB-1 to Sam", "put Sam on JOB-1"
  async function fromOwnerEmail({ subject = '', text = '', sender = {} } = {}) {
    // Everything the owner wrote in this reply, and nothing they did not (see ownReply).
    const own = await ownSignature(sender), reply = ownReply(text, own), body = reply.body;
    // Darla's subjects carry the job and, when she asked about one person, the start of that person's key.
    const tag = /\[Dispatch ([A-Za-z0-9_.:-]{1,64})(?: #([0-9a-f]{8}))?(?: ([rk])(\d{1,9}))?\]/.exec(subject);
    const tagged = tag?.[1] || '', askedAbout = tag?.[2] || '', noticeKind = tag?.[3] || '', noticeRevision = Number(tag?.[4] || 0);
    // A fresh instruction is the whole reply and nothing more: "send Sam to JOB-63", "assign JOB-63 to Sam".
    const JOB = String.raw`((?=[A-Za-z0-9_.:-]*[\d-])[A-Za-z0-9_.:-]{2,64})`;
    const fresh = new RegExp(String.raw`^(?:send|assign|put|give|dispatch)\s+(.+?)\s+(?:to|on|for)\s+${JOB}(\s+anyway)?$`, 'iu').exec(body);
    const reversed = new RegExp(String.raw`^(?:assign|give)\s+${JOB}\s+to\s+(.+?)(\s+anyway)?$`, 'iu').exec(body);
    // A person's name is short and is not a document: "send Sam the invoice for JOB-61" is about an invoice.
    const personLike = words => { const said = String(words || '').trim(); return /^\p{L}[\p{L} .'()-]{0,60}$/u.test(said) && said.split(/\s+/).length <= 4 && !/(?<!\p{L})(?:the|a|an|invoice|quote|letter|report|memo|email|bill|photo|photos|estimate|draft|reminder|review|link|copy)(?!\p{L})/iu.test(said); };
    let job = null, technician = '', sayName = '', anyway = false, answersQuestion = false;
    const refuse = (jobId, words) => ({ outcome: 'dispatch-question', subject: `Not assigned: ${jobId}`, body: words });
    const pick = async (jobId, who, insist) => { const found = await findJob(jobId); if (found.job) { job = found.job; technician = who.trim(); sayName = technician.split(' ')[0]; anyway = Boolean(insist); return null; } return found.status === 409 ? refuse(jobId, found.error) : undefined; };
    if (reversed && personLike(reversed[2])) { const refused = await pick(reversed[1], reversed[2], reversed[3]); if (refused) return refused; }
    if (!job && fresh && personLike(fresh[1])) { const refused = await pick(fresh[2], fresh[1], fresh[3]); if (refused) return refused; }
    // The subject line of an answer: it says whether anyone has the job, and can itself be replied to.
    const answer = async (words, holder, askToken = '') => ({ outcome: 'dispatch-question', subject: `${holder ? 'No change' : 'Not assigned yet'}: ${job.job_id} ${tagFor(job, holder ? '' : askToken, holder ? `k${await revisionOf(job.id)}` : '')}`, body: words });
    const assignedNotice = async words => ({ outcome: 'dispatched', subject: `Assigned: ${job.job_id} ${tagFor(job, '', `r${await revisionOf(job.id)}`)}`, body: words });
    if (!job) {
      if (!tagged) return null;
      const found = await findJob(tagged);
      if (!found.job) return refuse(tagged, found.status === 409 ? found.error : `There is no job called ${tagged}. Nothing was changed.`);
      job = found.job;
      const crewNow = (await technicians()).filter(person => person.active);
      const view = await consider(job), holder = view.assigned || null;
      let form = replyForm(body, crewNow), stopped = null;
      // A whole answer on the first line ("Yes", "Sam Lee", "Undo") with more lines under it: those lines are
      // followed as a signature block only when every one of them is recognised as contact or stationery
      // (see signatureLine). Any other line means the reply is not a plain answer: nothing changes, Darla
      // quotes that line back and says how to answer plainly.
      if (form.kind === 'other' && reply.lines.length > 1) {
        const head = setAside(reply.lines[0]), first = replyForm(head.body.replace(/[\s,.;:!-]+$/, ''), crewNow);
        if (['yes', 'yesName', 'name', 'undo'].includes(first.kind) && !(first.kind === 'name' && first.bare && head.thanksFirst)) {
          const line = notSignature(reply.lines.slice(1), own);
          if (line) stopped = { first, said: reply.lines[0], line };
          else form = first;
        }
      }
      // Which of Darla's messages this answers: a question about one person, or a notice about one
      // assignment. `current` is false when the job has changed hands since that message.
      const revisionNow = await revisionOf(job.id);
      const current = noticeKind ? noticeRevision === revisionNow : false;
      const earlier = `That reply answers an earlier message of mine, from before ${holder ? `${holder.name} had ${job.job_id}` : `${job.job_id} was taken back`}.`;
      // Nothing was changed, said once and the same way every time, with how to change it.
      const stillAsked = !holder && askedAbout ? view.ranked.find(entry => entry.id.startsWith(askedAbout) && entry.eligible) : null;
      const unchanged = async (first = '', { note = false, after = '' } = {}) => {
        const lines = [`${first ? `${first} ` : ''}${holder ? `I didn't change anything. To move it, reply with just the name; to cancel, reply undo. ${holder.name} still has ${job.job_id}${view.when ? `, ${view.when}` : ''}.` : `I didn't change anything. Nobody has ${job.job_id} yet. To send someone, reply with just the name${stillAsked ? `, or reply yes to send ${stillAsked.name}` : ''}.`}`];
        if (after) lines.push('', after);
        // A question is answered with what Darla knows; a note is kept for the owner. Neither touches who is going.
        if (note && body.includes('?')) lines.push('', `How your crew looks for ${job.job_id}${view.when ? `, ${view.when}` : ''}:`, ...view.ranked.slice(0, 6).map(reasonLine));
        else if (note && body && !form.acknowledged) { const saved = await keepOwnerNote(job.id, body); if (saved) lines.push('', `I kept your note with ${job.job_id} on the dispatch board: "${saved}". It did not change the job's address, its time or who is going.`); }
        return answer(lines.join('\n'), holder, stillAsked ? askedAbout : '');
      };
      if (stopped) {
        // Say what was read and the one plain reply that does what the first line asked.
        const plainly = holder
          ? (stopped.first.kind === 'undo' ? 'To take it back, reply with just undo.' : stopped.first.person && stopped.first.person.id !== holder.id ? `To send ${stopped.first.person.name} instead, reply with just the name.` : `${holder.name} still has ${job.job_id}. To move it, reply with just the name; to cancel, reply undo.`)
          : stopped.first.kind === 'name' ? `To send ${stopped.first.person.name}, reply with just the name.`
          : stillAsked ? `To send ${stillAsked.name}, reply with just yes.` : 'To send someone, reply with just the name.';
        const lines = [`I didn't change anything. Under "${bounded(stopped.said, 60)}" you wrote:`, '', `"${bounded(stopped.line, 160)}"`, '', `That is not a signature, so I read it as something you want first, and ${holder ? `${holder.name} still has ${job.job_id}` : `nobody has ${job.job_id} yet`}. ${plainly}`];
        // The note is the answer and what the owner said under it, without the signature around it.
        const saved = await keepOwnerNote(job.id, [stopped.said, ...notSignature(reply.lines.slice(1), own, { all: true })].join(' '));
        if (saved) lines.push('', `I kept your note with ${job.job_id} on the dispatch board: "${saved}".`);
        return answer(lines.join('\n'), holder, stillAsked ? askedAbout : '');
      }
      if (form.kind === 'empty') {
        // A thank-you and nothing else (his own signature aside) needs no answer.
        return holder && reply.thanked ? { outcome: 'dispatch-noted', silent: true } : unchanged();
      }
      if (form.kind === 'yes') { if (holder && !askedAbout) return { outcome: 'dispatch-noted', silent: true }; answersQuestion = true; }
      // "Yes Sam Ortiz" is a yes to the question about Sam Ortiz, and to no other question.
      else if (form.kind === 'yesName') {
        if (holder?.id === form.person.id) return { outcome: 'dispatch-noted', silent: true };
        if (!askedAbout || !form.person.id.startsWith(askedAbout)) return unchanged(askedAbout ? `That yes is under my question about someone else, and it names ${form.person.name}.` : `I had not asked about ${form.person.name}.`);
        answersQuestion = true; anyway = form.anyway;
      }
      // A bare name straight after a thank-you ("Thanks, Sam Lee") is who is being thanked.
      else if (form.kind === 'name' && form.bare && reply.thanksFirst) return unchanged(`I read "${form.person.name}" as who you were thanking, not as who to send.`);
      else if (form.kind === 'name') { technician = form.person.id; sayName = callName(form.person, crewNow); anyway = form.anyway; }
      else if (form.kind === 'several') return unchanged(`More than one person on your crew is called ${form.said}: ${form.people.map(person => person.name).sort((a, b) => plainName(a).localeCompare(plainName(b))).join(', ')}. Use the full name.`);
      else if (form.kind === 'unknown') return unchanged(`Nobody active on your crew is called "${bounded(form.said, 60)}".`);
      else if (form.kind === 'undo') {
        if (!holder) return unchanged(`Nobody has ${job.job_id}, so there was nothing to undo.`);
        // An undo acts only on the notice it answers: the Assigned notice (or, for the word "undo" itself,
        // the "No change" notice) for the assignment that still stands. A no to a question, to an older
        // notice, or to a message that does not say which assignment it was about, changes nothing.
        if (!noticeKind || !current) return unchanged(noticeKind || askedAbout ? earlier : 'I could not tell which of my messages that answers.');
        if (form.bare && noticeKind !== 'r') return unchanged();
        // Taking it back without naming anyone: nobody goes until the owner says who.
        const taken = await unassign(job.id, { by: 'the owner, by email' });
        const next = (await consider(job)).ranked.find(entry => entry.eligible && entry.id !== holder.id) || null;
        return { outcome: 'dispatch-question', subject: `Not assigned: ${job.job_id} ${tagFor(job)}`, body: `Nobody has ${job.job_id} now (it was ${holder.name}'s).${lostLine(taken)}\n\nWho should go? Reply with a name${next ? `, for example: send ${callName(next, crewNow)}` : ''}.` };
      }
      else return unchanged('', { note: true });
    }
    const holderNow = async () => (await consider(job)).assigned || null;
    const question = (job_, words, technicianId) => ({ outcome: 'dispatch-question', subject: `Not assigned${technicianId ? ' yet' : ''}: ${job_.job_id} ${tagFor(job_, technicianId)}`, body: words });
    if (answersQuestion) {
      const kept = await dispatchRow(job.id);
      const view = await consider(job);
      const next = view.suggested;
      // Asking again: nothing is assigned, the new question names its own person, and the next yes means them.
      const askAgain = async (lead, orInsist = '') => { await keep(job.id, { suggested: next?.id || null }); return question(job, `${lead} Nothing was changed.\n\n${next ? `Now suggested: ${reasonLine(next)}\nReply yes to send ${next.name}${orInsist ? `, or reply: ${orInsist}` : ''}.` : `Nobody on your crew fits ${job.job_id} right now.${orInsist ? ` To go ahead all the same, reply: ${orInsist}.` : ' Reply with a name to send them anyway.'}`}`, next?.id); };
      // A yes is an answer to one question about one person. It is never taken as a yes to anyone else.
      if (!askedAbout) return askAgain('I could not tell which of my questions that yes answers.');
      if (view.assigned) { const crew = (await technicians()).filter(person => person.active), example = view.ranked.find(entry => entry.id !== view.assigned.id); return String(view.assigned.id).startsWith(askedAbout) ? assignedNotice(`${view.assigned.name} already has ${job.job_id}.`) : answer(`${view.assigned.name} already has ${job.job_id}, so that yes changed nothing. To move it, reply with just the name${example ? `, for example: ${callName(example, crew)}` : ''}; to cancel, reply undo.`, view.assigned); }
      const asked = view.ranked.find(entry => entry.id.startsWith(askedAbout));
      if (!asked) { const gone = (await rows(sql`SELECT name FROM legacy_technicians WHERE id::text LIKE ${`${askedAbout}%`}`))[0]; return askAgain(`${gone?.name || 'The person I asked about'} is no longer on your crew list.`); }
      if (kept?.suggested && !String(kept.suggested).startsWith(askedAbout)) return askAgain(`That yes answers my earlier question about ${asked.name}, and I have asked about someone else since.`, asked.free ? '' : `send ${asked.name.split(' ')[0]} anyway`);
      if (!asked.eligible && !anyway) { const why = asked.reasons.filter(reason => /^(busy then|does not have)/.test(reason)).join('; ') || 'no longer a fit'; return askAgain(`Things changed since I asked: ${asked.name} is now ${why}.`, `send ${asked.name.split(' ')[0]} anyway`); }
      technician = asked.id; sayName = asked.name.split(' ')[0];
    }
    const result = await assign(job.id, technician, { by: 'the owner, by email', anyway });
    if (!result.ok) return answer(`${result.error}${result.busy ? ` To send them all the same, reply: send ${sayName || 'them'} anyway.` : ''}`, await holderNow());
    return assignedNotice(said(result));
  }

  return { ensure, technicians, saveTechnician, setJobDetails, onJobCreated, assign, unassign, syncNamed, gate, said, board, consider, describe, fromOwnerEmail, links, jobRow, zone };
}

// ---- the owner's board API (session) --------------------------------------------------------
export function createOwnerDispatchHandler({ dispatcher, requireOwner } = {}) {
  return async request => {
    try {
      await requireOwner(request);
      if (request.method === 'GET') return json(await dispatcher.board());
      if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
      const origin = request.headers.get('origin');
      if (origin && origin !== new URL(request.url).origin) return json({ error: 'Use this from your workspace.' }, 403);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 16000) return json({ error: 'Too large.' }, 413);
      let input; try { input = JSON.parse(raw); } catch { return json({ error: 'Invalid request.' }, 400); }
      if (input.action === 'technician') { const saved = await dispatcher.saveTechnician(input); return saved.ok ? json({ ok: true, board: await dispatcher.board() }) : json({ error: saved.error }, saved.status); }
      if (input.action === 'job') { const saved = await dispatcher.setJobDetails(input.job || input.job_id, input); return saved.ok ? json({ ok: true, board: await dispatcher.board() }) : json({ error: saved.error }, saved.status); }
      if (input.action === 'assign') {
        const result = await dispatcher.assign(input.job || input.job_id, input.technician_id, { by: 'the owner, on the board', anyway: input.anyway === true });
        return result.ok ? json({ ok: true, said: dispatcher.said(result), board: await dispatcher.board() }) : json({ error: result.error, busy: Boolean(result.busy) }, result.status);
      }
      return json({ error: 'Unknown action.' }, 400);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      return json({ error: status === 401 || status === 403 ? error.message : 'The dispatch board could not be loaded.' }, status);
    }
  };
}

// ---- signed pages: the owner's confirm step and the technician's own list --------------------
const PAGE_STYLE = `:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f3f0e7;color:#19362d;font:17px/1.5 Georgia,'Times New Roman',serif}main{max-width:680px;margin:0 auto;padding:28px 18px 48px}
.kicker{font:11px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.16em;text-transform:uppercase;color:#57695e;margin:0 0 10px}h1{font-weight:400;font-size:30px;line-height:1.15;margin:0 0 6px}h2{font-weight:400;font-size:21px;margin:0 0 4px}
p{margin:6px 0;overflow-wrap:anywhere}.card{background:#fffcf5;border:1px solid #d0cec2;padding:20px;margin:18px 0;box-shadow:0 8px 22px #1b362d0d}.muted{color:#57695e;font-size:15px}
ul{margin:8px 0 0;padding-left:20px}li{margin:4px 0}.go{display:block;width:100%;padding:16px 18px;background:#1d4035;color:#fff;border:1px solid #1d4035;font:inherit;font-size:18px;text-align:center;text-decoration:none;cursor:pointer;transition:background-color 200ms cubic-bezier(.2,.8,.2,1),transform 200ms cubic-bezier(.2,.8,.2,1)}
.go:hover{background:#163228}.go:active{transform:translateY(1px)}.go:focus-visible,a:focus-visible{outline:3px solid #b48248;outline-offset:3px}.quiet{background:#fffcf5;color:#19362d;border-color:#b6b8ab}.said{border-left:3px solid #1d4035;padding:10px 14px;background:#eef3ee}.warn{border-left-color:#942e25;background:#f7e9e6}
.when{font-size:19px}.tag{display:inline-block;font:12px/1 ui-monospace,Menlo,monospace;letter-spacing:.06em;padding:6px 8px;border:1px solid #b6b8ab;margin:6px 6px 0 0}
@media (prefers-reduced-motion:reduce){.go{transition:none}}@media (min-width:700px){main{padding-top:56px}h1{font-size:38px}}`;
const page = (title, html, status = 200) => new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>${PAGE_STYLE}</style><main>${html}</main></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

export function createDispatchLinkHandler({ dispatcher, getDb, env = process.env, now = Date.now } = {}) {
  const read = (token, scope) => { const data = readOwnerToken(token, env.RECEPTIONIST_SESSION_SECRET, now()); return data && data.scope === scope && /^[0-9a-f-]{36}$/.test(String(data.id || '')) ? data : null; };
  const confirmPage = async (access, token, message = '', done = false) => {
    const job = await dispatcher.jobRow(access.id);
    if (!job) return page('Job not found', '<p class="kicker">Dispatch</p><h1>Job not found</h1>', 404);
    const view = await dispatcher.describe(await dispatcher.consider(job));
    const entry = view.ranked.find(item => item.id === access.tech);
    const facts = `<div class="card"><h2>${esc(view.customer)}</h2><p>${esc(view.service || 'Service not supplied')}</p><p>${esc(view.address || 'Address not supplied')}</p><p class="when">${esc(view.when || 'No time set yet')}</p>${view.needs.length ? `<p>${view.needs.map(need => `<span class="tag">${esc(need)}</span>`).join('')}</p>` : ''}</div>`;
    if (!entry) return page('Dispatch', `<p class="kicker">Dispatch · ${esc(view.jobId)}</p><h1>That technician is no longer on your crew list.</h1>${facts}<p><a class="go quiet" href="${esc(dispatcher.links.board())}">Open the dispatch board</a></p>`, 409);
    const assigned = view.assigned?.id === entry.id;
    const busy = !entry.free && !assigned;
    // Someone else has been given the job since this link was made: say so, and offer nothing to press.
    if (!assigned && (view.assigned?.id || '') !== (access.was || '')) return page('Dispatch', `<p class="kicker">Dispatch · ${esc(view.jobId)}</p><h1>This link is from an earlier question.</h1><p class="said warn" role="status">${esc(message || `${view.assigned ? `${view.assigned.name} has ${view.jobId} now` : `${view.jobId} has nobody assigned now`}. Nothing was changed.`)}</p>${facts}<p><a class="go quiet" href="${esc(dispatcher.links.board())}">Open the dispatch board</a></p>`, message ? 409 : 200);
    return page('Dispatch', `<p class="kicker">Dispatch · ${esc(view.jobId)}</p><h1>${assigned ? `${esc(entry.name)} has this job.` : `Send ${esc(entry.name)}?`}</h1>
      ${message ? `<p class="said${done ? '' : ' warn'}" role="status">${esc(message)}</p>` : ''}${facts}
      <div class="card"><h2>${esc(entry.name)}${entry.truck ? ` · ${esc(entry.truck)}` : ''}</h2><ul>${entry.reasons.map(reason => `<li>${esc(reason)}</li>`).join('')}</ul></div>
      ${assigned ? '' : `<form method="post"><input type="hidden" name="confirm" value="${esc(token)}">${busy ? '<input type="hidden" name="anyway" value="1">' : ''}<button class="go" type="submit">${busy ? `Send ${esc(entry.name)} anyway` : `Confirm: send ${esc(entry.name)}`}</button></form>`}
      <p style="margin-top:12px"><a class="go quiet" href="${esc(dispatcher.links.board())}">${assigned ? 'Open the dispatch board' : 'Choose someone else on the board'}</a></p>
      <p class="muted">Distance is a straight line between ZIP code centres, not drive time. ${assigned ? '' : 'Nobody is told anything until you confirm.'}</p>`);
  };
  const crewPage = async access => {
    const tech = (await getDb().execute(sql`SELECT * FROM legacy_technicians WHERE id=${access.id}::uuid`)).rows[0];
    if (!tech || !tech.active) return page('Your jobs', '<p class="kicker">Your jobs</p><h1>This link is no longer in use.</h1><p>Ask the office for a new one.</p>', 410);
    const jobs = (await getDb().execute(sql`SELECT j.*, d.needs, d.minutes FROM legacy_job_dispatch d JOIN legacy_jobs j ON j.id=d.job WHERE d.technician=${tech.id}::uuid AND j.status NOT IN ('done','cancelled','draft') ORDER BY j.scheduled_at NULLS LAST, j.created_at LIMIT 50`)).rows;
    const time = value => { const view = value ? new Date(value) : null; if (!view || Number.isNaN(view.getTime())) return 'Time to be confirmed'; const part = options => view.toLocaleString('en-US', { timeZone: dispatcher.zone, ...options }); return `${part({ weekday: 'long', month: 'long', day: 'numeric' })} at ${part({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}`; };
    return page(`${tech.name}: your jobs`, `<p class="kicker">Your jobs</p><h1>${esc(tech.name)}</h1><p class="muted">${jobs.length ? `${jobs.length} job${jobs.length === 1 ? '' : 's'} assigned to you, soonest first.` : 'Nothing is assigned to you right now.'}</p>
      ${jobs.map(job => `<div class="card"><p class="when">${esc(time(job.scheduled_at))}</p><h2>${esc(job.customer_name)}</h2><p>${esc(job.service || 'Service not supplied')}</p><p>${esc(job.address || 'Address not supplied')}</p>${job.customer_phone ? `<p>${esc(job.customer_phone)}</p>` : ''}${(job.needs || []).length ? `<p>${job.needs.map(need => `<span class="tag">${esc(need)}</span>`).join('')}</p>` : ''}${job.notes ? `<p class="muted">Notes: ${esc(job.notes)}</p>` : ''}<p class="muted">Status: ${esc(String(job.status).replace('_', ' '))}</p><p style="margin-top:12px"><a class="go" href="${esc(dispatcher.links.job(job.id, tech.id))}">Open job</a></p></div>`).join('')}
      <p class="muted">Keep this page: it always shows what is assigned to you. Each job opens the page where you mark the steps.</p>`);
  };
  return async request => {
    try {
      await dispatcher.ensure();
      const url = new URL(request.url);
      if (request.method === 'GET') {
        if (url.searchParams.has('crew')) { const access = read(url.searchParams.get('crew'), 'dispatch-crew'); return access ? crewPage(access) : page('Your jobs', '<p class="kicker">Your jobs</p><h1>This link is not valid.</h1><p>Ask the office for a new one.</p>', 401); }
        const access = read(url.searchParams.get('confirm'), 'dispatch-confirm');
        if (!access || !/^[0-9a-f-]{36}$/.test(String(access.tech || ''))) return page('Dispatch', '<p class="kicker">Dispatch</p><h1>This link is not valid or has expired.</h1>', 401);
        return confirmPage(access, url.searchParams.get('confirm'));
      }
      if (request.method !== 'POST') return json({ error: 'GET or POST required.' }, 405);
      if (Number(request.headers.get('content-length') || 0) > 8000) return json({ error: 'Too large.' }, 413);
      const form = await request.formData();
      const token = String(form.get('confirm') || '');
      const access = read(token, 'dispatch-confirm');
      if (!access || !/^[0-9a-f-]{36}$/.test(String(access.tech || ''))) return page('Dispatch', '<p class="kicker">Dispatch</p><h1>This link is not valid or has expired.</h1>', 401);
      const result = await dispatcher.assign(access.id, access.tech, { by: 'the owner, from the email link', anyway: form.get('anyway') === '1', was: access.was || '' });
      return confirmPage(access, token, result.ok ? dispatcher.said(result) : result.error, result.ok);
    } catch { return page('Dispatch', '<p class="kicker">Dispatch</p><h1>That could not be done just now.</h1><p>Nothing was changed. Try again in a moment.</p>', 500); }
  };
}

// ---- the job route, with dispatch behind it ---------------------------------------------------
// Every job is created through one route (a call, the chat, the owner). This wraps that route:
// when it reports a new job, dispatch works out who to send and asks the owner. The job handler
// itself is not changed, and a fault here never fails the job that was just created.
export function withDispatch(jobs, dispatcher, { log = entry => console.info(JSON.stringify(entry)) } = {}) {
  return async request => {
    const creating = request.method === 'POST' && request.headers.get('content-type')?.includes('application/json');
    const copy = creating ? request.clone() : null;
    // A technician's own link is checked first: a job that has been given to someone else does not open or move for them.
    if (!creating && dispatcher.gate) { try { const refused = await dispatcher.gate(request); if (refused) return refused; } catch (error) { log({ event: 'dispatch_gate_failed', error: String(error?.message || error).slice(0, 120) }); } }
    const response = await jobs(request);
    if (!creating || response.status !== 200) return response;
    try {
      const created = await response.clone().json();
      const input = await copy.json().catch(() => ({}));
      if (created?.ok && input.action === 'assign' && created.job_id) { await dispatcher.syncNamed(created.job_id, created.technician); return response; }
      if (!created?.ok || !created.id || created.status !== 'scheduled') return response;
      await dispatcher.onJobCreated(created.id, { zip: input.zip, needs: input.needs, duration_minutes: input.duration_minutes });
    } catch (error) { log({ event: 'dispatch_after_job_failed', error: String(error?.message || error).slice(0, 120) }); }
    return response;
  };
}
