import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadedNotice, signedOutNotice, markPaidNotice, closeLinkNotice } from '../src/owner/words.js';
import { createBook, screenCounts } from '../src/owner/records.js';
import { SCREENS } from '../lib/owner-menu.js';
import { JOB_STATUSES } from '../lib/jobs.js';

const html = readFileSync(new URL('../dist/owner/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../src/owner/app.js', import.meta.url), 'utf8');
const views = readFileSync(new URL('../src/owner/views.js', import.meta.url), 'utf8');
const ui = readFileSync(new URL('../src/owner/ui.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../dist/owner/owner.css', import.meta.url), 'utf8');

// Found by dogfooding on 2026-12-03 (lanes/owner/report.md, ISSUE-001, 002, 004, 012).
test('a signed-out owner is asked for the password, not told eight sections failed', () => {
  assert.equal(signedOutNotice(true), 'Enter your owner password to open your workspace.');
  assert.equal(signedOutNotice(false), 'Choose your owner password to open the workspace.');
  assert.match(js, /if \(unauthorized\) \{ status\(signedOutNotice\(/, 'the refresh says so when every section answered "sign in"');
});

test('the summary counts in plain words and names what failed', () => {
  const data = { inquiries: { inquiries: [{}] }, documents: { documents: [{ status: 'draft' }, { status: 'sent' }] }, invoices: { invoices: [{ status: 'open' }, { status: 'paid' }] }, jobs: { jobs: [{ status: 'scheduled' }, { status: 'done' }] }, activity: { calls: [{}], bookings: [], reviews: [], followups: [] }, contacts: { contacts: [] } };
  assert.deepEqual(loadedNotice(data), { text: 'Loaded 1 inquiry, 2 documents, 1 open invoice, 2 jobs, 1 activity item, 0 visitor contacts.', error: false });
  assert.deepEqual(loadedNotice({}, ['jobs', 'invoices']), { text: 'Some parts could not be loaded: jobs, invoices. Press Load the latest to try again.', error: true });
});

test('the result of a button is shown where the owner is looking', () => {
  // One line at the top of an 8,000 px page was the only place results appeared.
  assert.match(html, /<div id="status" role="status" aria-live="polite"><\/div>/);
  assert.match(css, /#status\{position:fixed/, 'the result stays in view at any scroll position');
  assert.match(js, /else if \(first && route\.lost\) status\(LOST, true\); else if \(!quiet\) status\(''\);/, 'a link to a record that is gone says so when the page opens');
  assert.match(css, /body:has\(#login\[hidden\]\)\{padding-bottom/, 'the sign-in page keeps no room for a menu it does not have');
  assert.match(ui, /export function status\(text, error = false, undo = null\)/);
});

test('every section of the old one-page workspace is its own screen, and its old address still opens it', () => {
  const old = ['inquiries', 'documents', 'invoices', 'jobs', 'activity', 'assistant', 'research', 'contacts', 'payments', 'updates', 'pin'];
  for (const id of old) assert.ok(SCREENS.some(screen => screen.id === id), `${id} is a screen, reached at #s-${id}`);
  // Emails already sent link to #s-quote-work, the old section for accepted quotes.
  assert.match(js, /'s-quote-work': 's-quotes'/);
  const pages = [...html.matchAll(/<section id="s-([a-z]+)"/g)].map(match => match[1]);
  assert.deepEqual(pages, ['assistant', 'research', 'payments', 'updates', 'pin'], 'the screens that are a form or a report; the rest are drawn as lists');
  const listed = js.match(/PAGES = \[([^\]]+)\]/)[1];
  for (const id of pages) assert.ok(listed.includes(`'${id}'`));
});

test('the owner is not shown developer notes', () => {
  for (const source of [js, views, ui, html]) { assert.doesNotMatch(source, /in Vercel/); assert.doesNotMatch(source, /PA model:/); assert.doesNotMatch(source, /LAILIVE/); }
});

// PR 67 review (three threads).
test('the Jobs badge counts only unfinished jobs, by the status the server stores', () => {
  assert.equal(JOB_STATUSES.at(-1), 'done');
  const now = Date.parse('2026-12-24T17:00:00Z'), yesterday = '2026-12-23T15:00:00Z';
  const jobs = statuses => createBook({ jobs: { jobs: statuses.map((status, n) => ({ jobId: `J${n}`, customer: 'Kim', service: '', status, scheduledAt: yesterday })) } }, new Map(), now);
  assert.equal(screenCounts(jobs(JOB_STATUSES)).jobs, JOB_STATUSES.length - 1);
  assert.equal(screenCounts(jobs(['done', 'done'])).jobs, undefined, 'a workspace of finished jobs shows no badge');
});

test('Mark paid keeps the pay-link warning in view and offers the retry', () => {
  assert.deepEqual(markPaidNotice('Gutter repair', { ok: true }), { text: 'Gutter repair marked paid.', error: false });
  const partial = markPaidNotice('Gutter repair', { ok: true, warning: 'The Stripe pay link is still open. Mark it paid again to retry closing it.' });
  assert.equal(partial.error, true, 'shown as a problem, so it stays until the next action');
  assert.match(partial.text, /marked paid, but its Stripe pay link is still open/);
  assert.match(partial.text, /Close the pay link/);
  assert.equal(closeLinkNotice('Gutter repair', { ok: true }).error, false);
  assert.equal(closeLinkNotice('Gutter repair', { warning: 'still open' }).error, true);
  assert.match(views, /const result = await paid\(\); await ctx\.refresh\(\); return markPaidNotice\(x\.title, result\)/, 'the response body is read, not discarded');
  assert.match(views, /action\('Close the pay link'/);
  assert.match(views, /x\.payLinkOpen \? part\(/, 'a paid invoice with an open link keeps a retry');
  assert.match(ui, /if \(said && typeof said === 'object'\) status\(said\.text, said\.error, said\.undo\)/);
});

test('saving a reply draft says so in the fixed status', () => {
  assert.match(views, /action\('Prepare a reply draft', \(\) => ctx\.draftReply\(x\), 'main'\)/);
  assert.match(js, /return `Reply draft saved for \$\{inquiry\.name \|\| inquiry\.email\}/);
});
