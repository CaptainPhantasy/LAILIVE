import test from 'node:test';
import assert from 'node:assert/strict';
import { plainReply } from '../lib/concierge/generation.js';

test('the website guide shows plain text, not raw Markdown asterisks', () => {
  assert.equal(plainReply('1. **The Receptionist Who Never Calls In** — answers every ring.'), '1. The Receptionist Who Never Calls In — answers every ring.');
  assert.equal(plainReply('## Fit\nA *real* fit (for *you*).'), 'Fit\nA real fit (for you).');
  assert.equal(plainReply('Use 2 * 3 = 6 and file_name_here.'), 'Use 2 * 3 = 6 and file_name_here.');
});
