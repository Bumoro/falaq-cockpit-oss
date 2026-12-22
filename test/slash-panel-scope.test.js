'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const cost = fs.readFileSync(path.join(__dirname, 'fixtures', 'panels', 'cost-v2.1.355.txt'), 'utf8')
  .replace('Total code changes:', 'API key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n  Total code changes:');

// chatInputAction as in server.js, with the pane showing /cost's panel once the command is typed.
function fixture() {
  const context = {
    require: name => require('../' + name.slice(2)), setTimeout, Buffer,
    actionResult: (status, body) => ({ status, body }), answeringChats: new Set(), refuseWhileAnswering() {},
    controlledChat: () => ({ provider: 'claude', alive: true }),
    inputSnapshot: (_name, actor, queue) => ({ actor, queue, state: 'idle', pane: cost, pending: { kind: 'none' }, session: {}, provider: 'claude' }),
    prepareInput: async () => null, requireInputReady: () => {},
    chatsMod: { MAX_PASTE_BYTES: 32768, MAX_INPUT_CHARS: 4000, clearPromptState: () => {}, sendCommand: async (_name, _text, { settle }) => settle(), screenAsync: async () => cost },
  };
  vm.createContext(context);
  for (const [from, to] of [['function queuedPanelConflict(', '// --- Phase 4b: shared chat actions ---'], ['async function chatInputAction(', 'function chatApproveAction(']]) {
    const start = source.indexOf(from);
    vm.runInContext(source.slice(start, source.indexOf(to, start)), context);
  }
  return context;
}

test('panel text reaches only the UI, redacted; other actors learn only that a panel is open', async () => {
  const ui = await fixture().chatInputAction('ck-test', { text: '/cost' }, { scope: 'ui' });
  assert.equal(ui.status, 200);
  assert.match(ui.body.panel.text, /Estimated cost/);
  assert.match(ui.body.panel.text, /API key: \[redacted\]/);
  assert.doesNotMatch(JSON.stringify(ui.body), /sk-ant-api03/);
  const peer = await fixture().chatInputAction('ck-test', { text: '/cost' }, { scope: 'peer' });
  assert.equal(peer.status, 200);
  assert.equal(peer.body.panel, true);
  assert.equal((await fixture().chatInputAction('ck-test', { text: '/cost' }, { scope: 'hermes' })).status, 400, 'Hermes may not start with "/" at all');
});
