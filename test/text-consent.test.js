import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { createLiveBooking } from '../lib/booking-live.js';
import { LEGACY_BOOKING_CALENDAR_ID } from '../lib/booking-live-provider.js';
import { createBookingPage } from '../lib/booking-page.js';
import { practiceCalendar } from '../lib/practice.js';
import { consentWording, wordingVersion } from '../lib/texting-rules.js';

const site = 'https://legacyai.space', now = Date.parse('2026-12-28T15:00:00Z'), words = consentWording('Legacy AI');
async function booked(t, env = { FRONTDESK_SMS_FROM: '+18124123454' }) {
  const pg = new PGlite(), db = drizzle(pg); t.after(() => pg.close());
  const page = createBookingPage({ getDb: () => db, env, now: () => now, booking: createLiveBooking({ getDb: () => db, env, provider: practiceCalendar(LEGACY_BOOKING_CALENDAR_ID), now: () => now }), mail: async () => true, log: () => {} });
  const shown = await (await page(new Request(`${site}/api/book?from=2026-12-30`))).json();
  const book = async body => (await page(new Request(`${site}/api/book`, { method: 'POST', headers: { origin: site, 'content-type': 'application/json' }, body: JSON.stringify({ requestId: randomUUID(), slotStart: shown.slots[0].start, name: 'Pat Visitor', email: 'pat@example.test', confirmed: true, ...body }) }))).json();
  const kept = async () => (await pg.query("SELECT to_regclass('legacy_text_consent') AS name")).rows[0].name ? (await pg.query('SELECT phone,state,source,wording,wording_version FROM legacy_text_consent ORDER BY id')).rows : [];
  return { shown, book, kept, pg };
}

test('the booking page shows the agreement with its terms, and booking never needs it', async t => {
  const { shown, book, kept } = await booked(t);
  assert.deepEqual(shown.texting, { wording: words, version: wordingVersion(words), terms: '/texting-terms/', privacy: '/texting-terms/#privacy' });
  const answer = await book({ phone: '812-555-0123' });
  assert.equal(answer.booked, true); assert.equal('text' in answer, false);
  assert.deepEqual(await kept(), []);
});

test('a ticked box is kept word for word, once, and unticking it on a corrected booking takes it back', async t => {
  const { shown, book, kept } = await booked(t);
  const request = { requestId: randomUUID(), phone: '812-555-0123', textConsent: true, textVersion: shown.texting.version };
  assert.equal((await book(request)).booked, true);
  assert.equal((await book(request)).booked, true);
  assert.deepEqual(await kept(), [{ phone: '+18125550123', state: 'given', source: 'book_online', wording: words, wording_version: shown.texting.version }]);
  await book({ requestId: request.requestId, phone: '812-555-0123' });
  assert.deepEqual((await kept()).map(row => row.state), ['given', 'withdrawn']);
});

test('words the visitor did not see, or a number that cannot be texted, record no agreement', async t => {
  const { shown, book, kept } = await booked(t);
  assert.equal((await book({ phone: '812-555-0123', textConsent: true, textVersion: 'older-words' })).booked, true);
  assert.equal((await book({ slotStart: shown.slots.at(-1).start, phone: '555-0123', textConsent: true, textVersion: shown.texting.version })).booked, true);
  assert.deepEqual(await kept(), []);
});

test('with no texting number there is no texting box', async t => assert.equal('texting' in (await booked(t, {})).shown, false));
