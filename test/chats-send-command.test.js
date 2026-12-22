const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-sendcmd-'));
const log = path.join(dir, 'tmux.log');
const stub = path.join(dir, 'tmux.js');
fs.writeFileSync(stub, `#!${process.execPath}
const args = process.argv.slice(2);
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args[0] === 'load-buffer' ? [...args, fs.readFileSync(args[3], 'utf8')] : args) + '\\n');
if (args[0] === 'capture-pane') console.log('──────\\n❯ \\n──────\\n? for shortcuts');
`, { mode: 0o755 });
process.env.CK_TMUX_BIN = stub;
process.env.COCKPIT_DIR = dir;
const chats = require('../chats.js');
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('a typed command holds the chat: other input and keys are refused, terminal keys wait until its Enter', async t => {
  const sent = chats.sendCommand('ck-x', '/compact', { beforeEnter: () => {}, provider: 'claude' });
  for (const other of [() => chats.sendKey('ck-x', '1'), () => chats.sendInput('ck-x', 'hi'), () => chats.sendCommand('ck-x', '/clear', { beforeEnter: () => {} })]) {
    assert.throws(other, error => error.status === 409 && error.conflict.detail === 'command');
  }
  const term = chats.sendTermKeyAsync('ck-x', { t: 'text', v: 'z' });
  await Promise.all([sent, term]);
  const keys = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(args => ['paste-buffer', 'send-keys'].includes(args[0])).map(args => args[0] === 'paste-buffer' ? 'paste' : args.at(-1));
  assert.deepEqual(keys, ['paste', 'Escape', 'Enter', 'z']);
  assert.doesNotThrow(() => chats.sendKey('ck-x', '1'), 'free again after the Enter');
});

test('readiness is checked again inside the lane before any text; tabs stay argument separators', async () => {
  fs.rmSync(log, { force: true });
  const refused = Object.assign(new Error('busy'), { status: 409, conflict: { error: 'busy' } });
  await assert.rejects(chats.sendCommand('ck-y', '/compact', { beforeEnter: () => { throw refused; } }), error => error === refused);
  assert.equal(fs.existsSync(log) && /paste-buffer|load-buffer/.test(fs.readFileSync(log, 'utf8')), false, 'nothing pasted');
  assert.doesNotThrow(() => chats.sendKey('ck-y', '1'), 'a refused command frees the chat');
  await chats.sendCommand('ck-y', '/model\tsonnet\x07', { beforeEnter: () => {} });
  const load = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).find(args => args[0] === 'load-buffer');
  assert.equal(load.at(-1), '/model sonnet');
});

test('the command lock and the lane hold through settle(): no send, key or command gets in while Claude redraws', async () => {
  fs.rmSync(log, { force: true });
  let settled;
  const sent = chats.sendCommand('ck-z', '/add-dir', { beforeEnter: () => {}, settle: () => new Promise(resolve => { settled = resolve; }) });
  for (let i = 0; i < 50 && !settled; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(settled, 'Enter sent, settle running');
  for (const other of [() => chats.sendInput('ck-z', 'hello'), () => chats.sendKey('ck-z', '1'), () => chats.pasteInput('ck-z', 'x'), () => chats.sendCommand('ck-z', '/clear', { beforeEnter: () => {} })]) {
    assert.throws(other, error => error.status === 409 && error.conflict?.detail === 'command' || /paste mode/.test(error.message));
  }
  const term = chats.sendTermKeyAsync('ck-z', { t: 'text', v: 'q' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.readFileSync(log, 'utf8').includes('"q"'), false, 'the terminal key waits for the settle');
  settled({ text: 'Add directory', hint: 'esc to cancel' });
  assert.deepEqual(await sent, { text: 'Add directory', hint: 'esc to cancel' }, 'settle\'s result is the command\'s');
  await term;
  assert.equal(fs.readFileSync(log, 'utf8').includes('"q"'), true);
});
