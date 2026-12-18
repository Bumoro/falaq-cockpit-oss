'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { HermesLedger } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const start = source.indexOf('function createHermesGateway(');
const end = source.indexOf('\nconst hermesGateway =', start);
const createGateway = vm.runInNewContext(source.slice(start, end) + '\ncreateHermesGateway', {
  require: name => require(path.join(__dirname, '..', name)), URL, Buffer, setTimeout, clearTimeout,
});
const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
function fixture(t, delay = 0, response = { status: 200, body: { status: 'denied' } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-poll-r3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = new HermesLedger({ stateDir: dir });
  ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  ledger.append({ actorId: 'actor', host: 'laptop', kind: 'create', chat: 'ck-h-running', status: 'started' });
  const state = { alias: 'laptop', status: 'online', selfId: 'peer:mini' };
  const calls = [], delivered = [];
  const peers = { list: () => [state], queue: { list: () => [] },
    fleet: () => ({ chats: [{ host: 'laptop', name: 'ck-h-running', alive: true }], sessions: [] }),
    request(_alias, options) {
      calls.push(options);
      // Model the real transport: timeout changes health, even on a read.
      return new Promise(resolve => setTimeout(() => {
        if ((options.timeoutMs ?? 8000) < delay) {
          state.status = 'offline'; resolve({ status: 504, body: { error: 'timeout' } });
        } else resolve(response);
      }, Math.min(options.timeoutMs ?? 8000, delay)));
    },
    async forward(_alias, options) {
      if (state.status !== 'online') return { queued: 'offline-input' };
      delivered.push(options); return { status: 200, body: { ok: true } };
    },
  };
  const gateway = createGateway(peers, ledger);
  const actions = createHermesActions({ gateway, ledger, policy: {}, chats: () => [], approvals: { list: () => [] } });
  return { gateway, actions, ledger, state, calls, delivered };
}
test('600ms approval read bounds wait without taking laptop offline; following cockpit_say is delivered', async t => {
  const f = fixture(t, 600);
  const began = Date.now();
  await f.gateway.reconcile();
  assert.ok(Date.now() - began < 580, 'caller stops waiting before the slow read completes');
  assert.equal(f.state.status, 'online');
  assert.equal(f.ledger.pendingCreates(), 1, 'late outcome does not settle this call');
  const result = await f.actions.call('cockpit_say', { chat: 'laptop:ck-h-running', text: 'hello' }, { actorId: 'actor' });
  assert.equal(result.status, 'sent');
  assert.equal(f.delivered.length, 1);
  assert.equal(f.calls.length, 1, 'next reconcile reuses the in-flight read');
  assert.equal(f.ledger.pendingCreates(), 0, 'next reconcile consumes completed late evidence');
  assert.equal(f.calls[0].timeoutMs, undefined);
});
for (const selfId of [undefined, 'peer:mini']) test(`approval reads skipped for ${selfId ? 'offline' : 'just-rotated'} peer`, async t => {
  const f = fixture(t);
  f.state.selfId = selfId;
  if (selfId) f.state.status = 'offline';
  await f.gateway.reconcile(); assert.equal(f.calls.length, 0); assert.equal(f.ledger.pendingCreates(), 1);
});
// Use production peers transport: it deliberately drops X-Cockpit-Peer-Api.
async function realFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-real-'));
  fs.writeFileSync(path.join(dir, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  let now = Date.now(), missing = 'approval not found', onRead;
  const ledger = new HermesLedger({ stateDir: dir, now: () => now });
  const calls = [];
  const peers = require('../peers').createPeers({ stateDir: dir, now: () => now,
    config: { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] },
    fetchImpl: async (url, options) => {
      let status = 200, body = [];
      if (url.pathname === '/api/whoami') body = { scope: 'peer', id: 'peer:mini' };
      else if (url.pathname.startsWith('/api/approvals/')) {
        calls.push(url.pathname); if (onRead) await onRead(); status = 404; body = { error: missing };
      } else if (url.pathname === '/api/chats' && options.method === 'POST') body = { name: 'ck-h-next', title: 'next', profile: 'nondev' };
      else if (url.pathname === '/api/chats') body = [{ name: 'ck-h-running', alive: true }];
      return new Response(JSON.stringify(body), { status, headers: { 'X-Cockpit-Peer-Api': '1' } });
    } });
  t.after(() => { peers.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  peers.start();
  peers.touch(); await peers.poll();
  assert.equal(peers.list()[0].status, 'online');
  const gateway = createGateway(peers, ledger);
  const policy = require('../hermes-policy').validatePolicy({ workspaces: { remote: { host: 'laptop', alias: 'test' } },
    defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'],
    caps: { createsPerDay: 10, liveHermesChats: 1, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000 });
  const actions = createHermesActions({ policy, ledger, gateway, chats: () => [], approvals: { list: () => [] } });
  return { ledger, peers, gateway, actions, calls, dir, advance: ms => { now += ms; },
    missing: value => { missing = value; }, onRead: fn => { onRead = fn; } };
}
const expiryBound = require('../approvals').TTL_MS + 30 * 60 * 1000;
test('real peers 404 uses approval timestamp, keeps pre-TTL reservation and releases exactly at TTL plus skew once, allowing create at cap', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'create', reservationId: 'old', status: 'reserved' });
  f.advance(expiryBound);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', reservationId: 'old', approvalId, status: 'pending' });
  for (let n = 0; n < 4; n++) f.ledger.rotate();
  const before = fs.readFileSync(f.ledger.file, 'utf8');
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 1, 'reservation age is insufficient');
  const create = () => f.actions.call('cockpit_create', { workspace: 'remote', profile: 'nondev', title: 'next', prompt: 'task', model: 'haiku' }, { actorId: 'actor' });
  await assert.rejects(create(), /live Hermes chat limit/);
  f.advance(expiryBound - 1);
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 1, 'strictly before boundary');
  f.advance(1);
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 0, JSON.stringify({ entries: f.ledger.entries(), peers: f.peers.list(), calls: f.calls, now: f.ledger.now() }));
  assert.ok(fs.readFileSync(f.ledger.file, 'utf8').startsWith(before));
  await f.gateway.reconcile();
  assert.equal(f.ledger.entries().filter(row => row.approvalId === approvalId && row.status === 'expired').length, 1);
  assert.equal((await create()).status, 'started');
});
test('real peers slow approval read preserves online health and delivers following cockpit_say without queueing', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'create', chat: 'ck-h-running', status: 'started' });
  f.onRead(() => new Promise(resolve => setTimeout(resolve, 600)));
  const began = Date.now();
  await f.gateway.reconcile();
  assert.ok(Date.now() - began < 580, 'caller stops waiting before transport read completes');
  assert.equal(f.peers.list()[0].status, 'online');
  assert.equal((await f.actions.call('cockpit_say', { chat: 'laptop:ck-h-running', text: 'hello' }, { actorId: 'actor' })).status, 'sent');
  assert.equal(f.calls.length, 1, 'following reconcile reuses in-flight read');
  assert.equal(f.peers.queue.list({ alias: 'laptop', requestedBy: { scope: 'hermes', id: 'actor' } }).length, 0);
});
test('real peers principal-mismatch-style approval 404 before TTL stays reserved', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  const response = await f.peers.request('laptop', { route: `/api/approvals/${approvalId}` });
  assert.equal(response.headers['X-Cockpit-Peer-Api'], undefined);
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 1);
});
test('real peers unrelated 404 never releases an aged approval', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  f.advance(expiryBound); f.missing('not found');
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 1);
});
for (const direct of [false, true]) test(`real peers identity rotation during ${direct ? 'direct' : 'reconciled'} aged approval read keeps reservation`, async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  f.advance(expiryBound);
  f.onRead(() => { fs.writeFileSync(path.join(f.dir, 'peer.token'), 'b'.repeat(64), { mode: 0o600 }); });
  if (direct) await f.gateway.forward('laptop', 'GET', `/api/approvals/${approvalId}`, undefined, { requestedBy: { scope: 'hermes', id: 'actor' } });
  else await f.gateway.reconcile();
  assert.equal(f.calls.length, 1, 'approval read reached the transport before rotation');
  assert.equal(f.peers.list()[0].selfId, undefined);
  assert.equal(f.ledger.pendingCreates(), 1);
});
test('approval backlog has a 1.2 second wait budget and never starts a fourth read', async t => {
  const f = fixture(t, 1600);
  for (let n = 1; n < 5; n++) f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval',
    approvalId: `${n}aaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`, status: 'pending' });
  const began = Date.now();
  await f.gateway.reconcile();
  assert.ok(Date.now() - began < 1350, 'bounded budget plus scheduler overhead');
  assert.equal(f.calls.length, 3);
  assert.equal(f.state.status, 'online');
  assert.equal(f.ledger.pendingCreates(), 5);
});

test('legacy accounting-only approval uses retained timestamp for bounded 404 release', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId,
    reservationId: 'legacy', status: 'pending', accounting: true });
  for (let n = 0; n < 4; n++) f.ledger.rotate();
  f.advance(expiryBound - 1);
  await f.gateway.reconcile(); assert.equal(f.ledger.pendingCreates(), 1);
  f.advance(1);
  await f.gateway.reconcile(); await f.gateway.reconcile();
  assert.equal(f.ledger.pendingCreates(), 0);
  assert.equal(f.ledger.entries().filter(row => row.status === 'expired').length, 1);
});
test('rotation writes retained approval before merged accounting so approving status survives', async t => {
  const f = await realFixture(t);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  const pendingTs = f.ledger.now();
  f.advance(1000);
  f.ledger.append({ actorId: 'actor', host: 'laptop', kind: 'approval', approvalId, status: 'approving' });
  for (let n = 0; n < 4; n++) f.ledger.rotate();
  assert.equal(f.ledger.accounting()[0].status, 'approving');
  assert.equal(f.ledger.entries().findLast(row => !row.accounting && row.kind === 'approval').ts, pendingTs);
});
