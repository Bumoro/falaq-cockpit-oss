'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { approvalBinding } = require('../approval-binding');
const { INPUT_KEYS } = require('../prompt-reader');
const { toolInputHash } = require('../mcp-tools');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const identity = source.slice(source.indexOf('function approvalToolIdentity('), source.indexOf('function bindPending('));
const action = source.slice(source.indexOf('function chatApproveAction('), source.indexOf('async function chatWrapAction('));

// Model an upstream projection that incorrectly declares the tool eligible.
// All evidence checks succeed so only the final action's independent guard can
// prevent a key from being sent. Positive controls ensure the fixture can send.
function approve(tool, questionReplay = false) {
  const keys = [], options = [{ key: '1', label: 'Yes' }];
  const session = { sessionId: 'session', chatName: 'ck-h-test', state: 'needs_you', needsYou: { at: 123 } };
  const pending = { promptId: 'bound-prompt', approvalScope: ['session', 123], toolUse: tool, options, autonomous: { eligible: true } };
  const captured = { kind: 'permission', evidenceStable: true, nativePending: { ...pending }, options,
    dialog: {}, bindingContext: { session } };
  const nativeRequire = createRequire(path.join(__dirname, '../server.js'));
  const context = vm.createContext({
    answeringChats: new Set(),
    hermesPolicy: { get: () => ({ approvals: { operatorReply: 'questions' } }) },
    controlledChat: () => ({ name: 'ck-h-test', provider: 'claude' }),
    require: name => name === './mcp-projection' ? { INPUT_KEYS, dialogAgrees: () => true } : nativeRequire(name),
    toolInputHash,
    actionResult: (status, body) => ({ status, body }),
    _pendingCache: new Map(), _chatLifeCache: { t: 0 }, _sessionsCache: {}, answered: new Map(),
    buildSessionsFresh: () => [session], pendingFor: () => pending,
    hermesAdapters: { pendingFor: () => captured, pendingTool: () => tool }, bindPending: () => {},
    chatsMod: { loadChatsStrict: () => [{ name: 'ck-h-test' }], isAlive: () => true,
      sendKey: (_name, key) => keys.push(key), recordAnswer: () => Date.now() },
  });
  vm.runInContext(identity + action, context);
  const result = context.chatApproveAction('ck-h-test', {
    promptId: pending.promptId, choice: '1', approvalBinding: questionReplay ? { tool: 'AskUserQuestion', inputHash: 'menu', sessionId: 'session', episodeAt: 123 } : approvalBinding(tool, session), approvalOptions: options,
  }, { scope: 'hermes', id: 'hermes-test' });
  return { result, keys };
}

for (const tool of [
  { name: 'Bash', input: { command: 'pwd' } },
  { name: 'Read', input: { file_path: '/workspace/README.md' } },
  { name: 'Grep', input: { pattern: 'test', path: '/workspace' } },
  { name: 'Glob', input: { pattern: '*.md', path: '/workspace' } },
]) test(`final Hermes approval permits bound ${tool.name} without exec-mode keys`, () => {
  const { result, keys } = approve(tool);
  assert.equal(result.status, 200);
  assert.deepEqual(keys, ['1']);
});

for (const tool of [
  { name: 'Edit', input: { file_path: '/workspace/README.md', old_string: 'old', new_string: 'new' } },
  { name: 'Write', input: { file_path: '/workspace/README.md', content: 'new' } },
  ...['run_in_background', 'dangerouslyDisableSandbox'].flatMap(key => [true, false].map(value => ({
    name: 'Bash', input: { command: 'pwd', [key]: value },
  }))),
]) test(`final Hermes approval refuses ${tool.name} ${JSON.stringify(tool.input)} despite eligible projection`, () => {
  const { result, keys } = approve(tool);
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'prompt changed');
  assert.deepEqual(keys, []);
});

test('question prompt binding replayed against a permission prompt is refused', () => {
  const { result, keys } = approve({ name: 'Bash', input: { command: 'pwd' } }, true);
  assert.equal(result.status, 409); assert.equal(result.body.error, 'prompt changed'); assert.deepEqual(keys, []);
});
