// Two facts only the owner knows, told to Darla in a plain email:
//   "spent 300 on google ads in november"      what an ad cost, by month
//   "812-555-0199 is the google ads number"    which ad a phone number is printed on
// They are read by rule, with no model: money and attribution must not depend on a
// guess. A line that is clearly one of these but leaves something out ("spent 300 on
// google ads", with no month) is answered with a question, and nothing is recorded.
// Anything else is not for this reader and goes on to Darla's usual reading.

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_WORD = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
const MONEY = String.raw`\$?\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?:\s?(?:dollars|bucks|usd))?`;
const PHONE = String.raw`(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})`;
// Words that mean the line is about a document or a customer, not an ad.
const NOT_AN_AD = /\b(invoice|quote|letter|report|memo|draft|estimate|customer|client|approve|send|email|bill)\b/i;
const FILLER = /^(?:(?:hi|hey|hello|darla|please|pls|fyi|note|also|and|ok|okay)\b[\s,.!:;-]*)+/i;

const monthName = month => { const [y, m] = month.split('-').map(Number); return `${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)} ${y}`; };
const dollars = cents => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = n => String(n).padStart(2, '0');

// The names an owner uses for an ad platform, and the name the lead reports use for it,
// so his spend sits on the same line as its leads. Anything else keeps his own words.
const PLATFORMS = [
  [/^(?:google(?:\s+ads?)?|adwords|google\s+adwords|ppc)$/i, 'Google Ads'],
  [/^(?:facebook|fb|instagram|ig|meta)(?:\s+(?:ads?|and\s+instagram(?:\s+ads?)?|or\s+instagram(?:\s+ads?)?))?$/i, 'Facebook or Instagram ads'],
  [/^(?:bing|microsoft)(?:\s+ads?)?$/i, 'Microsoft Ads'],
];
export function adSourceName(words) {
  const said = String(words || '').replace(/\s+/g, ' ').replace(/^(?:the|my|our)\s+/i, '').replace(/\s+(?:ads?|advertising|campaign)$/i, match => /ads?$/i.test(match) ? match : '').trim();
  // A word that names no ad at all ("the number", "my number", "ad spend").
  if (!said || /^(?:the|my|our|his|her|your|this|that|it|a|an|cell|mobile|phone|office|home|work|fax|new|main|tracking|business|ads?|ad spend|advertising|spend|total|marketing)$/i.test(said)) return '';
  const platform = PLATFORMS.find(([pattern]) => pattern.test(said));
  if (platform) return platform[1];
  return said.replace(/\b[a-z]/g, letter => letter.toUpperCase()).slice(0, 80);
}

// Whether his words name advertising: a platform, a kind of ad, or a source the system
// already knows (a lead source, a tracking number's ad, or an earlier spend entry).
const AD_WORDS = /\b(?:ads?|advert\w*|google|adwords|facebook|fb|instagram|meta|bing|microsoft|yelp|nextdoor|angi|thumbtack|homeadvisor|youtube|tiktok|linkedin|seo|ppc|signs?|billboards?|mailers?|postcards?|flyers?|door\s?hangers?|radio|tv|newspaper|magazine|coupons?|sponsor\w*|directory|listing|wrap|banners?|booth)\b/i;
const family = label => String(label || '').replace(/\s*\(.*$/, '').trim().toLowerCase();
export const namesAnAd = (words, known = []) => AD_WORDS.test(String(words || '')) || known.some(label => family(label) === family(adSourceName(words)));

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
const MONTH_PHRASE = new RegExp(String.raw`\b(?:(?:in|for|during)\s+)?(?:this month|last month|so far(?: this month)?|${MONTH_WORD}\.?(?:,?\s+20\d{2})?|20\d{2}-(?:0[1-9]|1[0-2])|(?:0?[1-9]|1[0-2])\/20\d{2})\b`, 'i');

const phoneNumber = value => { const digits = String(value).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); return digits.length === 10 ? `+1${digits}` : ''; };

// One line read as an ad fact. Returns null (not one), a fact, or a question to ask back.
function readLine(raw, options) {
  const known = options.knownSources || [];
  const line = raw.trim().replace(FILLER, '').replace(/[.!]+$/, '').trim();
  if (!line || line.length > 200) return null;
  // --- a phone number tied to an ad ---
  const phone = new RegExp(PHONE).exec(line);
  // Seven digits with no area code: clearly meant as a tracking number, but not usable.
  if (!new RegExp(PHONE).test(line) && /\b\d{3}[\s.-]\d{4}\b/.test(line) && /\b(?:number|line)\b/i.test(line) && !NOT_AN_AD.test(line)) return { kind: 'ask', question: `I need the area code too. Send it like this: 812-555-0199 is the Google Ads number.` };
  if (phone && (/\b(?:number|line)\b/i.test(line) || /\bcalls?\s+to\b/i.test(line)) && !NOT_AN_AD.test(line)) {
    const number = phoneNumber(phone[1]);
    const rest = line.replace(phone[0], ' ').replace(/\s+/g, ' ').trim();
    // "X is the google ads number" / "the yard sign number is X" / "calls to X are from the mailer" / "use X for google ads"
    const named = /^(?:is|=|:)?\s*(?:for\s+)?(?:the\s+|my\s+|our\s+)?(.+?)\s+(?:tracking\s+)?(?:phone\s+)?(?:number|line)$/i.exec(rest)
      || /^(?:the\s+|my\s+|our\s+)?(.+?)\s+(?:tracking\s+)?(?:phone\s+)?(?:number|line)\s+(?:is|=|:)$/i.exec(rest)
      || /^calls?\s+to\s+(?:are|is|come|came)?\s*(?:from|for)\s+(?:the\s+|my\s+|our\s+)?(.+)$/i.exec(rest)
      || /^(?:use|track)\s+(?:for|as)\s+(?:the\s+|my\s+|our\s+)?(.+?)(?:\s+(?:number|line|calls?))?$/i.exec(rest);
    const source = adSourceName((named?.[1] || '').replace(/^is\s+(?:the\s+)?/i, ''));
    if (!number) return { kind: 'ask', question: `I could not read a full ten-digit phone number in "${raw.trim()}". Send it again like this: 812-555-0199 is the Google Ads number.` };
    // "my number is ..." is his own number, not an ad's: not for this reader.
    if (!source && /\b(?:my|our|his|her|your|cell|mobile|office|home)\s+(?:phone\s+)?(?:number|line)\b/i.test(line)) return null;
    if (!source) return { kind: 'ask', question: `Which ad is ${number} printed on? Reply like this: ${phone[1].trim()} is the yard sign number.` };
    return { kind: 'number', number, source };
  }
  if (NOT_AN_AD.test(line)) return null;
  // --- what an ad cost ---
  const month = MONTH_PHRASE.exec(line);
  const body = month ? `${line.slice(0, month.index)} ${line.slice(month.index + month[0].length)}`.replace(/\s+/g, ' ').trim() : line;
  // "spent 300 on google ads" / "ad spend 300 for facebook" / "paid 80 for yard signs"
  const spent = new RegExp(String.raw`^(?:i\s+|we\s+)?(?:spent|spend|paid|ad\s+spend(?:\s+(?:was|is|of))?|put)\s+${MONEY}\s+(?:on|for|into|in|toward|towards)\s+(.+)$`, 'i').exec(body);
  // "google ads was 300" / "facebook cost 120" / "yard signs: 80" / "google ads spend was 300"
  const cost = new RegExp(String.raw`^(.+?)\s+(?:ad\s+)?(?:spend\s+)?(?:was|were|is|cost|costs|came to|ran|total(?:ed|led)?)\s+${MONEY}$`, 'i').exec(body)
    || new RegExp(String.raw`^(.+?)\s*[:=]\s*${MONEY}$`, 'i').exec(body);
  // "300 on google ads" / "300 for facebook"
  const bare = new RegExp(String.raw`^${MONEY}\s+(?:on|for)\s+(.+)$`, 'i').exec(body);
  const amounts = body.match(new RegExp(MONEY, 'g')) || [];
  // "spent 3 hours on the Becker job" is time, not money.
  if (new RegExp(String.raw`${MONEY}\s+(?:hours?|hrs?|days?|minutes?|mins?|weeks?|calls?|jobs?|people|guys|trucks?)\b`, 'i').test(body) && !/\$/.test(body)) return null;
  const declared = /\b(?:ad\s+spend|advertising)\b/i.test(line);
  const hit = spent ? { amount: spent[1], source: spent[2] } : cost ? { amount: cost[2], source: cost[1] } : bare && month ? { amount: bare[1], source: bare[2] } : null;
  const many = `"${raw.trim()}" has more than one amount. Send one line for each ad, like this: spent 300 on Google Ads in November.`;
  if (!hit) {
    if (/\b(?:ad\s+spend|spent|advertising)\b/i.test(line) && amounts.length > 1) return { kind: 'ask', question: many };
    // Clearly about ad spend, but not in a shape that can be recorded safely.
    if (/\b(?:ad\s+spend|spent|advertising)\b/i.test(line) && amounts.length && !spent) return { kind: 'ask', question: `I could not tell which ad "${raw.trim()}" is about. Send it like this: spent 300 on Google Ads in November.` };
    return null;
  }
  // "google ads was 300" with no month and no spend word could be anything; it is only read as spend with a month.
  const source = adSourceName(hit.source.replace(/\s+(?:ads?\s+)?(?:spend|budget)$/i, m => /ads/i.test(m) ? ' ads' : ''));
  const amount = Number(String(hit.amount).replace(/,/g, ''));
  // "ad spend was 300": spend, but on what?
  if (!source) return /\b(?:ad\s+spend|spent|advertising|ads)\b/i.test(line) ? { kind: 'ask', question: `Which ad was the ${dollars(Math.round(amount * 100))} for? Send it like this: spent ${hit.amount} on Google Ads in November.` } : null;
  // "google ads was 300" with no month and no spend word could be about anything; it is only read as spend with a month.
  if (!spent && !month) return null;
  // Money is only recorded against something that is plainly advertising. "The gutter job was 400 this
  // month" is left to Darla's usual reading; "spent 300 on parts in November" is asked about, because
  // he did say spent. Saying "ad spend" outright settles it.
  if (!declared && !namesAnAd(hit.source, known)) return spent ? { kind: 'ask', question: `I record what you spend on advertising, and I did not recognise "${source}" as an ad. If it is one, send: ad spend ${hit.amount} on ${hit.source.trim()}${month ? ` ${month[0].trim()}` : ' in November'}. Nothing was recorded.` } : null;
  if (amounts.length > 1) return { kind: 'ask', question: many };
  if (!Number.isFinite(amount) || amount > 1000000) return { kind: 'ask', question: `I could not use the amount in "${raw.trim()}". Send it like this: spent 300 on Google Ads in November.` };
  if (!month) return { kind: 'ask', question: `Which month was the ${dollars(Math.round(amount * 100))} on ${source} for? Reply like this: spent ${hit.amount} on ${source} in November.` };
  const when = readMonth(month[0], options);
  if (!when) return { kind: 'ask', question: `I could not read the month in "${raw.trim()}". Send it like this: spent ${hit.amount} on ${source} in November.` };
  return { kind: 'spend', source, month: when, amountCents: Math.round(amount * 100) };
}

// An email read as ad facts: every line must be one (or a question about one), so an
// email that is mostly something else is left to Darla's usual reading. Returns null or
// { facts: [...], questions: [...] }.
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
