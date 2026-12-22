'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const { parsePrompt } = require('../prompt-reader');
const { screenQuestion } = require('../screen-menu');
const { createProjection } = require('../mcp-projection');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const action = source.slice(source.indexOf('function chatApproveAction('), source.indexOf('async function chatWrapAction('));
const pane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/ask-single-v2.1.304.txt'), 'utf8');
function setup({ policy = 'questions', forwarded = false, label, final = 'same', chat = 'ck-one', toolId = 'tool-one' } = {}) {
  const keys = [], audits = [], answeredMenus = new Map();
  const session = { sessionId: 'one', state: 'needs_you', chatName: chat, needsYou: { at: 100 } };
  const context = { session, evidenceVersion: [1] };
  const pending = Object.defineProperties(parsePrompt(label ? pane.replace('Mango', label) : pane, { continuations: true }), {
    provider: { value: 'claude' }, approvalScope: { value: ['one', 100] }, evidenceStable: { value: true },
    screenToolUse: { value: { name: 'AskUserQuestion', id: toolId, inputHash: 'a'.repeat(64), evidenceSource: 'hook' } },
    screenBindingContext: { value: context },
  });
  pending.promptId = null;
  const question = screenQuestion(pending, { state: 'needs_you' });
  let captures = 0;
  const sandbox = vm.createContext({ require: createRequire(path.join(__dirname, '../server.js')),
    actionResult: (status, body) => ({ status, body }), controlledChat: () => ({ provider: 'claude' }),
    _pendingCache: new Map(), _chatLifeCache: {}, _sessionsCache: {}, answered: new Map(), answeredMenus, answeringChats: new Set(),
    buildSessionsFresh: () => [session], pendingFor: (_name, opts) => {
      assert.equal(opts.fresh, true); assert.equal(opts.strictCapture, true);
      captures++;
      if (captures % 3 === 0 && final !== 'same') {
        if (final === 'failure') throw Error('pane unavailable');
        return { ...pending, evidenceStable: false };
      }
      return pending;
    }, hermesPolicy: { get: () => ({ approvals: { operatorReply: policy } }) },
    sameBindingContext: isDeepStrictEqual, bindingContext: () => context,
    auditLog: { append: row => { audits.push(row); return Promise.resolve(); } },
    chatsMod: { loadChatsStrict: () => [{ name: chat }], isAlive: () => true, sendKey: (_name, key) => keys.push(key) },
  });
  vm.runInContext(action, sandbox);
  const actor = forwarded ? { scope: 'peer', id: 'mini-peer' } : { scope: 'hermes', id: 'hermes-one' };
  const body = { promptId: question.promptId, approvalBinding: question.approvalBinding, choice: '1', basis: 'operator_reply',
    ...(forwarded ? { requestedBy: { scope: 'hermes', id: 'hermes-one' } } : {}) };
  return { keys, audits, body, pending, session, send: changes => sandbox.chatApproveAction(chat, { ...body, ...changes }, actor) };
}
for (const forwarded of [false, true]) test(`question relay ${forwarded ? 'forwarded laptop' : 'local mini'} sends one key, audits and rejects duplicate`, () => {
  const f = setup({ forwarded });
  assert.equal(f.send().status, 200);
  assert.deepEqual(f.keys, ['1']);
  assert.equal(f.audits[0].kind, 'hermes-question');
  assert.equal(f.audits[0].actor.id, 'hermes-one');
  assert.equal(f.audits[0].basis, 'operator_reply');
  assert.match(f.audits[0].menuHash, /^[a-f0-9]{16}$/);
  assert.equal(f.send().status, 409);
  assert.deepEqual(f.keys, ['1']);
});
for (const policy of ['off', 'single_use']) for (const forwarded of [false, true]) test(`${policy} target policy refuses ${forwarded ? 'forwarded' : 'local'} question`, () => {
  const f = setup({ policy, forwarded }); assert.equal(f.send().status, 403); assert.deepEqual(f.keys, []);
});
for (const final of ['changed', 'failure']) test(`final ${final} pane refuses question`, () => {
  const f = setup({ final }); const r = f.send(); assert.equal(r.status, 409); assert.equal(r.body.error, 'prompt changed'); assert.deepEqual(f.keys, []);
});
for (const [label, choice, message] of [["Yes, don't ask again", '1', 'persistent option'], [undefined, '4', 'free-text option forbidden']]) test(`question refuses ${message}`, () => {
  const f = setup({ label }); const r = f.send({ choice }); assert.equal(r.status, 403); assert.equal(r.body.error, message); assert.deepEqual(f.keys, []);
});
test('question refuses autonomous and mismatched scoped prompt ID', () => {
  const f = setup(); assert.equal(f.send({ basis: 'autonomous' }).status, 403);
  assert.equal(f.send({ promptId: 'other-chat-question' }).status, 409); assert.deepEqual(f.keys, []);
});

for (const id of [undefined, '', 'x'.repeat(101), 'invalid\nactor']) test(`forwarded question refuses unauditable actor ${JSON.stringify(id)}`, () => {
  const f = setup({ forwarded: true });
  const result = f.send({ requestedBy: { scope: 'hermes', ...(id === undefined ? {} : { id }) } });
  assert.equal(result.status, 403); assert.equal(result.body.error, 'invalid Hermes actor');
  assert.deepEqual(f.keys, []); assert.deepEqual(f.audits, []);
});

test('chat A served Hermes prompt ID cannot answer an identical menu in chat B with a different tool-use ID', async () => {
  const a = setup({ chat: 'ck-a', toolId: 'tool-a' });
  const b = setup({ chat: 'ck-b', toolId: 'tool-b' });
  const projection = createProjection({
    getPolicy: () => ({ readMaxChars: 8000, workspaces: {}, approvals: { operatorReply: 'questions' } }),
    adapters: {
      listChats: () => [{ name: 'ck-a', alive: true, provider: 'claude' }],
      buildSessions: () => [a.session], readTurns: () => [],
      pendingQuestionForRoute: () => a.pending,
    },
  });
  const served = (await projection.status(await projection.find('ck-a'), 'hermes-one')).pending;
  assert.equal(served.kind, 'question');
  assert.deepEqual(a.pending.options, b.pending.options);
  assert.equal(a.pending.title, b.pending.title);
  assert.notEqual(served.promptId, b.body.promptId);
  // Use B's valid binding to isolate rejection of A's actual served prompt ID.
  const result = b.send({ promptId: served.promptId });
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'prompt changed');
  assert.deepEqual(b.keys, []);
  assert.deepEqual(b.audits, []);
  assert.equal(b.send().status, 200);
});
