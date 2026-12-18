const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

for (const action of ['create', 'resume']) {
  test(`Claude ${action} preserves input styling despite inherited NO_COLOR and FORCE_COLOR=0`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-tui-color-'));
    const result = path.join(dir, 'claude-env.json');
    const inherited = path.join(dir, 'tmux-env.json');
    const stub = path.join(dir, 'tmux');
    const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'NO_COLOR', 'FORCE_COLOR'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    let chats;
    const name = 'ck-color-test';
    t.after(() => {
      if (chats) chats.killChat(name); // Cancel the promptless startup settle loop.
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      delete require.cache[require.resolve('../chats')];
      fs.rmSync(dir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(result)}, JSON.stringify({
  noColor: Object.hasOwn(process.env, 'NO_COLOR'), forceColor: process.env.FORCE_COLOR,
  args: process.argv.slice(2)
}));
`, { mode: 0o700 });
    // Execute the exact generated pane command, resolving only our fake Claude.
    // This exercises shell env semantics rather than matching command text.
    fs.writeFileSync(stub, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'new-session') {
  require('fs').writeFileSync(${JSON.stringify(inherited)}, JSON.stringify({
    noColor: process.env.NO_COLOR, forceColor: process.env.FORCE_COLOR
  }));
  require('child_process').execFileSync('/bin/sh', ['-c', args.at(-1)], {
    env: { ...process.env, PATH: ${JSON.stringify(dir + ':/usr/bin:/bin')} }, stdio: 'ignore'
  });
}
`, { mode: 0o700 });
    Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, NO_COLOR: '1', FORCE_COLOR: '0' });
    delete process.env.CK_TEST_CMD;
    delete require.cache[require.resolve('../chats')];
    chats = require('../chats');
    const sessionId = '0f2c1a4e-7b3d-4c55-9a10-1234567890ab';
    if (action === 'resume') {
      const transcriptPath = path.join(dir, sessionId + '.jsonl');
      fs.writeFileSync(transcriptPath, '{}\n');
      fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
        { name, provider: 'claude', profile: 'dev', cwd: dir, model: 'haiku', effort: 'low', transcriptPath },
      ]));
    }
    await new Promise((resolve, reject) => {
      const callback = (error, chat) => error ? reject(error) : resolve(chat);
      if (action === 'create') chats.createChat({ title: 'color test', cwd: os.homedir(), model: 'haiku', effort: 'low' }, callback);
      else chats.resumeChat(name, callback);
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(inherited)), { noColor: '1', forceColor: '0' });
    const actual = JSON.parse(fs.readFileSync(result));
    assert.equal(actual.noColor, false, 'Claude must not inherit NO_COLOR');
    assert.equal(actual.forceColor, undefined, 'Claude must use native TTY styling without forcing ANSI into tools');
    assert.equal(actual.args[actual.args.indexOf('--model') + 1], 'haiku');
    assert.equal(actual.args[actual.args.indexOf('--effort') + 1], 'low');
    if (action === 'resume') assert.equal(actual.args[actual.args.indexOf('--resume') + 1], sessionId);
    else assert.equal(actual.args.includes('--resume'), false);
  });
}
