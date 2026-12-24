import test from 'node:test';
import assert from 'node:assert/strict';
import { TEXTS, consentWording, hourLabel, nextTextTime, readablePhone, textHours, textKeyword, textLine, textablePhone, textingAllowed, textingSignupShown, withinTextHours, wordingVersion } from '../lib/texting-rules.js';

test('only a real US or Canadian number is texted; nothing is guessed', () => {
  for (const value of ['812-555-0123', '(812) 555-0123', '812.555.0123', '1 812 555 0123', '+18125550123', ' 8125550123 ']) assert.equal(textablePhone(value), '+18125550123', value);
  for (const value of ['', null, undefined, '555-0123', '812-555-0123 x5', '+44 20 7946 0958', '+8125550123', '012-555-0123', '812-155-0123', 'call me', '812-555-01234']) assert.equal(textablePhone(value), '', String(value));
  assert.equal(readablePhone('+18125550123'), '812-555-0123');
  assert.equal(readablePhone(''), '');
});

test('STOP is understood the way people write it, and ordinary messages are left alone', () => {
  for (const value of ['STOP', ' stop ', 'Stop.', 'STOPALL', 'unsubscribe', 'Cancel', 'END', 'quit', 'REVOKE', 'opt out', 'Please stop texting me.', "Don't text me", 'don’t text me anymore', 'stop please', 'Unsubscribe me']) assert.equal(textKeyword(value), 'stop', value);
  for (const value of ['START', 'unstop']) assert.equal(textKeyword(value), 'start', value);
  for (const value of ['HELP', 'info?']) assert.equal(textKeyword(value), 'help', value);
  for (const value of ['', 'Yes', 'Can you stop by Tuesday?', 'Please help with my sink', 'I need to cancel Tuesday and book Friday', 'What time do you start?', 'The leak will not stop']) assert.equal(textKeyword(value), '', value);
});

test('the owner\'s hours are whole hours of one day, and read the way people say them', () => {
  assert.deepEqual(textHours({ opens: 6, closes: 21, extra: 1 }), { opens: 6, closes: 21 });
  assert.deepEqual(textHours({ opens: 0, closes: 24 }), { opens: 0, closes: 24 });
  for (const bad of [null, 'x', [], {}, { opens: 9, closes: 9 }, { opens: 20, closes: 8 }, { opens: -1, closes: 8 }, { opens: 8, closes: 25 }, { opens: 8.5, closes: 20 }, { opens: '8', closes: '20' }]) assert.equal(textHours(bad), null, JSON.stringify(bad));
  assert.deepEqual([0, 7, 12, 20, 24].map(hourLabel), ['midnight', '7 AM', 'noon', '8 PM', 'midnight']);
  const early = { opens: 7, closes: 20 }, all = { opens: 0, closes: 24 };
  assert.equal(withinTextHours(Date.parse('2026-12-24T12:00:00Z'), early), true);
  assert.equal(withinTextHours(Date.parse('2026-12-24T11:59:59Z'), early), false);
  assert.equal(new Date(nextTextTime(Date.parse('2026-12-25T03:07:11Z'), early)).toISOString(), '2026-12-25T12:00:00.000Z');
  assert.equal(withinTextHours(Date.parse('2026-12-24T08:30:00Z'), all), true);
});

test('until the owner picks, texts go out from 9 AM up to 8 PM Indiana time, in winter and summer', () => {
  assert.equal(withinTextHours(Date.parse('2026-12-24T13:59:59Z')), false);
  assert.equal(withinTextHours(Date.parse('2026-12-24T14:00:00Z')), true);
  assert.equal(withinTextHours(Date.parse('2026-12-25T00:59:59Z')), true);
  assert.equal(withinTextHours(Date.parse('2026-12-25T01:00:00Z')), false);
  assert.equal(withinTextHours(Date.parse('2026-07-01T13:00:00Z')), true);
  const noon = Date.parse('2026-12-24T17:00:00Z');
  assert.equal(nextTextTime(noon), noon);
  assert.equal(new Date(nextTextTime(Date.parse('2026-12-25T03:07:11Z'))).toISOString(), '2026-12-25T14:00:00.000Z');
  // The night the clocks go forward, 9 AM is still 9 AM.
  assert.equal(new Date(nextTextTime(Date.parse('2027-03-14T05:00:00Z'))).toISOString(), '2027-03-14T13:00:00.000Z');
});

test('every text names the company, tells how to stop, and stays plain text', () => {
  const company = 'Simple Man Plumbing', phone = '812-555-0100';
  const all = [TEXTS.stopped(company), TEXTS.restarted(company), TEXTS.notStarted(company), TEXTS.help(company, phone), TEXTS.received(company), TEXTS.booked(company, 'Monday, December 28 at 12:00 PM', phone), TEXTS.onTheWay(company, 'Dave', phone)];
  for (const text of all) {
    assert.ok(text.startsWith(company), text);
    assert.match(text, /^[\x20-\x7e]+$/);
    assert.ok(text.length <= 306, `${text.length}: ${text}`);
    assert.doesNotMatch(text, /Legacy|Douglas|Darla|undefined| {2}/);
  }
  for (const text of [TEXTS.received(company), TEXTS.booked(company, 'Monday', phone), TEXTS.onTheWay(company, '', phone), TEXTS.help(company, phone), TEXTS.restarted(company)]) assert.match(text, /STOP/);
  assert.match(TEXTS.help(company, phone), /Call 812-555-0100 for help/);
  assert.match(TEXTS.onTheWay(company, '', ''), /We are on the way/);
  assert.match(TEXTS.onTheWay(company, 'Dave', phone), /Dave is on the way/);
  assert.equal(textLine('José “Joe”\nO’Neil\u{1F600}'), 'Jose "Joe" O\'Neil');
});

test('the agreement says everything the carriers ask for, and its version follows its words', () => {
  const words = consentWording('Simple Man Plumbing');
  for (const part of [/Simple Man Plumbing/, /appointment and service texts/, /frequency varies/i, /data rates may apply/i, /STOP/, /HELP/, /not a condition/]) assert.match(words, part);
  assert.notEqual(wordingVersion(words), wordingVersion(consentWording('Other Plumbing')));
  assert.equal(wordingVersion(words), wordingVersion(words));
});

test('sending needs both switches, and every company follows the same rules', () => {
  assert.equal(textingAllowed({}), false);
  assert.equal(textingAllowed({ FRONTDESK_CUSTOMER_SMS_ENABLED: 'true' }), false);
  assert.equal(textingAllowed({ TEXTING_REGISTRATION_APPROVED: 'true' }), false);
  assert.equal(textingAllowed({ FRONTDESK_CUSTOMER_SMS_ENABLED: 'true', TEXTING_REGISTRATION_APPROVED: 'true' }), true);
  for (const TENANT_SLUG of [undefined, 'legacy-ai', 'simple-man']) {
    assert.equal(textingSignupShown({ TENANT_SLUG }), false);
    assert.equal(textingSignupShown({ TENANT_SLUG, FRONTDESK_SMS_FROM: '+18125550100' }), true);
  }
});
