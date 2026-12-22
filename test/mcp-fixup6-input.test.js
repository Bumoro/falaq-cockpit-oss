'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { validateAutomationText } = require('../hermes-actions');
const { inputDraft } = require('../chats');
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fixture(draft = '') {
  const sends = [];
  const pane = '──────────\n❯ ' + draft + '\n──────────\n? for shortcuts';
  const context = {
    require: name => require('../' + name.slice(2)), setTimeout,
    actionResult: (status, body) => ({ status, body }), answeringChats: new Set(), refuseWhileAnswering() {},
    controlledChat: () => ({ provider: 'claude', alive: true }),
    inputSnapshot: (_name, actor) => ({ actor, state: 'idle', pane, pending: { kind: 'none' } }),
    answerRecoveryId: () => null, requireInputReady: () => {}, chatOwnershipError: () => null,
    buildSessions: () => [], autowrapMod: { WRAP_MSG: 'Wrap up' },
    chatsMod: { inputDraft, inputScreen: () => pane, clearPromptState: () => {},
      sendInput: (...args) => sends.push(['send', ...args]), pasteInput: (...args) => sends.push(['paste', ...args]) },
  };
  vm.createContext(context);
  for (const [start, end] of [
    ['async function prepareInput(', '// --- Phase 4b: shared chat actions ---'],
    ['async function chatInputAction(', 'function chatApproveAction('],
    ['function sendWrap(', 'async function chatResumeAction('],
  ]) vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))), context);
  return { context, sends };
}
test('every non-UI short, long, paste and checkOnly input refuses a draft without sending', async () => {
  for (const scope of ['hermes', 'peer']) for (const body of [
    { text: 'hello' }, { text: 'x'.repeat(2000) }, { text: 'first\nsecond', mode: 'paste' },
    { text: 'hello', forceAppend: true }, { checkOnly: true },
  ]) {
    const f = fixture('Alex unsent draft');
    const result = await f.context.chatInputAction('ck-test', body, { scope });
    assert.equal(result.status, 409); assert.equal(result.body.error, 'draft present');
    assert.equal(f.sends.length, 0);
  }
});
test('Hermes and peer wrap refuse a draft; UI retains its input behavior', async () => {
  for (const scope of ['hermes', 'peer']) {
    const f = fixture('Alex unsent draft');
    const result = await f.context.chatWrapAction('ck-test', { scope });
    assert.equal(result.status, 409); assert.equal(result.body.error, 'draft present'); assert.equal(f.sends.length, 0);
  }
  const f = fixture('Alex unsent draft');
  assert.equal((await f.context.chatInputAction('ck-test', { text: 'hello' }, { scope: 'ui' })).status, 200);
  assert.equal(f.sends.length, 1);
});
test('non-UI input rejects every forbidden C0 and DEL before send in every input mode', async () => {
  const controls = Array.from({ length: 33 }, (_, i) => i === 32 ? 127 : i).filter(i => i !== 9 && i !== 10);
  for (const scope of ['hermes', 'peer']) for (const mode of [undefined, 'paste']) for (const text of [
    ...controls.map(i => 'hello' + String.fromCharCode(i)), '\x1b[A', 'hello\tthere\n\x03\x1b[A\x7f',
  ]) {
    const f = fixture();
    const result = await f.context.chatInputAction('ck-test', { text, mode }, { scope });
    assert.equal(result.status, 400, JSON.stringify(text)); assert.match(result.body.error, /control characters/);
    assert.equal(f.sends.length, 0);
  }
  const f = fixture();
  assert.equal((await f.context.chatInputAction('ck-test', { text: 'hello\tthere\nمرحبا', mode: 'paste' }, { scope: 'hermes' })).status, 200);
  assert.equal(f.sends.length, 1);
});
test('control scan is linear on a 1 MB input and allows only tab/newline controls', () => {
  const text = 'a'.repeat(1024 * 1024 - 2) + '\t\n';
  const start = performance.now(); validateAutomationText(text);
  assert.ok(performance.now() - start < 100);
  assert.throws(() => validateAutomationText(text + '\x1b'), error => error.status === 400);
});

test('only UI can pass forceAppend through to buffered paste', async () => {
  for (const scope of ['peer', 'hermes', 'ui']) {
    const f = fixture();
    assert.equal((await f.context.chatInputAction('ck-test', { text: 'hello', mode: 'paste', forceAppend: true }, { scope })).status, 200);
    assert.equal(f.sends[0][3].forceAppend, scope === 'ui');
  }
});
