'use strict';
// Backspace variants reach tmux as keys a terminal understands: Ctrl+Backspace deletes a word like
// Option+Backspace, and C-BSpace (which terminals ignore) is never sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckbs-'));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"\nexit 0\n`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  delete require.cache[require.resolve('../chats.js')];
  return { chats: require('../chats.js'), dir, log };
}

test('backspace variants map to tmux keys and C-BSpace is never sent', async t => {
  const { chats, dir, log } = freshEnv();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const v of ['BSpace', 'M-BSpace', 'C-BSpace', 'C-M-BSpace', 'M-C-BSpace', 'C-u']) await chats.sendTermKeyAsync('ck-bs', { t: 'key', v });
  const sent = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.split(' -- ')[1]);
  assert.deepEqual(sent, ['BSpace', 'M-BSpace', 'M-BSpace', 'M-BSpace', 'M-BSpace', 'C-u']);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /C-BSpace|C-M-BSpace/);
});
