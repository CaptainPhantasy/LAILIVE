import { generateText, stepCountIs } from 'ai';
import { createAppGateway } from './gateway.js';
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
  if (fraction) words += money && fraction.length === 2 ? ` dollars and ${numberToWords(Number(fraction))} cents` : ` point ${fraction.split('').map(d => ONES[Number(d)]).join(' ')}`;
  else if (money) words += n === 1 ? ' dollar' : ' dollars';
  if (percent) words += ' percent';
  return words;
}

// The backstop for the script: digits become words and symbols a speech
// engine would read aloud are removed. Words joined by a hyphen stay joined.
export function speakable(text) {
  return String(text)
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\$\s?(\d[\d,]*(?:\.\d+)?)\s*(million|billion|trillion|thousand)?/gi, (_, num, scale) => scale ? `${spokenNumber(num)} ${scale.toLowerCase()} dollars` : spokenNumber(num, { money: true }))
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
export function composeBrief({ text, retrieved, noSources }) {
  const raw = String(text || '');
  const tagged = /<script>([\s\S]*?)<\/script>/i.exec(raw);
  let script = (tagged ? tagged[1] : raw.split(/\n\s*(?:SOURCES|the sources section begins)\b/i)[0]).trim();
  script = speakable(script);
  if (!script) return null;
  const after = tagged ? raw.slice(tagged.index + tagged[0].length) : raw.slice(raw.search(/\n\s*(?:SOURCES|the sources section begins)\b/i) >>> 0);
  const known = new Map(retrieved.map(result => [normal(result.url), result]));
  const cited = [...after.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map(match => known.get(normal(match[0]))).filter(Boolean);
  const sources = [...new Map((cited.length ? cited : retrieved.slice(0, 8)).map(result => [normal(result.url), result])).values()];
  const parts = [`<script>\n${script}\n</script>`];
  if (!noSources && sources.length) parts.push(['SOURCES', 'The sources section begins.', ...sources.map(result => result.title ? `${result.title}: ${result.url}` : result.url)].join('\n'));
  return parts.join('\n\n');
}

export function createResearchBriefer({ env = process.env, generate = generateText, gateway, now = Date.now, log = entry => console.info(JSON.stringify(entry)) } = {}) {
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
      maxOutputTokens: depth === 'deep' ? 6000 : 3500,
      timeout: 150000,
      providerOptions: { gateway: { caching: 'auto' } },
    });
    const retrieved = retrievedResults(result.steps);
    log({ event: 'research_brief', depth, searches: (result.steps || []).reduce((n, step) => n + (step.toolCalls || []).length, 0), results: retrieved.length });
    // No search result, no facts: his prime directive.
    if (!retrieved.length) return { text: composeBrief({ text: `<script>${ABSTAIN}</script>`, retrieved: [], noSources: true }), abstained: true, results: 0 };
    let text = String(result.text || '');
    const tagged = /<script>([\s\S]*?)<\/script>/i.exec(text);
    const problems = scriptProblems(tagged ? tagged[1] : text);
    if (problems.length) {
      // One rewrite in spoken words before the code's own backstop.
      try {
        const repaired = await generate({ model: provider(model), instructions: RESEARCH_BRIEFER_PROMPT, prompt: `${prompt}\n\nYour draft below breaks hard constraint two (it has ${problems.join(' and ')} inside the script). Rewrite it so the script has letters, spaces and punctuation only, numbers as spoken words, keeping every fact and the SOURCES section unchanged.\n\n${text}`, maxRetries: 1, maxOutputTokens: depth === 'deep' ? 6000 : 3500, timeout: 90000, providerOptions: { gateway: { caching: 'auto' } } });
        if (/<script>[\s\S]*?<\/script>/i.test(repaired.text || '')) text = repaired.text;
      } catch (error) { log({ event: 'research_brief_repair_failed', error: String(error?.message || error).slice(0, 120) }); }
    }
    const composed = composeBrief({ text, retrieved, noSources });
    if (!composed) return { text: composeBrief({ text: `<script>${ABSTAIN}</script>`, retrieved: [], noSources: true }), abstained: true, results: retrieved.length };
    return { text: composed, abstained: false, results: retrieved.length };
  };
}
