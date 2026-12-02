import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchBriefer, speakable, scriptProblems, numberToWords, briefDepth, wantsNoSources, composeBrief, retrievedResults, repairKeeps, wholeSentences } from '../lib/research-briefer.js';
import { RESEARCH_BRIEFER_PROMPT } from '../lib/research-briefer-prompt.js';

const gateway = Object.assign(model => ({ model }), { tools: { perplexitySearch: config => ({ type: 'provider', id: 'gateway.perplexity_search', config }) } });
const searchStep = results => ({ toolCalls: [{ toolName: 'web_search' }], content: [{ type: 'tool-result', toolName: 'web_search', output: { id: 's1', results } }] });
const now = () => Date.parse('2026-12-02T21:00:00Z');

test('numbers and symbols become spoken words; hyphenated words stay', () => {
  assert.equal(numberToWords(2024), 'two thousand twenty four');
  const out = speakable('In 2024, prices rose 3.5% to $1,250 (about 12th place) - see *notes* & the well-known #1 brand.');
  assert.deepEqual(scriptProblems(out), []);
  assert.match(out, /twenty twenty four/); assert.match(out, /three point five percent/); assert.match(out, /one thousand two hundred fifty dollars/);
  assert.match(out, /twelfth/); assert.match(out, /well-known/); assert.match(out, / and the /);
  assert.deepEqual(scriptProblems('Rates rose 3% (see https://x.test)'), ['digits', 'symbols', 'a web address']);
});

test('leading decimals and fractions keep their meaning aloud', () => {
  assert.equal(speakable('Growth was .5%.'), 'Growth was zero point five percent.');
  assert.equal(speakable('About 1/2 of buyers; 3/4 of them; 2/3; 1 1/2 cups; 5/16 inch; 24/7 support.'), 'About one half of buyers; three quarters of them; two thirds; one and one half cups; five sixteenths inch; twenty four seven support.');
  assert.equal(speakable('$.50 each, $3 million'), 'zero dollars and fifty cents each, three million dollars');
  assert.equal(speakable('a ratio of 12/25'), 'a ratio of twelve over twenty five');
  assert.equal(speakable('it costs $1,250 per month, or $3.5 billion, or $3.5'), 'it costs one thousand two hundred fifty dollars per month, or three point five billion dollars, or three point five dollars');
  const linked = speakable('Rates eased (https://news.test/a) and www.example.test/b says so.');
  assert.deepEqual(scriptProblems(linked), []);
  assert.equal(linked, 'Rates eased and says so.');
});

test('a script cut off mid-sentence ends at its last whole sentence, and the announcement is not repeated', () => {
  const retrieved = [{ url: 'https://a.test/one', title: 'A' }];
  const cut = composeBrief({ text: '<script>First, prices fell. Next, demand rose. Because nearly nine in ten consumers', retrieved, noSources: false });
  assert.match(cut, /^<script>\nFirst, prices fell\. Next, demand rose\.\n<\/script>/);
  const announced = composeBrief({ text: '<script>First, prices fell. The sources section begins.</script>\n\nSOURCES\nhttps://a.test/one', retrieved, noSources: false });
  assert.equal(announced, '<script>\nFirst, prices fell.\n</script>\n\nSOURCES\nThe sources section begins.\nA: https://a.test/one');
});

test('a cut-off script keeps whole sentences only, past abbreviations', () => {
  assert.equal(wholeSentences('First, prices fell. Next, U.S. demand is expected to'), 'First, prices fell.');
  assert.equal(wholeSentences('First, Dr. Lee spoke. Next, the U.S. Census Bureau said that'), 'First, Dr. Lee spoke.');
  assert.equal(wholeSentences('Is it real? It is. And then'), 'Is it real? It is.');
  assert.equal(wholeSentences('Because nearly nine in ten consumers'), '');
  assert.equal(wholeSentences('A whole script ends here.'), 'A whole script ends here.');
  assert.equal(composeBrief({ text: '<script>Because nearly nine in ten consumers', retrieved: [], noSources: true }), null);
});

test('an unclosed script tag is not itself a reason to repair', async () => {
  const calls = [];
  const generate = async options => { calls.push(options); return { steps: [searchStep([{ url: 'https://news.test/a', title: 'News A' }])], text: '<script>First, rates eased this week across the country.\n\nSOURCES\nhttps://news.test/a' }; };
  const result = await createResearchBriefer({ env: {}, generate, gateway, now, log: () => {} })({ topic: 'Rates' });
  assert.equal(calls.length, 1, 'no repair call');
  assert.match(result.text, /^<script>\nFirst, rates eased this week across the country\.\n<\/script>/);
});

test('a repair is kept only when it is still the same script', () => {
  const draft = '<script>Sales grew 5% in 2024 across the whole region this year.</script>';
  assert.equal(repairKeeps(draft, '<script>Sales grew five percent in twenty twenty four across the whole region this year.</script>'), true);
  assert.equal(repairKeeps(draft, '<script>I could not retrieve current information on this topic.</script>'), false);
  assert.equal(repairKeeps(draft, 'no tags at all'), false);
  assert.equal(repairKeeps(draft, '<script>Sales grew.</script>'), false);
});

test('the digit repair is a copy edit with no search, and a refusing repair is not used', async () => {
  const calls = [];
  const generate = async options => {
    calls.push(options);
    if (options.tools) return { steps: [searchStep([{ url: 'https://news.test/a', title: 'News A' }])], text: '<script>First, rates hit 4.5% in 2026 across the country.</script>\n\nSOURCES\nhttps://news.test/a' };
    return { text: '<script>I could not retrieve current information, so I cannot verify this.</script>' };
  };
  const result = await createResearchBriefer({ env: {}, generate, gateway, now, log: () => {} })({ topic: 'Rates' });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[1].instructions, RESEARCH_BRIEFER_PROMPT);
  assert.match(calls[1].instructions, /copy editor/);
  assert.equal(calls[1].tools, undefined);
  assert.match(calls[1].prompt, /4\.5% in 2026/);
  assert.equal(result.abstained, false);
  assert.match(result.text, /four point five percent in twenty twenty six across the country/);
});

test('depth and the no-sources ask are read from the email', () => {
  assert.equal(briefDepth('DEPTH: deep\nWhat happened?'), 'deep');
  assert.equal(briefDepth('Give me the short version: what is X?'), 'short');
  assert.equal(briefDepth('What is X?'), 'standard');
  assert.equal(wantsNoSources('No links please. What is X?'), true);
  assert.equal(wantsNoSources('What is X?'), false);
});

test('only sources the search returned are listed, after the script', () => {
  const retrieved = [{ url: 'https://a.test/one', title: 'A' }, { url: 'https://b.test/two', title: 'B' }];
  const text = '<script>First, it rose.</script>\n\nthe sources section begins\nhttps://a.test/one\nhttps://invented.test/x';
  const out = composeBrief({ text, retrieved, noSources: false });
  assert.match(out, /^<script>\nFirst, it rose\.\n<\/script>\n\nSOURCES\nThe sources section begins\.\nA: https:\/\/a\.test\/one$/);
  assert.ok(!out.includes('invented.test'));
  assert.ok(!composeBrief({ text, retrieved, noSources: true }).includes('SOURCES'));
});

test('the briefer searches first, uses his prompt verbatim, and repairs digits in the script', async () => {
  const calls = [];
  const generate = async options => {
    calls.push(options);
    if (options.tools) return { steps: [searchStep([{ url: 'https://news.test/a', title: 'News A' }])], text: '<script>First, rates hit 4.5% in 2026.</script>\n\nSOURCES\nhttps://news.test/a' };
    return { text: '<script>First, rates hit four point five percent in twenty twenty six.</script>\n\nSOURCES\nhttps://news.test/a' };
  };
  const brief = createResearchBriefer({ env: { VERCEL: '1' }, generate, gateway, now, log: () => {} });
  const result = await brief({ topic: 'Where are mortgage rates?', depth: 'short' });
  assert.equal(calls[0].instructions, RESEARCH_BRIEFER_PROMPT);
  assert.match(calls[0].prompt, /^TOPIC: Where are mortgage rates\?\nDEPTH: short\nTODAY: Wednesday, December 2, 2026\n\nTASK: produce the audible script\.$/);
  assert.deepEqual(calls[0].prepareStep({ stepNumber: 0 }), { toolChoice: 'required' });
  assert.ok(calls[0].tools.web_search);
  assert.equal(calls.length, 2, 'one repair call for the digits');
  assert.equal(result.abstained, false);
  assert.match(result.text, /four point five percent in twenty twenty six/);
  assert.deepEqual(scriptProblems(/<script>([\s\S]*)<\/script>/.exec(result.text)[1]), []);
});

test('with no search result the briefer abstains in spoken words and lists no sources', async () => {
  const generate = async () => ({ steps: [{ toolCalls: [{ toolName: 'web_search' }], content: [{ type: 'tool-result', output: { error: 'api_error', message: 'down' } }] }], text: '<script>The answer is surely forty two.</script>' });
  const result = await createResearchBriefer({ env: {}, generate, gateway, now, log: () => {} })({ topic: 'Obscure thing' });
  assert.equal(result.abstained, true);
  assert.match(result.text, /could not retrieve current information/);
  assert.ok(!/forty two|SOURCES/.test(result.text));
});

test('search results are collected from every step and deduplicated', () => {
  const out = retrievedResults([searchStep([{ url: 'https://a.test/x/', title: 'A' }]), { toolResults: [{ output: { results: [{ url: 'https://a.test/x', title: 'A again' }, { url: 'https://b.test', title: 'B' }] } }] }]);
  assert.deepEqual(out.map(r => r.url), ['https://a.test/x/', 'https://b.test']);
});
