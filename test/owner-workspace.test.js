import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadedNotice, signedOutNotice, sectionCounts } from '../src/owner/words.js';

const html = readFileSync(new URL('../dist/owner/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../src/owner/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../dist/owner/owner.css', import.meta.url), 'utf8');

// Found by dogfooding on 2026-12-03 (lanes/owner/report.md, ISSUE-001, 002, 004, 012).
test('a signed-out owner is asked for the password, not told eight sections failed', () => {
  assert.equal(signedOutNotice(true), 'Enter your owner password to open your workspace.');
  assert.equal(signedOutNotice(false), 'Choose your owner password to open the workspace.');
  assert.match(js, /if\(unauthorized\)\{[^}]*status\(signedOutNotice\(/, 'the refresh says so when every section answered "sign in"');
});

test('the summary counts in plain words and names what failed', () => {
  const data = { inquiries: { inquiries: [{}] }, documents: { documents: [{ status: 'draft' }, { status: 'sent' }] }, invoices: { invoices: [{ status: 'open' }, { status: 'paid' }] }, jobs: { jobs: [{ status: 'scheduled' }, { status: 'complete' }] }, activity: { calls: [{}], bookings: [], reviews: [], followups: [] }, contacts: { contacts: [] } };
  assert.deepEqual(loadedNotice(data), { text: 'Loaded 1 inquiry, 2 documents, 1 open invoice, 2 jobs, 1 activity item, 0 visitor contacts.', error: false });
  assert.deepEqual(loadedNotice({}, ['jobs', 'invoices']), { text: 'Some sections could not be loaded: jobs, invoices. Use Refresh records to retry.', error: true });
  assert.deepEqual(sectionCounts(data), { inquiries: 1, documents: 1, invoices: 1, jobs: 1 });
  assert.deepEqual(sectionCounts({}), { inquiries: null, documents: null, invoices: null, jobs: null });
});

test('the result of a button is shown where the owner is looking', () => {
  // One line at the top of an 8,000 px page was the only place results appeared.
  assert.match(html, /<p id="status" role="status" aria-live="polite"><\/p>/);
  assert.match(css, /#status\{position:fixed/, 'the result stays in view at any scroll position');
  assert.match(html, /<p id="summary"/, 'the standing count has its own line');
  assert.match(js, /function status\(text,error=false\)/);
});

test('sections follow the owner\'s day and each can be reached from the jump links', () => {
  const order = [...html.matchAll(/<section id="s-([a-z]+)"/g)].map(match => match[1]);
  assert.deepEqual(order, ['inquiries', 'documents', 'invoices', 'jobs', 'activity', 'assistant', 'research', 'contacts', 'payments', 'updates', 'pin']);
  const links = [...html.matchAll(/<a href="#s-([a-z]+)"/g)].map(match => match[1]);
  assert.deepEqual(links, order, 'one jump link per section, in the same order');
  assert.ok(html.indexOf('id="detail"') < html.indexOf('id="s-documents"'), 'an opened inquiry appears beside the inquiry list, not at the foot of the page');
});

test('the owner is not shown developer notes', () => {
  assert.doesNotMatch(js, /in Vercel/);
  assert.doesNotMatch(js, /PA model:/);
});
