import { generateText, stepCountIs } from 'ai';
import { createAppGateway, emailFallbackModels, gatewayProviderOptions } from './gateway.js';
import { RESEARCH_BRIEFER_PROMPT } from './research-briefer-prompt.js';

// Darla's answer to an emailed question: Douglas's Audible Research Briefer.
// She searches the web first (the AI Gateway's search tool, billed through the
// same gateway as every other model call, so no extra key), then writes a
// spoken-word script. The code holds the script to his rules after the model:
// no answer without a search result, no digits or symbols in the script, and
// no source that the search did not return.

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];

function below1000(n) {
  const words = [];
  if (n >= 100) { words.push(`${ONES[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) { words.push(TENS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : '')); }
  else if (n > 0 || !words.length) words.push(ONES[n]);
  return words.join(' ');
}

export function numberToWords(value) {
  let n = Math.floor(Math.abs(value));
  if (!Number.isFinite(n) || n >= 1e15) return 'a very large number';
  if (n === 0) return 'zero';
  const words = [];
  for (const [size, name] of SCALES) if (n >= size) { words.push(`${below1000(Math.floor(n / size))} ${name}`); n %= size; }
  if (n) words.push(below1000(n));
  return words.join(' ');
}

// A four-digit year reads as people say it: 2024 is "twenty twenty four".
function yearWords(n) {
  if (n >= 2000 && n <= 2009) return numberToWords(n);
  const hi = Math.floor(n / 100), lo = n % 100;
  return `${below1000(hi)} ${lo === 0 ? 'hundred' : lo < 10 ? `oh ${ONES[lo]}` : below1000(lo)}`;
}

function spokenNumber(raw, { money = false, percent = false } = {}) {
  const clean = raw.replace(/,/g, '');
  const [whole, fraction] = clean.split('.');
  const n = Number(whole);
  let words = !money && !percent && !fraction && whole.length === 4 && n >= 1100 && n <= 2099 ? yearWords(n) : numberToWords(n);
  if (fraction && money && fraction.length === 2) words += ` dollars and ${numberToWords(Number(fraction))} cents`;
  else {
    if (fraction) words += ` point ${fraction.split('').map(d => ONES[Number(d)]).join(' ')}`;
    if (money) words += n === 1 && !fraction ? ' dollar' : ' dollars';
  }
  if (percent) words += ' percent';
  return words;
}

// The backstop for the script: digits become words and symbols a speech
// engine would read aloud are removed. Words joined by a hyphen stay joined.
const DENOMINATORS = { 2: ['half', 'halves'], 4: ['quarter', 'quarters'] };

// A written fraction keeps its meaning aloud: 1/2 is "one half", 3/4 is
// "three quarters", 2/3 is "two thirds"; anything else is "x over y".
function fractionWords(top, bottom) {
  const a = Number(top), b = Number(bottom);
  if (a === 24 && b === 7) return 'twenty four seven';
  if (!b || a >= b || b > 16) return `${numberToWords(a)} over ${numberToWords(b)}`;
  const [one, many] = DENOMINATORS[b] || [ordinal(b), `${ordinal(b)}s`];
  return `${numberToWords(a)} ${a === 1 ? one : many}`;
}

export function speakable(text) {
  return String(text)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    // A web address is never read aloud; the sources are listed after the script.
    .replace(/\(?\b(?:https?:\/\/|www\.)[^\s)]+\)?/gi, '')
    // A number written without its leading zero (.5, $.50) keeps its point.
    .replace(/(^|[^\w.,])\.(\d)/g, '$10.$2')
    .replace(/\b(\d+)\s+(\d+)\/(\d+)\b/g, (_, whole, top, bottom) => `${numberToWords(Number(whole))} and ${fractionWords(top, bottom)}`)
    .replace(/\b(\d+)\/(\d+)\b/g, (_, top, bottom) => fractionWords(top, bottom))
    .replace(/\$\s?(\d[\d,]*(?:\.\d+)?)(?:\s*(million|billion|trillion|thousand)\b)?/gi, (_, num, scale) => scale ? `${spokenNumber(num)} ${scale.toLowerCase()} dollars` : spokenNumber(num, { money: true }))
    .replace(/(\d[\d,]*(?:\.\d+)?)\s?%/g, (_, num) => spokenNumber(num, { percent: true }))
    .replace(/(\d+)(st|nd|rd|th)\b/gi, (_, num) => ordinal(Number(num)))
    .replace(/\d[\d,]*(?:\.\d+)?/g, num => spokenNumber(num))
    .replace(/&/g, ' and ')
    .replace(/(\w)\s*[–—]\s*(\w)/g, '$1, $2')
    .replace(/(^|\s)-+(\s|$)/g, '$1$2')
    .replace(/[*#_`~^=+|<>{}[\]()\\/@]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1')
    .split('\n').map(line => line.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function ordinal(n) {
  const words = numberToWords(n);
  const irregular = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
  const parts = words.split(' ');
  const last = parts.pop();
  const end = irregular[last] || (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`);
  return [...parts, end].join(' ');
}

// What breaks his rule 2 in a script: any digit, or a symbol other than
// letters, spaces and ordinary punctuation.
export function scriptProblems(script) {
  const problems = [];
  if (/\d/.test(script)) problems.push('digits');
  if (/[*#_`~^=+|<>{}[\]()\\/@&%$]/.test(script)) problems.push('symbols');
  if (/https?:|www\./i.test(script)) problems.push('a web address');
  if (/^\s*[-•]\s/m.test(script)) problems.push('list markers');
  return problems;
}

const REPAIR_INSTRUCTIONS = 'You are a copy editor for a spoken-word script that has already been researched and verified. Rewrite only the text between <script> and </script> so it holds letters, spaces and ordinary punctuation and nothing else: write every number, date, amount, percentage and fraction as spoken words, and spell out or drop any symbol. Keep every fact, figure, name and sentence exactly as it is in meaning; add nothing, remove nothing, and do not judge whether the facts are current. Never refuse and never replace the script with a note about missing information. Leave everything outside the script tags, including the SOURCES section, exactly as it is. Return the whole text.';

const ABSTAIN_SIGNS = /\b(?:could not|cannot|can't|unable to|not able to)\b[^.]{0,80}\b(?:retrieve|verify|verified|find|access|browse|search)/i;

// A repair is used only when it is still the same script: tags intact,
// about as long, and not turned into a refusal.
export function repairKeeps(original, repaired) {
  const before = /<script>([\s\S]*?)<\/script>/i.exec(String(original || ''));
  const after = /<script>([\s\S]*?)<\/script>/i.exec(String(repaired || ''));
  if (!after || !after[1].trim()) return false;
  if (ABSTAIN_SIGNS.test(after[1]) && !(before && ABSTAIN_SIGNS.test(before[1]))) return false;
  return !before || after[1].length >= before[1].length * 0.6;
}

export function briefDepth(text) {
  const named = /\bdepth\s*[:=-]?\s*(short|standard|deep)\b/i.exec(text);
  if (named) return named[1].toLowerCase();
  if (/\b(?:short|quick|brief) (?:answer|version|brief(?:ing)?|summary)\b|\bin short\b/i.test(text)) return 'short';
  if (/\b(?:deep dive|in depth|in-depth|deep brief(?:ing)?|full brief(?:ing)?)\b/i.test(text)) return 'deep';
  return 'standard';
}

export const wantsNoSources = text => /\bno (?:sources|links|urls|paths|web addresses)\b|\bwithout (?:sources|links|urls)\b/i.test(text);

const normal = url => String(url).trim().replace(/[).,;]+$/, '').replace(/\/+$/, '').toLowerCase();

// Every search result the model received in this session.
export function retrievedResults(steps = []) {
  const seen = new Map();
  for (const step of steps) {
    const parts = [...(step.toolResults || []), ...((step.content || []).filter(part => part.type === 'tool-result'))];
    for (const part of parts) {
      const output = part.output ?? part.result;
      const results = output?.results ?? output?.value?.results;
      if (!Array.isArray(results)) continue;
      for (const result of results) if (result?.url && !seen.has(normal(result.url))) seen.set(normal(result.url), { url: String(result.url).trim(), title: String(result.title || '').trim() });
    }
  }
  return [...seen.values()];
}

const ABSTAIN = 'I could not retrieve current information on this topic just now, so I am not able to give you a verified briefing. Nothing here comes from memory. Please send the question again in a little while.';

// The reply Darla emails: the script in its tags, then the sources section.
// The script part of a draft: inside its tags, or, when the closing tag was
// never written, everything before the SOURCES section, with no stray tag.
export function scriptText(text) {
  const raw = String(text || '');
  const tagged = /<script>([\s\S]*?)<\/script>/i.exec(raw);
  return (tagged ? tagged[1] : raw.split(/\n\s*(?:SOURCES|the sources section begins)\b/i)[0].replace(/<\/?script>/gi, '')).trim();
}

const ABBREVIATION = /(?:^|[\s(])(?:[A-Z]|[A-Z]\.[A-Z]|Dr|Mr|Mrs|Ms|St|Mt|Jr|Sr|Inc|Co|Corp|Ltd|vs|etc|No|Gov|Sen|Rep|Gen|Prof)\.$/;

// A script cut off by the output limit ends at its last whole sentence: a
// stop, question or exclamation mark followed by a capital letter or the end,
// and not the period of an abbreviation such as U.S. or Dr.
export function wholeSentences(script) {
  const text = String(script || '').trim();
  if (!text || /[.!?]["')]?$/.test(text) && !ABBREVIATION.test(text)) return text;
  let end = -1;
  for (const match of text.matchAll(/[.!?]["')]?(?=\s+["'(]?[A-Z])/g)) {
    const upTo = text.slice(0, match.index + 1);
    if (match[0][0] === '.' && ABBREVIATION.test(upTo)) continue;
    end = match.index + match[0].length;
  }
  return end > 0 ? text.slice(0, end) : '';
}

export function composeBrief({ text, retrieved, noSources }) {
  const raw = String(text || '');
  const tagged = /<script>([\s\S]*?)<\/script>/i.exec(raw);
  const script = wholeSentences(speakable(scriptText(raw))
    // The announcement is placed once, at the head of the SOURCES section.
    .replace(/\s*the sources section begins\.?\s*$/i, ''));
  if (!script) return null;
  const after = tagged ? raw.slice(tagged.index + tagged[0].length) : raw.slice(raw.search(/\n\s*(?:SOURCES|the sources section begins)\b/i) >>> 0);
  const known = new Map(retrieved.map(result => [normal(result.url), result]));
  const cited = [...after.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map(match => known.get(normal(match[0]))).filter(Boolean);
  const sources = [...new Map((cited.length ? cited : retrieved.slice(0, 8)).map(result => [normal(result.url), result])).values()];
  const parts = [`<script>\n${script}\n</script>`];
  if (!noSources && sources.length) parts.push(['SOURCES', 'The sources section begins.', ...sources.map(result => result.title ? `${result.title}: ${result.url}` : result.url)].join('\n'));
  return parts.join('\n\n');
}

export function createResearchBriefer({ env = process.env, generate = generateText, gateway, now = Date.now, log = entry => console.info(JSON.stringify(entry)), onUsage } = {}) {
  // The caller's usage line (feature, model asked for, result). It must never
  // stop a briefing.
  const usage = (feature, model, result) => { try { onUsage?.(feature, model, result); } catch { /* telemetry only */ } };
  return async function brief({ topic, depth = 'standard', noSources = false }) {
    const question = String(topic || '').trim();
    if (!question) throw new Error('A topic is required.');
    const provider = gateway || createAppGateway(env);
    const model = env.RESEARCH_MODEL || env.OWNER_EMAIL_MODEL || env.VOICE_REPORT_MODEL || env.CONCIERGE_MODEL || 'anthropic/claude-sonnet-4.6';
    const today = new Date(now()).toLocaleDateString('en-US', { timeZone: 'America/Indiana/Indianapolis', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const prompt = `TOPIC: ${question}\nDEPTH: ${depth}\nTODAY: ${today}${noSources ? '\nThe user asked for no paths or strings: omit the SOURCES section.' : ''}\n\nTASK: produce the audible script.`;
    const result = await generate({
      model: provider(model),
      instructions: RESEARCH_BRIEFER_PROMPT,
      prompt,
      tools: { web_search: provider.tools.perplexitySearch({ maxResults: 8 }) },
      // Rule one: the first step must be a search.
      prepareStep: ({ stepNumber }) => (stepNumber === 0 ? { toolChoice: 'required' } : {}),
      stopWhen: stepCountIs(6),
      maxRetries: 1,
      maxOutputTokens: depth === 'deep' ? 12000 : 8000,
      timeout: 150000,
      providerOptions: gatewayProviderOptions({ feature: 'research-brief', gateway: { models: emailFallbackModels(env, model) } }),
    });
    usage('research-brief', model, result);
    const retrieved = retrievedResults(result.steps);
    if (result.finishReason === 'length') log({ event: 'research_brief_cut_short', depth });
    log({ event: 'research_brief', depth, searches: (result.steps || []).reduce((n, step) => n + (step.toolCalls || []).length, 0), results: retrieved.length });
    // No search result, no facts: his prime directive.
    if (!retrieved.length) return { text: composeBrief({ text: `<script>${ABSTAIN}</script>`, retrieved: [], noSources: true }), abstained: true, results: 0 };
    let text = String(result.text || '');
    const problems = scriptProblems(scriptText(text));
    if (problems.length) {
      // One rewrite in spoken words before the code's own backstop.
      try {
        // A copy edit of the verified draft, not a new briefing: it has no
        // search tool, so it must not judge the facts, only their spelling.
        const repaired = await generate({ model: provider(model), instructions: REPAIR_INSTRUCTIONS, prompt: `The script has ${problems.join(' and ')}. Rewrite it.\n\n${text}`, maxRetries: 1, maxOutputTokens: depth === 'deep' ? 12000 : 8000, timeout: 90000, providerOptions: gatewayProviderOptions({ feature: 'research-brief', gateway: { models: emailFallbackModels(env, model) } }) });
        usage('research-brief-repair', model, repaired);
        if (repairKeeps(text, repaired.text)) text = repaired.text;
        else log({ event: 'research_brief_repair_rejected' });
      } catch (error) { log({ event: 'research_brief_repair_failed', error: String(error?.message || error).slice(0, 120) }); }
    }
    const composed = composeBrief({ text, retrieved, noSources });
    if (!composed) return { text: composeBrief({ text: `<script>${ABSTAIN}</script>`, retrieved: [], noSources: true }), abstained: true, results: retrieved.length };
    return { text: composed, abstained: false, results: retrieved.length };
  };
}
