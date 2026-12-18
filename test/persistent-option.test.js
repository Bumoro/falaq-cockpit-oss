'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { persistentOption, affirmativeOption } = require('../readonly-classifier');

test('persistent permission matching normalizes compatibility characters', () => {
  for (const label of ['Ａｌｗａｙｓ', 'ｓｅｓｓｉｏｎ', 'ａｌｌ', 'ａｓｋ ａｇａｉｎ'])
    assert.equal(persistentOption(label), true, label);
});

test('persistent permission matching removes Unicode format characters', () => {
  for (const format of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u{e0001}'])
    assert.equal(persistentOption(`al${format}ways`), true, JSON.stringify(format));
});

test('persistent permission matching folds every supported apostrophe', () => {
  for (const apostrophe of ['\u2018', '\u2019', '\u02bc', '\uff07'])
    assert.equal(persistentOption(`Yes, don${apostrophe}t prompt me`), true, apostrophe);
});

test('ask again is independently refused, including normalized and wrapped text', () => {
  for (const label of ['Ask again', 'Yes, stop asking: never ASK AGAIN', 'ask\n    again', 'as\u200bk again'])
    assert.equal(persistentOption(label), true, label);
});

test('normalization preserves previous refusals and ordinary one-time choices', () => {
  // Stripping the format character removes the raw "all" word boundary.
  assert.equal(persistentOption('all\u200dthings'), true);
  for (const label of [
    "don't", 'don’t', 'dont', 'always', 'session', 'remember', 'auto', 'allow',
    'this project', 'working directory', 'never ask', 'do not ask', 'accept edits',
    'bypass permissions', 'skip permissions', 'disable permissions', 'all',
  ]) assert.equal(persistentOption(label), true, label);
  for (const label of ['Yes', 'No', 'Yes, manually approve edits', 'No, keep planning'])
    assert.equal(persistentOption(label), false, label);
  for (const label of [null, undefined, {}, 'x'.repeat(1024 * 1024 + 1)])
    assert.equal(persistentOption(label), true);
  assert.equal(affirmativeOption('Yes'), true);
  assert.equal(affirmativeOption('Ｙｅｓ'), false);
});
