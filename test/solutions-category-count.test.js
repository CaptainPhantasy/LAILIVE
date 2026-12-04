import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The Solutions page said "Six categories" above five category tabs (seen on production 2026-12-03).
const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

test('the Solutions page names as many categories as it shows', () => {
  const html = readFileSync('dist/solutions/index.html', 'utf8')
  const tabs = html.match(/<[a-z]+[^>]*role="tab"[^>]*>/g) || []
  const stated = html.match(/<p class="dek">(\w+) categories\./)
  assert.ok(stated, 'the opening line states a category count')
  assert.ok(tabs.length > 0, 'the page has category tabs')
  assert.equal(stated[1].toLowerCase(), words[tabs.length])
  // The generated knowledge copy follows the page. Darla's phone knowledge (tenants/legacy-ai/agent/knowledge.md)
  // is approved text pinned by a checksum, so it is corrected separately when the owner approves it.
  const copy = readFileSync('dist/site-knowledge.txt', 'utf8').match(/(\w+) categories\. Every solution in production/)
  assert.ok(copy, 'dist/site-knowledge.txt carries the same line')
  assert.equal(copy[1].toLowerCase(), words[tabs.length])
})
