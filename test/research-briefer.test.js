import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchBriefer, speakable, scriptProblems, numberToWords, briefDepth, wantsNoSources, composeBrief, retrievedResults } from '../lib/research-briefer.js';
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
