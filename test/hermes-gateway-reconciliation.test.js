'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { HermesLedger, promptHash } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const start = source.indexOf('function createHermesGateway(');
const finish = source.indexOf('\nconst hermesGateway =', start);
const createGateway = vm.runInNewContext(source.slice(start, finish) + '\ncreateHermesGateway', {
  require: name => require(path.join(__dirname, '..', name)), URL, Buffer, setTimeout, clearTimeout,
});
const who = { scope: 'hermes', id: 'actor' };
const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-reconcile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = Date.now();
  const ledger = new HermesLedger({ stateDir: root, now: () => now });
  const items = [], calls = [];
  let response = { status: 200, body: { status: 'pending' } };
  const states = [{ alias: 'laptop', status: 'online', selfId: 'peer:mini' }], remoteChats = [];
  const peers = { touch() {}, list: () => states, fleet: () => ({ chats: remoteChats, sessions: [] }),
    forward: async (alias, request) => { calls.push({ alias, ...request }); return response; },
    queue: { list: ({ requestedBy }) => items.filter(item => item.actorId === requestedBy.id) } };
  const gateway = createGateway(peers, ledger);
  const actions = createHermesActions({ gateway, ledger, chats: () => [], approvals: { list: () => [] } });
  peers.request = peers.forward;
  return { gateway, actions, ledger, items, calls, peers, states, remoteChats, advance: ms => { now += ms; }, respond: value => { response = value; } };
}
async function enqueue(f, id, prompt = 'initial task') {
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', reservationId: id, status: 'reserved' });
  f.respond({ queued: id });
  await f.gateway.forward('laptop', 'POST', '/api/chats', { profile: 'dev', prompt, model: 'haiku', createdBy: { reservationId: id } }, { requestedBy: who });
  f.items.push({ id, actorId: who.id, kind: 'create', status: 'pending', ageMs: 0 });
}
for (const outcome of ['approved', 'denied', 'expired']) {
  test(`automatic queued dev reconciliation ${outcome} settles without cockpit_queue and never replays`, async t => {
    const f = setup(t);
    await enqueue(f, 'dev');
    f.items[0].status = 'delivered';
    f.items[0].result = { body: { pendingApproval: approvalId } };
    f.respond({ status: 200, body: { status: 'pending' } });
    await f.actions.reconcile();
    assert.equal(f.ledger.pendingCreates(), 1);
    assert.equal(f.ledger.liveChats().length, 0);
    assert.equal(f.calls.at(-1).route, `/api/approvals/${approvalId}`);
    assert.equal(f.calls.at(-1).requestedBy.id, who.id);
    const before = fs.readFileSync(f.ledger.file, 'utf8');
    f.respond({ status: 200, body: { status: outcome, ...(outcome === 'approved' ? { chatName: 'ck-h-dev' } : {}) } });
    await f.actions.reconcile();
    assert.ok(fs.readFileSync(f.ledger.file, 'utf8').startsWith(before), 'settlement appends, never rewrites');
    assert.equal(f.ledger.pendingCreates(), 0);
    assert.equal(f.ledger.todayCreates(), outcome === 'approved' ? 1 : 0);
    assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-dev'), outcome === 'approved');
    if (outcome === 'approved') {
      f.remoteChats.push({ host: 'laptop', name: 'ck-h-dev', alive: true, firstPromptSentAt: Date.now(),
        [Symbol.for('cockpit.hermesFleetSnapshotAt')]: f.ledger.now() + 1001 });
      await f.actions.reconcile();
      f.remoteChats.length = 0;
      assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-dev'), [promptHash('initial task')]);
      f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat: 'ck-h-dev', status: 'ended' });
    }
    for (let i = 0; i < 4; i++) {
      f.ledger.rotate();
      const count = f.ledger.entries().length;
      await f.actions.reconcile();
      assert.equal(f.ledger.entries().length, count);
      assert.equal(f.ledger.liveChats().length, 0);
    }
    assert.equal(f.ledger.owns(who.id, 'laptop', 'ck-h-dev'), false);
  });
}
test('pruned queue records release reservations append-only even without queue polling', async t => {
  const f = setup(t);
  await enqueue(f, 'seven-day-old');
  await enqueue(f, 'overflow-201');
  f.items.length = 0;
  f.advance(7 * 86400000 + 1);
  const before = fs.readFileSync(f.ledger.file, 'utf8');
  await f.actions.reconcile();
  assert.ok(fs.readFileSync(f.ledger.file, 'utf8').startsWith(before));
  assert.equal(f.ledger.pendingCreates(), 0);
  assert.equal(f.ledger.todayCreates(), 0);
  assert.equal(f.ledger.liveChats().length, 0);
  assert.equal(f.ledger.accounting().every(row => row.status === 'expired'), true);
  const count = f.ledger.entries().length;
  await f.actions.reconcile();
  assert.equal(f.ledger.entries().length, count);
});
test('queued initial prompt is hash-only until delivery then appears in Hermes provenance', async t => {
  const f = setup(t);
  await enqueue(f, 'nondev', 'private original task');
  assert.equal(fs.readFileSync(f.ledger.file, 'utf8').includes('private original task'), false);
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-queued'), []);
  f.items[0].status = 'delivered';
  f.items[0].result = { body: { name: 'ck-h-queued' } };
  f.gateway.queue({ requestedBy: who });
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-queued'), []);
  f.remoteChats.push({ host: 'laptop', name: 'ck-h-queued', alive: true, firstPromptSentAt: Date.now(),
        [Symbol.for('cockpit.hermesFleetSnapshotAt')]: f.ledger.now() + 1001 });
  await f.actions.reconcile();
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-queued'), [promptHash('private original task')]);
});
test('activity reports Hermes queue items without prompts or unrelated UI items', async t => {
  const f = setup(t);
  await enqueue(f, 'visible');
  f.items.push({ id: 'ui-only', actorId: 'ui', kind: 'create', status: 'pending', ageMs: 4 });
  const rows = f.gateway.activityQueue();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'visible');
  assert.equal(rows[0].host, 'laptop');
  assert.equal(rows[0].requestedBy.scope, 'hermes');
  assert.equal(rows[0].requestedBy.id, who.id);
  assert.equal(JSON.stringify(rows).includes('initial task'), false);
  assert.match(source, /queue: hermesGateway\.activityQueue\(\)/);
});
test('queue reads ledger entries and accounting once per call', async t => {
  const f = setup(t);
  for (const id of ['one', 'two', 'three']) await enqueue(f, id);
  let reads = 0, accounts = 0;
  const entries = f.ledger.entries.bind(f.ledger), accounting = f.ledger.accounting.bind(f.ledger);
  f.ledger.entries = () => { reads++; return entries(); };
  f.ledger.accounting = () => { accounts++; return accounting(); };
  assert.equal(f.gateway.queue({ requestedBy: who }).length, 3);
  assert.equal(reads, 1);
  assert.equal(accounts, 1);
});

test('UI-authorized peer cancellation releases laptop approval reservation append-only', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  assert.equal(f.ledger.pendingCreates(), 1);
  const before = fs.readFileSync(f.ledger.file, 'utf8');
  const { handle } = require('../peers-http');
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  let authorized = false;
  f.peers.forward = async (alias, request) => {
    assert.equal(authorized, true);
    assert.equal(request.requestedBy.scope, 'ui');
    assert.equal(request.method, 'DELETE');
    assert.equal(request.route, `/api/approvals/${approvalId}`);
    f.respond({ status: 200, body: { status: 'cancelled' } });
    return { status: 200, body: { status: 'cancelled' } };
  };
  await handle({ method: 'DELETE', headers: {} }, res,
    new URL(`/api/peers/laptop/approvals/${approvalId}`, 'http://mini'),
    { peers: f.peers, requireUiToken() { authorized = true; return true; } });
  assert.equal(res.status, 200);
  await f.actions.reconcile();
  assert.equal(f.ledger.pendingCreates(), 0);
  assert.equal(f.ledger.accounting()[0].status, 'released');
  assert.ok(fs.readFileSync(f.ledger.file, 'utf8').startsWith(before));
});
test('fresh remote closure frees ownership slot, offline or stale evidence does not, resume restores it', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat: 'ck-h-life', status: 'started' });
  const before = fs.readFileSync(f.ledger.file, 'utf8');
  const row = { name: 'ck-h-life', host: 'laptop', alive: false, closed: true };
  f.remoteChats.push(row);
  f.states[0].status = 'offline';
  await f.actions.reconcile(); assert.equal(f.ledger.liveChats().length, 1);
  f.states[0].status = 'online'; row.stale = true;
  await f.actions.reconcile(); assert.equal(f.ledger.liveChats().length, 1);
  delete row.stale;
  f.advance(1001); row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now();
  await f.actions.reconcile(); assert.equal(f.ledger.liveChats().length, 0);
  assert.equal(f.ledger.owns(who.id, 'laptop', row.name), true);
  row.closed = false; row.alive = true;
  f.advance(1001); row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now();
  await f.actions.reconcile(); assert.equal(f.ledger.liveChats()[0].status, 'resumed');
  assert.ok(fs.readFileSync(f.ledger.file, 'utf8').startsWith(before));
});
test('missing queue records retain reservations until retention passes and journal is available', async t => {
  const f = setup(t);
  await enqueue(f, 'missing'); f.items.length = 0;
  await f.actions.reconcile(); assert.equal(f.ledger.pendingCreates(), 1);
  f.advance(7 * 86400000 + 1); f.peers.queue.lastError = 'queue unavailable';
  await f.actions.reconcile(); assert.equal(f.ledger.pendingCreates(), 1);
  f.peers.queue.lastError = null;
  await f.actions.reconcile(); assert.equal(f.ledger.pendingCreates(), 0);
});
test('offline laptop makes no approval calls while mini actions remain available', async t => {
  const f = setup(t);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId, status: 'pending' });
  f.states[0].status = 'offline';
  const chat = { name: 'ck-h-mini', alive: true, createdBy: who };
  f.ledger.append({ actorId: who.id, host: 'mini', kind: 'create', chat: chat.name, status: 'started' });
  const mini = createHermesActions({ policy: {}, ledger: f.ledger, gateway: f.gateway,
    chats: () => [chat], approvals: { list: () => [] }, actions: { kill: async () => ({ status: 200, body: {} }) } });
  assert.equal((await mini.call('cockpit_kill', { chat: 'mini:' + chat.name }, { actorId: who.id })).status, 'killed');
  assert.equal(f.calls.length, 0);
  assert.equal(f.ledger.pendingCreates(), 1);
  // Real transport expiry and identity cases live in hermes-approval-poll-regression.test.js.
});
test('approval polling bounds each call and fairly advances through backlog without overriding transport timeout', async t => {
  const f = setup(t);
  for (let n = 0; n < 8; n++) f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval',
    approvalId: `${n}aaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`, status: 'pending' });
  f.peers.forward = () => { throw new Error('must use bounded request transport'); };
  await f.actions.reconcile(); assert.equal(f.calls.length, 3);
  await f.actions.reconcile(); assert.equal(f.calls.length, 6);
  assert.equal(new Set(f.calls.map(row => row.route)).size, 6);
  assert.ok(f.calls.every(row => row.timeoutMs === undefined));
});

test('queued create pending prompt hash waits for fresh online delivery evidence', async t => {
  const f = setup(t);
  await enqueue(f, 'pending-prompt');
  f.items[0].status = 'delivered';
  f.items[0].result = { body: { name: 'ck-h-pending', promptPending: true } };
  await f.actions.reconcile();
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-pending'), []);
  f.remoteChats.push({ host: 'laptop', name: 'ck-h-pending', alive: true, firstPromptSentAt: Date.now(), stale: true });
  await f.actions.reconcile();
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-pending'), []);
  delete f.remoteChats[0].stale;
  f.remoteChats[0][Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now() + 1001;
  await f.actions.reconcile();
  assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-pending'), [promptHash('initial task')]);
  const count = f.ledger.entries().length;
  await f.actions.reconcile(); assert.equal(f.ledger.entries().length, count);
});

for (const failure of ['promptUndelivered', 'closed', 'dead']) {
  test(`queued pending prompt ${failure} permanently retires its hash after fresh failure evidence`, async t => {
    const f = setup(t);
    await enqueue(f, 'failed-prompt');
    f.items[0].status = 'delivered';
    f.items[0].result = { body: { name: 'ck-h-failed-prompt', promptPending: true } };
    await f.actions.reconcile();
    const row = { host: 'laptop', name: 'ck-h-failed-prompt', alive: failure !== 'dead',
      ...(failure === 'dead' ? {} : { [failure]: true }), stale: true };
    f.remoteChats.push(row);
    await f.actions.reconcile();
    assert.equal(f.ledger.entries().filter(entry => entry.kind === 'first_prompt' && entry.status === 'failed').length, 0);
    delete row.stale;
    row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now() + 1001;
    await f.actions.reconcile();
    const failed = f.ledger.entries().filter(entry => entry.kind === 'first_prompt' && entry.status === 'failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].promptHash, promptHash('initial task'));
    delete row.promptUndelivered; row.closed = false; row.alive = true; row.firstPromptSentAt = Date.now();
    await f.actions.reconcile();
    assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', row.name), []);
    assert.equal(f.ledger.entries().filter(entry => entry.kind === 'first_prompt' && entry.status === 'failed').length, 1);
  });
}

for (const delivered of [true, false]) {
  test(`approved laptop launch waits for delivery evidence (${delivered ? 'sent' : 'undelivered'})`, async t => {
    const f = setup(t);
    f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'approval', approvalId,
      promptHash: promptHash('approval task'), status: 'pending' });
    f.respond({ status: 200, body: { status: 'approved', chatName: 'ck-h-slow-approved' } });
    const row = { host: 'laptop', name: 'ck-h-slow-approved', alive: true, pendingPrompt: 'approval task' };
    f.remoteChats.push(row);
    await f.actions.reconcile();
    assert.equal(f.ledger.pendingCreates(), 0);
    assert.equal(f.ledger.owns(who.id, 'laptop', row.name), true);
    await f.actions.reconcile();
    assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', row.name), []);
    delete row.pendingPrompt;
    row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now() + 1001;
    if (delivered) row.firstPromptSentAt = Date.now();
    else row.promptUndelivered = true;
    await f.actions.reconcile();
    assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', row.name), delivered ? [promptHash('approval task')] : []);
    if (!delivered) assert.equal(f.ledger.entries().at(-1).status, 'failed');
  });
}

for (const delivered of [true, false]) {
  test(`R3 drained create loses delivery flags and waits for fresh ${delivered ? 'sent' : 'failed'} evidence`, async t => {
    const f = setup(t);
    await enqueue(f, 'stripped-flags');
    f.items[0].status = 'delivered';
    // peer-queue resultOf retains name but drops both promptPending and promptUndelivered.
    f.items[0].result = { body: { name: 'ck-h-stripped' } };
    await f.actions.reconcile();
    assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-stripped'), []);
    assert.equal(f.ledger.entries().filter(row => row.kind === 'first_prompt' && row.status === 'pending').length, 1);
    f.remoteChats.push({ host: 'laptop', name: 'ck-h-stripped', alive: true,
      [Symbol.for('cockpit.hermesFleetSnapshotAt')]: f.ledger.now() + 1001,
      ...(delivered ? { firstPromptSentAt: Date.now() } : { promptUndelivered: true }) });
    await f.actions.reconcile();
    assert.deepEqual(f.ledger.promptHashes(who.id, 'laptop', 'ck-h-stripped'), delivered ? [promptHash('initial task')] : []);
    assert.equal(f.ledger.entries().at(-1).status, delivered ? 'sent' : 'failed');
  });
}

for (const operation of ['resume', 'kill']) {
  test(`R3 ${operation} survives cached pre-mutation liveness and respects newer closure`, async t => {
    const f = setup(t);
    const chat = 'ck-h-mutation';
    const row = { host: 'laptop', name: chat, alive: operation === 'kill', closed: false,
      [Symbol.for('cockpit.hermesFleetSnapshotAt')]: f.ledger.now() };
    f.remoteChats.push(row);
    f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat, status: operation === 'kill' ? 'started' : 'ended' });
    const policy = require('../hermes-policy').validatePolicy({ workspaces: { remote: { host: 'laptop', alias: 'test' } },
      defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'],
      caps: { createsPerDay: 10, liveHermesChats: 1, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000 });
    const actions = createHermesActions({ policy, gateway: f.gateway, ledger: f.ledger, chats: () => [], approvals: { list: () => [] } });
    f.respond({ status: 200, body: { ok: true } });
    await actions.call('cockpit_' + operation, { chat: 'laptop:' + chat }, { actorId: who.id });
    await actions.reconcile();
    assert.equal(f.ledger.liveChats().length, operation === 'resume' ? 1 : 0);
    if (operation === 'resume') {
      await assert.rejects(actions.call('cockpit_create', { workspace: 'remote', profile: 'nondev', title: 'cap', prompt: 'task', model: 'haiku' }, { actorId: who.id }), /live Hermes chat limit/);
    }
    f.advance(1000); row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now();
    row.closed = true; row.alive = false;
    await actions.reconcile();
    assert.equal(f.ledger.liveChats().length, operation === 'resume' ? 1 : 0, 'safety margin is strict');
    f.advance(1); row[Symbol.for('cockpit.hermesFleetSnapshotAt')] = f.ledger.now();
    await actions.reconcile();
    assert.equal(f.ledger.liveChats().length, 0, 'genuinely newer closed evidence ends ownership');
  });
}

test('R3 production fleet clock survives real peer caching and never changes serialized fleet shape', async t => {
  const clockStart = source.indexOf('function createHermesFleetClock(');
  const clockEnd = source.indexOf('\nconst hermesFleetClock =', clockStart);
  const clockFactory = vm.runInNewContext(source.slice(clockStart, clockEnd) + '\ncreateHermesFleetClock');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-clock-'));
  fs.writeFileSync(path.join(root, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  let now = 10000;
  const clock = clockFactory(async url => {
    const body = url.pathname === '/api/whoami' ? { scope: 'peer', id: 'peer1' }
      : url.pathname === '/api/chats' ? [{ name: 'ck-h-clock', alive: true, __cockpitHermesSnapshotAt: 999999 }] : [];
    if (url.pathname === '/api/chats') now += 3000; // read crosses a potential mutation
    return new Response(JSON.stringify(body), { headers: { 'X-Cockpit-Peer-Api': '1' } });
  }, () => now);
  const peers = require('../peers').createPeers({ stateDir: root, now: () => now,
    config: { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] }, fetchImpl: clock.fetch });
  clock.wrap(peers);
  t.after(() => { peers.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  peers.start(); peers.touch(); await peers.poll();
  const row = peers.fleet({ closed: true }).chats[0];
  assert.equal(row[Symbol.for('cockpit.hermesFleetSnapshotAt')], 10000, 'read start wins over completion and peer-supplied timestamp');
  assert.deepEqual(JSON.parse(JSON.stringify(row)), { name: 'ck-h-clock', alive: true, host: 'laptop' });
  const direct = await peers.forward('laptop', { method: 'GET', route: '/api/chats', query: { closed: '1' }, requestedBy: { scope: 'ui' } });
  assert.deepEqual(JSON.parse(JSON.stringify(direct.body)), [{ name: 'ck-h-clock', alive: true }], 'direct UI forwarding also strips internal metadata');
  now += 1000;
  await peers.request('laptop', { route: '/api/whoami' });
  assert.equal(peers.fleet({ closed: true }).chats[0][Symbol.for('cockpit.hermesFleetSnapshotAt')], 10000, 'later successful requests never advance cached evidence');
});

test('R3 newly created chat is not ended by a pre-create dead fleet row', async t => {
  const f = setup(t), chat = 'ck-h-created';
  f.remoteChats.push({ host: 'laptop', name: chat, alive: false, closed: true,
    [Symbol.for('cockpit.hermesFleetSnapshotAt')]: f.ledger.now() });
  f.advance(1);
  f.ledger.append({ actorId: who.id, host: 'laptop', kind: 'create', chat, status: 'started' });
  await f.actions.reconcile();
  assert.equal(f.ledger.liveChats().length, 1);
});
