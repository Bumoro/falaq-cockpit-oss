'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const start = source.indexOf('function createHermesGateway(');
const end = source.indexOf('\nconst hermesGateway =', start);
const createGateway = vm.runInNewContext(source.slice(start, end) + '\ncreateHermesGateway', {
  require: name => require(path.join(__dirname, '..', name)), URL, Buffer,
});
function fixture(policy = null) {
  const calls = [];
  let response = { status: 200, body: {} };
  const gateway = createGateway({
    list: () => [{ alias: 'laptop', status: 'online' }, { alias: 'portable', status: 'disabled' }],
    forward: async (alias, options) => { calls.push(options); return response; },
  }, { owns: () => false, accounting: () => [] }, () => policy);
  const send = (route, method = 'GET', body) => gateway.forward('laptop', method, route, body, { requestedBy: { scope: 'hermes', id: 'actor' } });
  return { gateway, calls, send, respond: value => { response = value; } };
}
test('adapter refuses route normalization and encoded/backslash traversal before any transport', async () => {
  const f = fixture();
  for (const route of [
    '/api/approvals/../chats/ck-private/mcp?view=read&hide=0&owned=1',
    '/api/approvals/%2e%2E/chats/ck-private/mcp?hide=0',
    '/api/approvals/id%2f..%2Fchats/ck-private/mcp',
    '/api/approvals/..\\chats\\ck-private\\mcp?hide=0',
    '/api/approvals/./valid', '/api/approvals/valid\t',
    '//elsewhere/api/chats/ck-private/mcp',
  ]) {
    await assert.rejects(f.send(route), /invalid gateway route/, route);
    assert.equal(f.calls.length, 0, route);
  }
  await f.send('/api/approvals/12345678-1234-1234-1234-123456789abc');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].route, '/api/approvals/12345678-1234-1234-1234-123456789abc');
});
test('approval evidence fails closed for empty/malformed 200 and reports offline re-verification', async () => {
  const f = fixture();
  for (const body of [undefined, null, '', {}, { state: 'needs_you' }, { state: 'needs_you', pending: { kind: 'unparsed' } }]) {
    f.respond({ status: 200, body });
    const result = await f.send('/api/chats/ck-one/approve', 'POST', { promptId: 'abcdefabcdefabcd' });
    assert.ok([403, 409].includes(result.status));
    assert.ok(f.calls.every(call => call.method === 'GET'));
  }
  for (const status of [503, 504]) {
    f.respond({ status, body: { error: 'offline' } });
    const result = await f.send('/api/chats/ck-one/approve', 'POST', { promptId: 'abcdefabcdefabcd' });
    assert.equal(result.body.error, "laptop offline; a permission prompt can't be re-verified");
  }
});
test('disabled peers retain their truthful state for the configured alias', () => {
  assert.equal(fixture().gateway.status('portable').status, 'disabled');
});
test('multiline dev approval create disables queueing across transport race', async () => {
  const f = fixture();
  f.respond({ status: 503, body: { error: 'offline' } });
  assert.equal((await f.send('/api/chats', 'POST', { profile: 'dev', prompt: 'first\nsecond' })).status, 503);
  assert.equal(f.calls[0].noQueue, true);
  assert.equal(f.calls[0].body.prompt, 'first\nsecond');
});


test('gateway forwards an operator question reply through approve with Hermes provenance', async () => {
  const f = fixture({ approvals: { operatorReply: 'questions' } });
  const binding = { tool: 'AskUserQuestion', inputHash: 'menu', sessionId: 'one', episodeAt: 1 };
  const pending = { kind: 'question', promptId: 'abcdefabcdefabcd', approvalBinding: binding, autonomous: { eligible: false } };
  f.respond({ status: 200, body: { state: 'needs_you', pending } });
  const result = await f.send('/api/chats/ck-one/approve', 'POST', { promptId: pending.promptId, approvalBinding: binding, choice: '1', basis: 'operator_reply' });
  assert.equal(result.status, 200);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].query.questions, '1');
  assert.equal(f.calls[1].route, '/api/chats/ck-one/approve');
  assert.equal(f.calls[1].body.requestedBy.scope, 'hermes');
  assert.equal(f.calls[1].body.requestedBy.id, 'actor');
});
for (const policy of ['off', 'single_use', 'questions']) test(`gateway ${policy} rejects autonomous questions`, async () => {
  const f = fixture({ approvals: { operatorReply: policy } });
  const binding = { tool: 'AskUserQuestion', inputHash: 'menu', sessionId: 'one', episodeAt: 1 };
  const pending = { kind: 'question', promptId: 'abcdefabcdefabcd', approvalBinding: binding };
  f.respond({ status: 200, body: { state: 'needs_you', pending } });
  const result = await f.send('/api/chats/ck-one/approve', 'POST', { promptId: pending.promptId, approvalBinding: binding, choice: '1', basis: 'autonomous' });
  assert.equal(result.status, 403);
  assert.equal(f.calls.length, 1);
  if (policy !== 'questions') assert.equal(f.calls[0].query.questions, undefined);
});
