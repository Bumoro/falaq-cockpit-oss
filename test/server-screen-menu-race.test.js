'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const action = source.slice(source.indexOf('async function chatMenuKeyAction('), source.indexOf('async function chatWrapAction('));

async function answer(change, finalCapture = 'same', { closeOnIntent = false } = {}) {
  let closed = false;
  const keys = [];
  const answeredMenus = new Map();
  let clock = 100;
  let context = { session: { sessionId: 'one', state: 'needs_you', needsYou: { at: 100 } }, evidenceVersion: [1] };
  const capturedContext = structuredClone(context);
  const pending = { promptId: null, menuHash: 'a'.repeat(16), evidenceStable: true,
    screenBindingContext: capturedContext, options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
  let captures = 0;
  const sandbox = vm.createContext({
    require: createRequire(path.join(__dirname, '../server.js')),
    controlledChat: () => ({ provider: 'claude' }), pendingFor: (_name, options) => {
      assert.equal(options.fresh, true); assert.equal(options.strictCapture, true);
      if (++captures === 1 || finalCapture === 'same') return pending;
      if (finalCapture === 'failure') throw new Error('pane unavailable');
      return { ...pending, menuHash: finalCapture === 'changed' ? 'b'.repeat(16) : undefined };
    },
    actionResult: (status, body) => ({ status, body }),
    Date: { now: () => clock }, answeredMenus, answeringChats: new Set(), _pendingCache: new Map(), _sessionsCache: {},
    sameBindingContext: isDeepStrictEqual, bindingContext: () => context,
    auditLog: { append: () => { closed = closeOnIntent; return Promise.resolve(); } },
    chatsMod: {
      loadChatsStrict: () => [{ name: 'ck-test', closed }],
      isAlive: () => { clock = 2100; if (change) context = change(context); return true; },
      sendKey: (_name, key) => keys.push(key),
    },
  });
  vm.runInContext(action, sandbox);
  const result = await sandbox.chatMenuKeyAction('ck-test', { menuHash: pending.menuHash, key: '1' }, { scope: 'ui' });
  return { result, keys, captures, answeredAt: [...answeredMenus.values()][0] };
}

test('screen answer final boundary sends when the post-capture context stays stable', async () => {
  const { result, keys, captures, answeredAt } = await answer();
  assert.equal(result.status, 200);
  assert.equal(captures, 2);
  assert.deepEqual(keys, ['1']);
  assert.equal(answeredAt, 2100, 'five-second duplicate guard starts after the send, not before the liveness wait');
});
for (const capture of ['changed', 'unparsed', 'failure']) {
  test(`screen answer refuses final ${capture} pane even with unchanged hook/session context`, async () => {
    const { result, keys } = await answer(null, capture);
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'prompt changed');
    assert.deepEqual(keys, []);
  });
}
for (const [name, change] of [
  ['episode', ctx => ({ ...ctx, session: { ...ctx.session, needsYou: { at: 200 } } })],
  ['state', ctx => ({ ...ctx, session: { ...ctx.session, state: 'working' } })],
  ['tool evidence', ctx => ({ ...ctx, evidenceVersion: [2] })],
  ['session', ctx => ({ ...ctx, session: { ...ctx.session, sessionId: 'two' } })],
]) test(`screen answer refuses ${name} change during final liveness check`, async () => {
  const { result, keys } = await answer(change);
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'prompt changed');
  assert.deepEqual(keys, []);
});

test('menu-key route answers 500 instead of leaking a rejection when the actor lookup throws', async () => {
  const start = source.indexOf("      if (req.method === 'POST' && name && action === 'menu-key') {");
  const route = source.slice(start, source.indexOf("      if (req.method === 'POST' && name && action === 'keys') {", start));
  const replies = [];
  let callback;
  const sandbox = vm.createContext({
    req: { method: 'POST', headers: {} }, res: { headersSent: false }, name: 'ck-test', action: 'menu-key', isPeer: false, requestActor: {},
    json: (status, body) => replies.push([status, body]),
    readBody: (_req, cb) => { callback = cb; },
    chatActionActor: () => { throw new Error('actor store unavailable'); },
    pairedDevice: () => null, chatMenuKeyAction: async () => ({ status: 200, body: {} }),
  });
  vm.runInContext(`(() => {${route}})()`, sandbox);
  await callback({}, null);
  assert.deepEqual(JSON.parse(JSON.stringify(replies)), [[500, { error: 'menu key failed' }]]);
});

test('screen answer refuses a chat closed while the intent write was pending', async () => {
  const { result, keys } = await answer(null, 'same', { closeOnIntent: true });
  assert.equal(result.status, 409);
  assert.deepEqual(keys, []);
});
