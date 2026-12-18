'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { HermesLedger, promptHash } = require('../hermes-ledger');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
// Exercise the production adapter without binding the server or exporting its internals.
const start = source.indexOf('function createHermesGateway(');
const finish = source.indexOf('\nconst hermesGateway =', start);
const createGateway = vm.runInNewContext(source.slice(start, finish) + '\ncreateHermesGateway', {
  require: name => require(path.join(__dirname, '..', name)), URL, Buffer,
});
const who = { scope: 'hermes', id: 'actor' };
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-adapter-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new HermesLedger({ stateDir: root });
  const states = [{ alias: 'laptop', status: 'online', lastSeenAt: 'today' }], items = [], calls = [];
  let response = { status: 200, body: { ok: true } };
  const peers = { list: () => states, fleet: () => ({ sessions: [{ host: 'mini' }, { host: 'laptop' }], chats: [{ name: 'ck-h-one', host: 'laptop' }] }),
    forward: async (...args) => { calls.push(args); return typeof response === 'function' ? response(...args) : response; }, queue: { list: opts => {
      assert.equal(opts.alias, 'laptop'); assert.equal(opts.requestedBy.scope, 'hermes');
      return items.filter(item => item.actorId === opts.requestedBy.id);
    } } };
  return { gateway: createGateway(peers, ledger), ledger, states, items, calls, respond: value => { response = value; } };
}
test('gateway maps 3b health/cache and preserves actor, idempotency and projection query', async t => {
  const f = setup(t);
  assert.equal(f.gateway.status('missing').status, 'not_configured');
  assert.equal(f.gateway.status('laptop').status, 'online');
  f.states[0].status = 'disabled'; assert.equal(f.gateway.status('laptop').status, 'disabled');
  assert.equal(f.gateway.rows('laptop').sessions.length, 1);
  await f.gateway.forward('laptop', 'GET', '/api/chats/ck-h-one/mcp?view=read&hide=1&owned=0&sent=abcdefabcdefabcd', undefined, { requestedBy: who });
  const read = f.calls[0][1]; assert.equal(read.route, '/api/chats/ck-h-one/mcp');
  assert.equal(read.query.sent, 'abcdefabcdefabcd'); assert.equal(read.query.hide, '1');
  await f.gateway.forward('laptop', 'POST', '/api/chats/ck-h-one/input', { text: 'hello' }, { requestedBy: who, idempotencyKey: 'one' });
  assert.equal(f.calls[1][1].idempotencyKey, 'one'); assert.equal(f.calls[1][1].requestedBy.id, who.id);
  await assert.rejects(f.gateway.forward('laptop', 'GET', '/api/chats', undefined, { requestedBy: { scope: 'ui' } }), /Hermes actor required/);
});
test('queue filters actors, grants delivered ownership once and releases failed model reservations', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', reservationId: 'r1', status: 'reserved' });
  f.respond({ queued: 'q1' });
  await f.gateway.forward('laptop', 'POST', '/api/chats', { model: 'haiku', prompt: 'hello', createdBy: { reservationId: 'r1' } }, { requestedBy: who, idempotencyKey: 'k' });
  f.items.push({ id: 'q1', actorId: who.id, kind: 'create', status: 'delivered', ageMs: 10, result: { body: { name: 'ck-h-one' } } }, { id: 'other', actorId: 'other', status: 'pending' });
  assert.equal(f.gateway.queue({ requestedBy: who }).length, 1);
  assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-one'), true);
  const count = f.ledger.entries().length; f.gateway.queue({ requestedBy: who }); assert.equal(f.ledger.entries().length, count);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', reservationId: 'r2', status: 'reserved' });
  f.respond({ queued: 'q2' });
  await f.gateway.forward('laptop', 'POST', '/api/chats', { model: 'unknown', prompt: 'hello', createdBy: { reservationId: 'r2' } }, { requestedBy: who });
  f.items.push({ id: 'q2', actorId: who.id, kind: 'create', status: 'failed', lastError: 'invalid model', ageMs: 10 });
  assert.equal(f.gateway.queue({ requestedBy: who })[1].error, 'model not available on laptop: unknown');
  assert.equal(f.ledger.pendingCreates(), 0); assert.equal(f.ledger.todayCreates(), 1);
});
test('promptless initial launch disables queueing even if connectivity fails after the status check', async t => {
  const f = setup(t);
  f.respond((_alias, options) => {
    f.states[0].status = 'offline';
    assert.equal(options.noQueue, true);
    return { status: 503, body: { error: 'laptop offline' } };
  });
  const result = await f.gateway.forward('laptop', 'POST', '/api/chats', { model: 'haiku' }, { requestedBy: who });
  assert.equal(result.status, 503);
  assert.equal(result.body.error, 'laptop offline');
  assert.equal(f.ledger.entries().length, 0);
  f.states[0].status = 'online';
  f.respond((_alias, options) => {
    assert.equal(Object.hasOwn(options, 'noQueue'), false);
    return { status: 200, body: { ok: true } };
  });
  await f.gateway.forward('laptop', 'POST', '/api/chats', { prompt: 'short prompt' }, { requestedBy: who });
  await f.gateway.forward('laptop', 'POST', '/api/chats/ck-h-one/input', { text: 'paste' }, { requestedBy: who });
});
test('queued say records only its hash and grants prompt provenance after delivery', async t => {
  const f = setup(t); f.respond({ queued: 'say' });
  await f.gateway.forward('laptop', 'POST', '/api/chats/ck-h-one/input', { text: 'secret prompt' }, { requestedBy: who });
  assert.equal(fs.readFileSync(f.ledger.file, 'utf8').includes('secret prompt'), false);
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-one'), []);
  f.items.push({ id: 'say', actorId: who.id, kind: 'input', chat: 'ck-h-one', status: 'delivered', ageMs: 0 });
  f.gateway.queue({ requestedBy: who });
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-one'), [promptHash('secret prompt')]);
});
test('approved dev ownership requires this actor ledger approval and offline stripped launch refuses', async t => {
  const f = setup(t); f.respond({ status: 200, body: { status: 'approved', chatName: 'ck-h-dev' } });
  const route = '/api/approvals/approval';
  await f.gateway.forward('laptop', 'GET', route, undefined, { requestedBy: who });
  assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-dev'), false);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId: 'approval', status: 'pending' });
  await f.gateway.forward('laptop', 'GET', route, undefined, { requestedBy: who });
  assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-dev'), true);
  f.states[0].status = 'offline';
  await assert.rejects(f.gateway.forward('laptop', 'POST', '/api/chats', { model: 'haiku' }, { requestedBy: who }), /can't be queued/);
});
test('cancelled and expired queued creates release reservations once without granting ownership', t => {
  const f = setup(t);
  for (const status of ['cancelled', 'expired']) {
    f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'queued', reservationId: status, queueId: status, status: 'queued' });
    f.items.push({ id: status, actorId: who.id, kind: 'create', status, ageMs: 10 });
  }
  assert.equal(f.ledger.pendingCreates(), 2);
  f.gateway.queue({ requestedBy: who });
  assert.equal(f.ledger.pendingCreates(), 0); assert.equal(f.ledger.todayCreates(), 0);
  assert.equal(f.ledger.liveChats().length, 0);
  const count = f.ledger.entries().length;
  f.gateway.queue({ requestedBy: who }); assert.equal(f.ledger.entries().length, count);
});
test('delivered dev queue retains its reservation through approval and grants ownership only after approval', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'queued', reservationId: 'dev', queueId: 'dev', status: 'queued' });
  f.items.push({ id: 'dev', actorId: who.id, kind: 'create', status: 'delivered', ageMs: 1, result: { status: 202, body: { pendingApproval: 'approval' } } });
  f.gateway.queue({ requestedBy: who });
  assert.equal(f.ledger.pendingCreates(), 1); assert.equal(f.ledger.todayCreates(), 1);
  assert.equal(f.ledger.liveChats().length, 0);
  f.respond({ status: 200, body: { status: 'approved', chatName: 'ck-h-dev' } });
  await f.gateway.forward('laptop', 'GET', '/api/approvals/approval', undefined, { requestedBy: who });
  assert.equal(f.ledger.pendingCreates(), 0); assert.equal(f.ledger.todayCreates(), 1);
  assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-dev'), true);
});

test('laptop approve rechecks read-only evidence even for relayed answers and preserves prompt binding', async t => {
  const f = setup(t);
  const binding = { tool: 'Bash', inputHash: 'a'.repeat(64), sessionId: 'session', episodeAt: 1 };
  const body = { promptId: 'abcdefabcdefabcd', choice: '1', approvalBinding: binding };
  const pending = { ...body, kind: 'permission', commandExact: true, autonomous: { eligible: true } };
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat: 'ck-h-one', status: 'started' });
  f.respond((_alias, options) => options.method === 'GET'
    ? { status: 200, body: { state: 'needs_you', pending } }
    : { status: 200, body: { ok: true } });
  const send = () => f.gateway.forward('laptop', 'POST', '/api/chats/ck-h-one/approve', body, { requestedBy: who, idempotencyKey: 'approve-key' });
  assert.equal((await send()).status, 200);
  assert.equal(f.calls[0][1].query.owned, '1');
  assert.equal(f.calls[1][1].idempotencyKey, 'approve-key');
  pending.autonomous.eligible = false;
  const before = f.calls.length;
  const denied = await send();
  assert.equal(denied.status, 403); assert.match(denied.body.error, /read-only/);
  assert.equal(f.calls.length, before + 1); // Only fresh evidence; no approval mutation.
  pending.autonomous.eligible = true;
  pending.promptId = 'bbbbbbbbbbbbbbbb';
  assert.equal((await send()).body.error, 'prompt changed');
  pending.promptId = body.promptId;
  pending.approvalBinding = { ...binding, episodeAt: 2 };
  assert.equal((await send()).body.error, 'prompt changed');
});
test('queue reconciliation never reopens denied approvals or ended ownership after ledger rotation', t => {
  const f = setup(t);
  for (const id of ['dev', 'nondev']) f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'queued', reservationId: id, queueId: id, status: 'queued' });
  f.items.push(
    { id: 'dev', actorId: who.id, kind: 'create', status: 'delivered', ageMs: 1, result: { body: { pendingApproval: 'approval' } } },
    { id: 'nondev', actorId: who.id, kind: 'create', status: 'delivered', ageMs: 1, result: { body: { name: 'ck-h-ended' } } },
  );
  f.gateway.queue({ requestedBy: who });
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId: 'approval', status: 'denied' });
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat: 'ck-h-ended', status: 'ended' });
  for (let i = 0; i < 4; i++) {
    f.ledger.rotate();
    const count = f.ledger.entries().length;
    f.gateway.queue({ requestedBy: who });
    assert.equal(f.ledger.entries().length, count);
    assert.equal(f.ledger.pendingCreates(), 0);
    assert.equal(f.ledger.liveChats().length, 0);
    assert.equal(f.ledger.accounting().find(row => row.approvalId === 'approval').status, 'denied');
    assert.equal(f.ledger.accounting().find(row => row.chat === 'ck-h-ended').status, 'ended');
  }
  assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-ended'), false);
});
test('old approved inbox cannot restore retired ownership after ledger reload', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId: 'approval', status: 'pending' });
  f.respond({ status: 200, body: { status: 'approved', chatName: 'ck-h-dev' } });
  await f.gateway.forward('laptop', 'GET', '/api/approvals/approval', undefined, { requestedBy: who });
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat: 'ck-h-dev', status: 'ended' });
  for (let i = 0; i < 4; i++) f.ledger.rotate();
  const reloaded = new HermesLedger({ stateDir: path.dirname(f.ledger.file) });
  assert.equal(reloaded.owns(who.id, 'laptop', 'ck-h-dev'), false);
  const gateway = createGateway({ list: () => [{ alias: 'laptop', status: 'online', selfId: 'peer:mini' }],
    forward: async () => ({ status: 200, body: { status: 'approved', chatName: 'ck-h-dev' } }) }, reloaded);
  const count = reloaded.entries().length;
  await gateway.forward('laptop', 'GET', '/api/approvals/approval', undefined, { requestedBy: who });
  assert.equal(reloaded.entries().length, count);
  assert.equal(reloaded.owns(who.id, 'laptop', 'ck-h-dev'), false);
  assert.equal(reloaded.liveChats().length, 0);
  // The action layer can re-observe the approved inbox after a lifecycle end.
  // Even that newer accounting status must not recover retired ownership.
  reloaded.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId: 'approval', chat: 'ck-h-dev', status: 'approved' });
  for (let i = 0; i < 4; i++) {
    reloaded.rotate();
    await gateway.forward('laptop', 'GET', '/api/approvals/approval', undefined, { requestedBy: who });
    assert.equal(reloaded.owns(who.id, 'laptop', 'ck-h-dev'), false);
    assert.equal(reloaded.liveChats().length, 0);
  }
});
