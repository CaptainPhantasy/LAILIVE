import { adPlatform } from './lead-source.js';

// Two facts only the owner knows, told to Darla in a plain email:
//   "spent 300 on google ads in november"      what an ad cost, by month
//   "812-555-0199 is the google ads number"    which ad a phone number is printed on
// They are read by rule, with no model: money and attribution must not depend on a
// guess. A line that is clearly one of these but leaves something out ("spent 300 on
// google ads", with no month) is answered with a question, and nothing is recorded.
// Anything else is not for this reader and goes on to Darla's usual reading: a question,
// a note about a contact, a purchase that is not advertising.

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_WORD = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const MONEY = String.raw`\$?\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?:\s?(?:dollars|bucks|usd))?`;
// A whole phone-like token: everything from its first digit (or +) to its last, so an extra
// digit or a foreign number is seen as what it is instead of being cut down to ten digits.
const PHONE_TOKEN = /(?<![\w+])(\+?\(?\d[\d\s().-]{5,}\d)(?![\w])/;
// Words that mean the line is about a document or a customer, not an ad.
const NOT_AN_AD = /\b(invoice|quote|letter|report|memo|draft|estimate|customer|client|approve|send|email|bill)\b/i;
const FILLER = /^(?:(?:hi|hey|hello|darla|please|pls|fyi|note|also|and|ok|okay)\b[\s,.!:;-]*)+/i;
// A question, or a second request riding on the line, is not a statement of fact.
const NOT_A_STATEMENT = /\?|\b(?:can you|could you|would you|will you|did i|do i|is that|right|i think|maybe|about|around|roughly|approx\w*|check|confirm|remind|should)\b/i;

const monthName = month => { const [y, m] = month.split('-').map(Number); return `${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)} ${y}`; };
const dollars = cents => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = n => String(n).padStart(2, '0');
const family = label => String(label || '').replace(/\s*\(.*$/, '').trim().toLowerCase();

// His words for a source, as the reports name it: a platform by its report name, anything
// else in his own words. '' when the words name nothing ("the number", "ad spend").
export function adSourceName(words) {
  const said = String(words || '').replace(/[’']s\b/g, '').replace(/\s+/g, ' ').replace(/^(?:the|my|our)\s+/i, '').trim();
  if (!said || /^(?:the|my|our|his|her|your|this|that|it|a|an|cell|mobile|phone|office|home|work|fax|new|main|tracking|business|ads?|ad spend|advertising|spend|total|marketing)$/i.test(said)) return '';
  return adPlatform(said) || said.replace(/\b[a-z]/g, letter => letter.toUpperCase()).slice(0, 80);
}

// Whether his words name advertising. The whole name must be a platform ("google ads",
// "facebook"), or it must say what kind of ad it is ("yard signs", "the mailer", "radio"),
// or be a source the system already knows. A platform's name inside something else
// ("Google Workspace") does not count.
const AD_KIND = /\b(?:ads?|advert\w*|signs?|billboards?|mailers?|postcards?|flyers?|door\s?hangers?|radio|tv|newspaper|magazine|coupons?|sponsor\w*|banners?|booth|truck\s+wrap|vehicle\s+wrap|seo|ppc)\b/i;
const AD_VENDOR = /^(?:yelp|nextdoor|angi|angie'?s list|thumbtack|homeadvisor|youtube|tiktok|linkedin|valpak|craigslist)(?:\s+ads?)?$/i;
export function namesAnAd(words, known = []) {
  const said = String(words || '').replace(/\s+/g, ' ').replace(/^(?:the|my|our)\s+/i, '').trim();
  if (!said) return false;
  return Boolean(adPlatform(said)) || AD_VENDOR.test(said) || AD_KIND.test(said) || known.some(label => family(label) === family(adSourceName(said)));
}

// The month a phrase names, as YYYY-MM, in the owner's own calendar. A month named
// without a year is the most recent one that is not in the future.
export function readMonth(phrase, { today = new Date(), timeZone = 'America/Indiana/Indianapolis' } = {}) {
  const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(today).split('-').map(Number);
  const text = String(phrase || '').toLowerCase();
  if (/\bthis month\b|\bso far\b/.test(text)) return `${year}-${pad(month)}`;
  if (/\blast month\b/.test(text)) return month === 1 ? `${year - 1}-12` : `${year}-${pad(month - 1)}`;
  const numeric = /\b(20\d{2})-(0[1-9]|1[0-2])\b/.exec(text) || null;
  if (numeric) return `${numeric[1]}-${numeric[2]}`;
  const slash = /\b(0?[1-9]|1[0-2])\/(20\d{2})\b/.exec(text);
  if (slash) return `${slash[2]}-${pad(Number(slash[1]))}`;
  const named = new RegExp(String.raw`\b(${MONTH_WORD})\b\.?(?:,?\s+(20\d{2}))?`, 'i').exec(text);
  if (!named) return '';
  const index = MONTHS.findIndex(name => name.startsWith(named[1].slice(0, 3).toLowerCase())) + 1;
  if (named[2]) return `${named[2]}-${pad(index)}`;
  return `${index > month ? year - 1 : year}-${pad(index)}`;
}
const MONTH_SOURCE = String.raw`\b(?:(?:in|for|during)\s+)?(?:this month|last month|so far(?: this month)?|${MONTH_WORD}\.?(?:,?\s+20\d{2})?|20\d{2}-(?:0[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])\/20\d{2})\b`;

// One line read as an ad fact. Returns null (not one), a fact, or a question to ask back.
function readLine(raw, options) {
  const known = options.knownSources || [];
  const line = raw.trim().replace(FILLER, '').replace(/[.!]+$/, '').trim();
  if (!line || line.length > 200) return null;
  if (NOT_A_STATEMENT.test(line)) return null;

  // --- a phone number tied to an ad ---
  const token = PHONE_TOKEN.exec(line);
  const aboutNumber = /\b(?:number|line)\b/i.test(line) || /\bcalls?\s+to\b/i.test(line);
  if (!token && /\b\d{3}[\s.-]\d{4}\b/.test(line) && /\b(?:number|line)\b/i.test(line) && !NOT_AN_AD.test(line) && /\b(?:ads?|tracking)\b/i.test(line)) return { kind: 'ask', question: 'I need the area code too. Send it like this: 812-555-0199 is the Google Ads number.' };
  if (token && aboutNumber && !NOT_AN_AD.test(line) && token[1].replace(/\D/g, '').length >= 7) {
    const digits = token[1].replace(/\D/g, '');
    const rest = line.replace(token[0], ' ').replace(/\s+/g, ' ').trim();
    // "X is the google ads number" / "the yard sign number is X" / "calls to X are from the mailer"
    // / "X is the tracking number for the chamber ad" / "use X for google ads"
    const named = /^(?:is|=|:)?\s*(?:the\s+|my\s+|our\s+)?(?:tracking\s+)?(?:phone\s+)?(?:number|line)\s+(?:for|on)\s+(?:the\s+|my\s+|our\s+)?(.+)$/i.exec(rest)
      || /^(?:is|=|:)?\s*(?:for\s+)?(?:the\s+|my\s+|our\s+)?(.+?)\s+(?:tracking\s+)?(?:phone\s+)?(?:number|line)$/i.exec(rest)
      || /^(?:the\s+|my\s+|our\s+)?(.+?)\s+(?:tracking\s+)?(?:phone\s+)?(?:number|line)\s+(?:is|=|:)$/i.exec(rest)
      || /^calls?\s+to\s+(?:are|is|come|came)?\s*(?:from|for)\s+(?:the\s+|my\s+|our\s+)?(.+)$/i.exec(rest)
      || /^(?:use|track)\s+(?:for|as)\s+(?:the\s+|my\s+|our\s+)?(.+?)(?:\s+(?:number|line|calls?))?$/i.exec(rest);
    const words = (named?.[1] || '').replace(/^is\s+(?:the\s+)?/i, '');
    const source = adSourceName(words);
    // Only an ad's number is for this reader. "The electrician's number is ..." is a contact
    // note; it must never relabel a tracking line. He can always say "tracking number".
    const meansAnAd = source ? namesAnAd(words, known) || /\btracking\b/i.test(line) : /\b(?:tracking|ads?)\b/i.test(line);
    if (!meansAnAd) return null;
    // Ten digits, or eleven starting with 1. Anything else is not cut down to fit.
    const number = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits[0] === '1' ? `+${digits}` : '';
    if (!number || /^\+(?!1)/.test(token[1].trim())) return { kind: 'ask', question: `"${token[1].trim()}" is not a number I can use: it needs to be a US number with its area code, ten digits. Send it like this: 812-555-0199 is the Google Ads number.` };
    if (!source) return { kind: 'ask', question: `Which ad is ${number} printed on? Reply like this: ${token[1].trim()} is the yard sign number.` };
    return { kind: 'number', number, source };
  }
  if (NOT_AN_AD.test(line)) return null;

  // --- what an ad cost ---
  const months = [...line.matchAll(new RegExp(MONTH_SOURCE, 'gi'))];
  const month = months[0] || null;
  const body = months.reduce((text, found) => text.replace(found[0], ' '), line).replace(/\s+(?:and|&|through|thru|to|-)\s*$/i, ' ').replace(/\s+/g, ' ').trim();
  // "spent 300 on google ads" / "ad spend 300 for facebook" / "paid 80 for yard signs"
  const spent = new RegExp(String.raw`^(?:i\s+|we\s+)?(?:spent|spend|paid|ad\s+spend(?:\s+(?:was|is|of))?|put)\s+${MONEY}\s+(?:on|for|into|in|toward|towards)\s+(.+)$`, 'i').exec(body);
  // "google ads was 300" / "facebook cost 120" / "yard signs: 80"
  const cost = new RegExp(String.raw`^(.+?)\s+(?:ad\s+)?(?:spend\s+)?(?:was|were|is|cost|costs|came to|ran|total(?:ed|led)?)\s+${MONEY}$`, 'i').exec(body)
    || new RegExp(String.raw`^(.+?)\s*[:=]\s*${MONEY}$`, 'i').exec(body);
  // "300 on google ads" / "300 for facebook"
  const bare = new RegExp(String.raw`^${MONEY}\s+(?:on|for)\s+(.+)$`, 'i').exec(body);
  const amounts = body.match(new RegExp(MONEY, 'g')) || [];
  // "spent 3 hours on the Becker job" is time, not money.
  if (new RegExp(String.raw`${MONEY}\s+(?:hours?|hrs?|days?|minutes?|mins?|weeks?|calls?|jobs?|people|guys|trucks?)\b`, 'i').test(body) && !/\$/.test(body)) return null;
  const declared = /\b(?:ad\s+spend|advertising)\b/i.test(line);
  const example = 'spent 300 on Google Ads in November';
  const many = `"${raw.trim()}" has more than one amount. Send one line for each ad, like this: ${example}.`;
  const hit = spent ? { amount: spent[1], source: spent[2] } : cost ? { amount: cost[2], source: cost[1] } : bare && month ? { amount: bare[1], source: bare[2] } : null;
  if (!hit) {
    if (/\b(?:ad\s+spend|spent|advertising)\b/i.test(line) && amounts.length > 1) return { kind: 'ask', question: many };
    if (/\b(?:ad\s+spend|spent|advertising)\b/i.test(line) && amounts.length && !spent) return { kind: 'ask', question: `I could not tell which ad "${raw.trim()}" is about. Send it like this: ${example}.` };
    return null;
  }
  // The source is a short name. Punctuation or a clause in it means the line says more than a fact.
  if (/[,;:?]/.test(hit.source) || hit.source.trim().split(/\s+/).length > 6) return null;
  const source = adSourceName(hit.source.replace(/\s+(?:ads?\s+)?(?:spend|budget)$/i, m => /ads/i.test(m) ? ' ads' : ''));
  const amount = Number(String(hit.amount).replace(/,/g, ''));
  // "ad spend was 300": spend, but on what?
  if (!source) return /\b(?:ad\s+spend|spent|advertising|ads)\b/i.test(line) ? { kind: 'ask', question: `Which ad was the ${dollars(Math.round(amount * 100))} for? Send it like this: spent ${hit.amount} on Google Ads in November.` } : null;
  // "google ads was 300" with no month and no spend word could be about anything; it is only read as spend with a month.
  if (!spent && !month) return null;
  // Money is only recorded against something that is plainly advertising. "The gutter job was 400 this
  // month" is left to Darla's usual reading; "spent 300 on Google Workspace this month" is asked about,
  // because he did say spent. Saying "ad spend" outright settles it.
  if (!declared && !namesAnAd(hit.source, known)) return spent ? { kind: 'ask', question: `I record what you spend on advertising, and I did not recognise "${source}" as an ad. If it is one, send: ad spend ${hit.amount} on ${hit.source.trim()}${month ? ` ${month[0].trim()}` : ' in November'}. Nothing was recorded.` } : null;
  if (amounts.length > 1) return { kind: 'ask', question: many };
  if (!Number.isFinite(amount) || amount > 1000000) return { kind: 'ask', question: `I could not use the amount in "${raw.trim()}". Send it like this: ${example}.` };
  if (!month) return { kind: 'ask', question: `Which month was the ${dollars(Math.round(amount * 100))} on ${source} for? Reply like this: spent ${hit.amount} on ${source} in November.` };
  // One amount cannot belong to two months. He says how it splits; nothing is divided for him.
  if (months.length > 1) return { kind: 'ask', question: `"${raw.trim()}" names more than one month. Was the ${dollars(Math.round(amount * 100))} for one of them, or how does it split? Send one line for each month, like this: spent ${hit.amount} on ${source} ${months[0][0].trim().replace(/^(?!in |for |during )/i, 'in ')}.` };
  const when = readMonth(month[0], options);
  if (!when) return { kind: 'ask', question: `I could not read the month in "${raw.trim()}". Send it like this: spent ${hit.amount} on ${source} in November.` };
  return { kind: 'spend', source, month: when, amountCents: Math.round(amount * 100) };
}

// An email read as ad facts: every line must be one (or a question about one), so an
// email that is mostly something else is left to Darla's usual reading. Returns null or
// { facts: [...], questions: [...] }. options.today is the day the email was written,
// options.timeZone the company's, so "this month" means his month when he wrote it.
export function readAdFacts(text, options = {}) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    // a sign-off or a "sent from my phone" line is not part of the instruction
    .filter(line => !/^(?:thanks|thank you|thx|cheers|regards|best|sent from\b.*|--+|douglas(?:\s+talley)?|doug)[\s,.!]*$/i.test(line));
  if (!lines.length || lines.length > 12) return null;
  const read = lines.map(line => readLine(line, options));
  if (read.some(item => item === null)) return null;
  return { facts: read.filter(item => item.kind !== 'ask'), questions: read.filter(item => item.kind === 'ask').map(item => item.question) };
}

// What Darla answers, one line per fact, in words that say exactly what was recorded.
export const spendLine = ({ source, month, amountCents }, replaced) => `Recorded: ${dollars(amountCents)} spent on ${source} in ${monthName(month)}${replaced !== null && replaced !== undefined && replaced !== amountCents ? ` (this replaces the ${dollars(replaced)} recorded before)` : ''}. It will show beside ${source} in your ${monthName(month)} report.`;
export const numberLine = ({ number, source }, replaced) => `Recorded: calls to ${number} count as ${source}${replaced && replaced !== source ? ` (it was ${replaced} before)` : ''}. This takes effect for calls that ring through to Darla on that number.`;
