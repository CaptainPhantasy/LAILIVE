import test from 'node:test';
import assert from 'node:assert/strict';
import { consentWording, hourLabel, readablePhone, textHours, textablePhone, textingAllowed, textingSignupShown, wordingVersion } from '../lib/texting-rules.js';

test('only a real US or Canadian number is texted; nothing is guessed', () => {
  for (const value of ['812-555-0123', '(812) 555-0123', '812.555.0123', '1 812 555 0123', '+18125550123', ' 8125550123 ']) assert.equal(textablePhone(value), '+18125550123', value);
  for (const value of ['', null, undefined, '555-0123', '812-555-0123 x5', '+44 20 7946 0958', '+8125550123', '012-555-0123', '812-155-0123', 'call me', '812-555-01234']) assert.equal(textablePhone(value), '', String(value));
  assert.equal(readablePhone('+18125550123'), '812-555-0123');
  assert.equal(readablePhone(''), '');
});

test('the owner\'s hours are whole hours of one day, and read the way people say them', () => {
  assert.deepEqual(textHours({ opens: 6, closes: 21, extra: 1 }), { opens: 6, closes: 21 });
  assert.deepEqual(textHours({ opens: 0, closes: 24 }), { opens: 0, closes: 24 });
  for (const bad of [null, 'x', [], {}, { opens: 9, closes: 9 }, { opens: 20, closes: 8 }, { opens: -1, closes: 8 }, { opens: 8, closes: 25 }, { opens: 8.5, closes: 20 }, { opens: '8', closes: '20' }]) assert.equal(textHours(bad), null, JSON.stringify(bad));
  assert.deepEqual([0, 7, 12, 20, 24].map(hourLabel), ['midnight', '7 AM', 'noon', '8 PM', 'midnight']);
});

test('the agreement says everything the carriers ask for, and its version follows its words', () => {
  const words = consentWording('Simple Man Plumbing');
  for (const part of [/Simple Man Plumbing/, /appointment and service texts/, /frequency varies/i, /data rates may apply/i, /STOP/, /HELP/, /not a condition/]) assert.match(words, part);
  assert.notEqual(wordingVersion(words), wordingVersion(consentWording('Other Plumbing')));
  assert.equal(wordingVersion(words), wordingVersion(words));
});

test('sending needs both switches, and the box shows once there is a texting number', () => {
  assert.equal(textingAllowed({}), false);
  assert.equal(textingAllowed({ FRONTDESK_CUSTOMER_SMS_ENABLED: 'true' }), false);
  assert.equal(textingAllowed({ TEXTING_REGISTRATION_APPROVED: 'true' }), false);
  assert.equal(textingAllowed({ FRONTDESK_CUSTOMER_SMS_ENABLED: 'true', TEXTING_REGISTRATION_APPROVED: 'true' }), true);
  assert.equal(textingSignupShown({}), false);
  assert.equal(textingSignupShown({ FRONTDESK_SMS_FROM: '+18125550100' }), true);
});
