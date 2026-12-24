import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTestimonial, validateTestimonialList, renderReviewsPage, testimonialEntryJson } from '../lib/testimonials.js';

const today = new Date().toISOString().slice(0, 10);
const entry = {
  id: 'dana-noblesville-2026-10',
  quote: 'Darla caught a call I would have missed and the water heater was booked before I got out of the crawlspace.',
  author: 'Dana R.',
  context: 'Water heater replacement, Noblesville',
  permission: 'written',
  source: 'owner-provided',
  approved_on: today,
  rating: 5,
};

test('a customer note needs real words, a named source of permission, and a dated approval', () => {
  assert.equal(validateTestimonial(entry).ok, true);
  assert.equal(validateTestimonial({ ...entry, quote: 'short' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, quote: 'TBD' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, author: 'Test' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, context: '' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, permission: 'because I said so' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, approved_on: '2999-01-01' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, approved_on: '2019-01-01' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, rating: 9 }).ok, false);
  assert.equal(validateTestimonial({ ...entry, id: 'Bad Id' }).ok, false);
});

test('a public review must link the real review, and written permission cannot hide behind one', () => {
  const publicReview = { ...entry, permission: 'public-review', source: 'https://g.page/r/example/review' };
  assert.equal(validateTestimonial(publicReview).ok, true);
  assert.equal(validateTestimonial({ ...publicReview, source: 'owner-provided' }).ok, false);
  assert.equal(validateTestimonial({ ...publicReview, source: 'http://g.page/r/x' }).ok, false);
  assert.equal(validateTestimonial({ ...publicReview, source: 'https://example.com/review' }).ok, false);
  assert.equal(validateTestimonial({ ...entry, source: '' }).ok, false);
});

test('a list rejects duplicates and the rendered page carries the quote, its source, and a noindex empty state', () => {
  assert.equal(validateTestimonialList([entry]).ok, true);
  assert.equal(validateTestimonialList([entry, entry]).ok, false);
  assert.match(validateTestimonialList([entry, entry]).errors.join(' '), /duplicate id/);
  assert.equal(validateTestimonialList('nope').ok, false);

  const html = renderReviewsPage([{ ...entry, quote: 'They quoted <script>alert(1)</script> fast and showed up on time.' }]);
  assert.match(html, /They quoted &lt;script&gt;alert\(1\)&lt;\/script&gt; fast/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /Shared with written permission/);
  assert.match(html, /Dana R\./);
  assert.match(html, /5\/5/);
  assert.match(html, /"@type":"Quotation"/);
  assert.match(html, /content="index,follow"/);

  const publicHtml = renderReviewsPage([{ ...entry, permission: 'public-review', source: 'https://g.page/r/example/review' }]);
  assert.match(publicHtml, /href="https:\/\/g\.page\/r\/example\/review"/);

  const empty = renderReviewsPage([]);
  assert.match(empty, /content="noindex,follow"/);
  assert.match(empty, /No customer notes are published yet/);
});

test('a note prints as one entry for catalog/testimonials.json', () => {
  assert.equal(JSON.parse(testimonialEntryJson(entry)).rating, 5);
});
