'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { captureShapes, TIME_KEYS } = require('./_phase5b-shape-fixture');
test('sessions add questionCount while chats and approvals retain merged-base response bytes', async () => {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'goldens', 'phase5b-shapes.json')));
  assert.equal(golden.baseSha, 'ac2bd7f10bf5c519c94d1b1aed0c536e9ad3c44c');
  assert.deepEqual([...TIME_KEYS], golden.normalizedTimestampKeys);
  const actual = await captureShapes(path.join(__dirname, '..'));
  const expected = {
    ...golden.responses,
    '/api/sessions': golden.responses['/api/sessions'].map(session => ({ ...session, questionCount: 0 })),
  };
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  const none = actual['/api/sessions'].find(s => s.chatName === 'ck-shape-none');
  assert.ok(none); assert.equal(none.state, 'needs_you'); assert.equal(Object.hasOwn(none, 'pending'), false);
  const entries = actual['/api/approvals'].approvals;
  assert.deepEqual(entries.map(entry => entry.status), ['pending', 'failed', 'approved', 'denied', 'expired', 'failed']);
  assert.match(entries[1].error, /restarted during approval/);
});
