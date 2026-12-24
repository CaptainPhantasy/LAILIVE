import test from 'node:test';
import assert from 'node:assert/strict';
import { consentWording, hourLabel, textablePhone, textingAllowed, textingSignupShown, wordingVersion } from '../lib/texting-rules.js';

test('only a real US or Canadian number is texted; nothing is guessed', () => {
  for (const value of ['812-555-0123', '(812) 555-0123', '812.555.0123', '1 812 555 0123', '+18125550123', ' 8125550123 ']) assert.equal(textablePhone(value), '+18125550123', value);
  for (const value of ['', null, undefined, '555-0123', '812-555-0123 x5', '+44 20 7946 0958', '+8125550123', '012-555-0123', '812-155-0123', 'call me', '812-555-01234']) assert.equal(textablePhone(value), '', String(value));
});

test('hours read the way people say them', () => {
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
  assert.equal(textingAllowed({ SITE_TEXTING_ENABLED: 'true' }), false);
  assert.equal(textingAllowed({ TEXTING_REGISTRATION_APPROVED: 'true' }), false);
  assert.equal(textingAllowed({ SITE_TEXTING_ENABLED: 'true', TEXTING_REGISTRATION_APPROVED: 'true' }), true);
  assert.equal(textingSignupShown({}), false);
  assert.equal(textingSignupShown({ SITE_TEXT_NUMBER: '+18125550100' }), true);
});
