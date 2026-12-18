'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateAutomationText: check } = require('../hermes-actions.js');

test('32 KB of blank lines validates in linear time (no ReDoS)', () => {
  for (const text of ['\n'.repeat(32767) + 'x', ' \n'.repeat(16383) + 'x', '\t'.repeat(32767) + 'x']) {
    const started = process.hrtime.bigint();
    check(text);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 50);
  }
});

test('bash mode is refused for every automation scope; slash commands for all but peer', () => {
  for (const scope of ['hermes', 'peer', 'unknown']) {
    for (const text of ['!ls', '  !ls', 'ok\n!rm x', 'ok\n\t !rm x']) assert.throws(() => check(text, { scope }), /bash mode/, scope + ' ' + text);
    assert.equal(check('ship it! now', { scope }), 'ship it! now');
  }
  for (const scope of ['hermes', 'unknown']) for (const text of ['/compact', '\n /clear']) assert.throws(() => check(text, { scope }), /slash command/);
  assert.equal(check('/compact', { scope: 'peer' }), '/compact');
  assert.equal(check('!ls', { scope: 'ui' }), '!ls');
});
