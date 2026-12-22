'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventSources } = require('../event-sources');
const { ApprovalsStore, TTL_MS } = require('../approvals');
function fixture(t, pairHost = 'laptop.example.net') {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-sources-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = 1000, listCalls = 0;
  const approvals = new ApprovalsStore({ stateDir, now: () => now });
  const list = approvals.list.bind(approvals); approvals.list = () => { listCalls++; return list(); };
  const emitted = [], events = { emit: (type, value) => emitted.push({ type, ...value }) };
  const errors = [];
  const options = { stateDir, approvals, events, pairHost, now: () => now, log: kind => errors.push(kind) };
  return { stateDir, approvals, emitted, errors, options, get calls() { return listCalls; }, advance(ms) { now += ms; }, source: new EventSources(options), create(prompt = 'Review first line\nprivate second line') { return approvals.create({ prompt, title: 'Review', cwd: 'fixture' }, { scope: 'hermes', id: 'hermes-fixture', label: 'Fixture' }); } };
}
test('missing source state starts empty and first run baselines pending and terminal approvals without a burst', async t => {
  const f = fixture(t);
  assert.equal(fs.existsSync(f.source.file), false);
  assert.equal(f.source.initialized, false);
  assert.deepEqual(f.source.state, { approvals: {}, approvalSeen: {}, approvalsInitialized: false });
  const pending = f.create();
  const approved = f.create();
  await f.approvals.decide(approved.id, 'approve', async () => ({ name: 'ck-fixture' }));
  f.source.sweep();
  assert.deepEqual(f.emitted, []);
  assert.equal(f.source.state.approvals[pending.id], 'pending');
  assert.equal(f.source.state.approvals[approved.id], 'approved');
  assert.equal(f.source.initialized, true);
  new EventSources(f.options).sweep();
  assert.deepEqual(f.emitted, []);
});
test('approvals first discovered terminal between sweeps emit only one decided event and do not replay on restart', async t => {
  const f = fixture(t);
  f.source.sweep();
  for (const status of ['approved', 'denied', 'expired', 'failed']) {
    const entry = f.create();
    if (status === 'expired') f.advance(TTL_MS);
    else if (status === 'failed') {
      await assert.rejects(f.approvals.decide(entry.id, 'approve', async () => { throw new Error('fixture failure'); }));
    } else await f.approvals.decide(entry.id, status === 'denied' ? 'deny' : 'approve', async () => ({ name: 'ck-fixture' }));
    f.advance(30000);
    f.source.sweep();
    const expected = [{ type: 'approval.decided', ...(status === 'approved' ? { chat: 'ck-fixture' } : {}), data: { id: entry.id, decision: status } }];
    assert.deepEqual(f.emitted.filter(event => event.data.id === entry.id), expected);
    f.source.markApprovalsDirty();
    f.source.sweep();
    f.source = new EventSources(f.options);
    f.source.sweep();
    assert.deepEqual(f.emitted.filter(event => event.data.id === entry.id), expected);
  }
});
test('decided source only correlates valid approved chat names and never copies approval text or credentials', t => {
  const f = fixture(t); f.source.sweep();
  for (const status of ['approved', 'denied', 'expired', 'failed']) {
    for (const chatName of ['ck-work', undefined, '/private/chat', 'ck-' + 'x'.repeat(41), 'ck-work\nsecret']) {
      const entry = f.create('private prompt');
      Object.assign(f.approvals.entries.find(row => row.id === entry.id), { status, chatName, token: 'private-token' });
      f.source.markApprovalsDirty(); f.source.sweep();
      assert.deepEqual(f.emitted.at(-1), {
        type: 'approval.decided', ...(status === 'approved' && chatName === 'ck-work' ? { chat: chatName } : {}),
        data: { id: entry.id, decision: status },
      });
    }
  }
});
test('first sweep baselines; creates and each terminal transition emit once; restart does not replay', async t => {
  const f = fixture(t); f.create(); f.source.sweep(); assert.equal(f.emitted.length, 0);
  for (const status of ['approved', 'denied', 'expired', 'failed']) {
    const entry = f.create(); f.source.markApprovalsDirty(); f.source.sweep();
    assert.equal(f.emitted.at(-1).type, 'approval.pending');
    assert.equal(f.emitted.at(-1).data.prompt, 'Review first line');
    assert.equal(f.emitted.at(-1).data.url, `https://laptop.example.net/m#approval-${entry.id}`);
    if (status === 'expired') { f.advance(TTL_MS); } else if (status === 'failed') {
      await assert.rejects(f.approvals.decide(entry.id, 'approve', async () => { throw new Error('fixture failure'); }));
    } else await f.approvals.decide(entry.id, status === 'denied' ? 'deny' : 'approve', async () => ({ name: 'ck-fixture' }));
    f.source.markApprovalsDirty(); f.source.sweep();
    assert.ok(f.emitted.some(e => e.type === 'approval.decided' && e.data.id === entry.id && e.data.decision === status));
    const count = f.emitted.length; f.source.sweep(); new EventSources(f.options).sweep(); assert.equal(f.emitted.length, count);
  }
  assert.equal(fs.statSync(f.source.file).mode & 0o777, 0o600);
});
test('one-second sweeps do not list; timer finds expiry within 30 seconds; dirty marker itself has no I/O', t => {
  const f = fixture(t); f.create(); f.source.sweep();
  for (let i = 0; i < 29; i++) { f.advance(1000); f.source.sweep(); }
  assert.equal(f.calls, 1);
  f.advance(1000); f.source.sweep(); assert.equal(f.calls, 2);
  f.advance(TTL_MS - 30000); f.source.sweep(); assert.equal(f.emitted.at(-1).data.decision, 'expired');
  const file = fs.readFileSync(f.source.file, 'utf8'), count = f.calls;
  f.source.markApprovalsDirty(); assert.equal(f.calls, count); assert.equal(fs.readFileSync(f.source.file, 'utf8'), file);
  f.source.sweep(); assert.equal(f.calls, count + 1);
});
test('crash after emit before save causes redelivery rather than loss', t => {
  const f = fixture(t); f.source.sweep(); const entry = f.create();
  f.source.markApprovalsDirty(); f.source._save = () => { throw new Error('crash'); };
  assert.doesNotThrow(() => f.source.sweep()); assert.equal(f.emitted.length, 1);
  assert.deepEqual(f.errors, ['EVENTS_APPROVALS_SOURCE_FAILED']);
  new EventSources(f.options).sweep(); assert.equal(f.emitted.length, 2);
  assert.deepEqual(f.emitted[0], f.emitted[1]); assert.equal(f.emitted[1].data.id, entry.id);
});
test('approving is silent; missing IDs survive 48 hours and are then pruned', t => {
  const f = fixture(t); const entry = f.create(); f.source.sweep();
  f.approvals.entries[0].status = 'approving'; f.source.markApprovalsDirty(); f.source.sweep(); assert.equal(f.emitted.length, 0);
  f.approvals.entries = []; f.advance(48 * 3600000); f.source.sweep(); assert.ok(Object.hasOwn(f.source.state.approvals, entry.id));
  f.advance(30000); f.source.sweep(); assert.ok(!Object.hasOwn(f.source.state.approvals, entry.id));
});
test('approval URL trusts validated public pairHost only; prompt is first line and capped', t => {
  for (const host of ['localhost', 'test.localhost', '127.0.0.1', '127.1', '0.0.0.0', '[::1]', 'host:443', 'host/path', 'user@host', 'https://host', 'bad_host', '', undefined]) {
    const f = fixture(t, host); f.source = new EventSources({ ...f.options, pairHost: host }); f.source.sweep(); f.create('x'.repeat(250) + '\nhttps://evil.example'); f.source.markApprovalsDirty(); f.source.sweep();
    assert.equal(f.emitted[0].data.url, undefined, String(host)); assert.equal(f.emitted[0].data.prompt, 'x'.repeat(200));
  }
  const f = fixture(t); f.source.sweep(); f.approvals.create({ title: 'Fallback\rHidden', cwd: 'fixture' }, { scope: 'hermes', id: 'hermes-fixture' }); f.source.markApprovalsDirty(); f.source.sweep(); assert.equal(f.emitted[0].data.prompt, 'Fallback');
});
test('4b onChange wakes next sweep without doing I/O inside listener; peer requests hide operator prompts', t => {
  const f = fixture(t); f.source.sweep();
  const before = fs.readFileSync(f.source.file, 'utf8'), calls = f.calls;
  const entry = f.approvals.create({ prompt: 'Alex private development instructions', cwd: 'fixture' }, { scope: 'peer', id: 'peer', label: 'mini' });
  assert.equal(f.calls, calls);
  assert.equal(fs.readFileSync(f.source.file, 'utf8'), before);
  assert.equal(f.emitted.length, 0);
  f.source.sweep();
  assert.equal(f.emitted[0].data.id, entry.id);
  assert.equal(f.emitted[0].data.prompt, 'Dev approval requested');
  assert.ok(!JSON.stringify(f.emitted).includes('private development'));
});
function peerFixture(t) {
  const f = fixture(t); const listeners = {}; let rows = [{ alias: 'laptop', status: 'online' }], items = [];
  const peers = { on(type, fn) { listeners[type] = fn; }, list() { return rows; }, queue: { list({ requestedBy }) {
    assert.deepEqual(requestedBy, { scope: 'hermes', id: 'h' });
    return items.filter(i => i.actor === 'h');
  } } };
  const options = { ...f.options, peers, hermesActorIds: () => ['h'], peerDebounceMs: 100 };
  f.source = new EventSources(options);
  return { ...f, options, listeners, status(status) { rows = [{ alias: 'laptop', status }]; listeners.status(); }, items(value) { items = value; listeners.queue(); } };
}
test('peer flap debounce survives restart; disabled produces one offline event; callbacks do no I/O', t => {
  const f = peerFixture(t); f.source.sweep();
  const before = fs.readFileSync(f.source.file, 'utf8'); f.status('offline');
  assert.equal(fs.readFileSync(f.source.file, 'utf8'), before); assert.equal(f.emitted.length, 0);
  f.source.sweep(); f.advance(99); f.status('online'); f.source.sweep(); assert.equal(f.emitted.length, 0);
  f.status('disabled'); f.source.sweep(); f.advance(50);
  f.source = new EventSources(f.options); f.source.sweep(); f.advance(51); f.source.sweep(); f.source.sweep();
  assert.deepEqual(f.emitted, [{ type: 'peer.offline', data: { peer: 'laptop', reason: 'disabled' } }]);
  f.status('online'); f.source.sweep(); f.advance(101); f.source.sweep(); assert.equal(f.emitted[1].type, 'peer.online');
});
test('queue terminal diff unions Hermes actor projections, excludes UI, carries no request prompts, restarts without replay', t => {
  const f = peerFixture(t); f.source.sweep();
  f.items(['delivered', 'failed', 'expired', 'cancelled'].map((status, i) => ({ id: String(i), status, actor: 'h', kind: 'create', lastError: 'refused', prompt: 'SECRET' })).concat([{ id: 'ui', status: 'delivered', actor: 'ui' }]));
  f.source.sweep();
  assert.equal(f.emitted.length, 4); assert.ok(!JSON.stringify(f.emitted).includes('SECRET'));
  assert.deepEqual(f.emitted.map(e => e.data.reason), [undefined, 'refused', 'expired', 'cancelled']);
  assert.ok(f.emitted.every(e => e.data.title === 'create'));
  new EventSources(f.options).sweep(); assert.equal(f.emitted.length, 4);
});
test('queue first run baselines; emit-before-save retries after crash', t => {
  const f = peerFixture(t); f.items([{ id: 'old', status: 'delivered', actor: 'h', kind: 'input' }]); f.source.sweep(); assert.equal(f.emitted.length, 0);
  f.items([{ id: 'new', status: 'delivered', actor: 'h', chat: 'ck-private', kind: 'input' }]);
  f.source._save = () => { throw new Error('crash'); };
  assert.doesNotThrow(() => f.source.sweep());
  assert.deepEqual(f.errors, ['EVENTS_QUEUE_SOURCE_FAILED']);
  new EventSources(f.options).sweep();
  assert.deepEqual(f.emitted[0], f.emitted[1]);
});
test('disabled startup is a silent baseline', t => {
  const f = peerFixture(t); f.status('disabled'); f.source.sweep(); f.advance(1000); f.source.sweep(); assert.equal(f.emitted.length, 0);
});
test('approval prompt privacy uses the shared hot-reloaded switch', t => {
  const f = fixture(t); let hide = true;
  f.source = new EventSources({ ...f.options, hideOperatorPrompts: () => hide }); f.source.sweep();
  hide = false;
  f.approvals.create({ prompt: 'Visible by policy\nSecond line', cwd: 'fixture' }, { scope: 'peer', id: 'peer' });
  f.source.sweep(); assert.equal(f.emitted[0].data.prompt, 'Visible by policy');
});

test('crash after first peer snapshot still baselines historical approvals on restart', t => {
  const f = peerFixture(t); f.create();
  f.source._sweepPeers(); // Crash before the approvals half of the first sweep.
  const stored = JSON.parse(fs.readFileSync(f.source.file, 'utf8'));
  assert.equal(stored.approvalsInitialized, false);
  const restarted = new EventSources(f.options);
  assert.equal(restarted.initialized, false);
  restarted.sweep();
  assert.deepEqual(f.emitted, []);
  assert.equal(JSON.parse(fs.readFileSync(f.source.file, 'utf8')).approvalsInitialized, true);
  f.create('A new request'); restarted.sweep();
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].type, 'approval.pending');
});
test('legacy Stage 1 source snapshots retain initialized approval semantics', t => {
  const f = fixture(t); f.source.sweep();
  const stored = JSON.parse(fs.readFileSync(f.source.file, 'utf8'));
  delete stored.approvalsInitialized;
  fs.writeFileSync(f.source.file, JSON.stringify(stored));
  f.create(); const restarted = new EventSources(f.options);
  assert.equal(restarted.initialized, true); restarted.sweep();
  assert.equal(f.emitted.length, 1);
  assert.equal(f.emitted[0].type, 'approval.pending');
});

test('alternating offline reasons preserve the debounce clock and emit the current reason exactly once', t => {
  const f = peerFixture(t); f.source.sweep();
  f.status('offline'); f.source.sweep();
  const since = f.source.state.peers.laptop.candidate.since;
  for (const status of ['auth_error', 'version_mismatch', 'disabled', 'offline']) {
    f.advance(25); f.status(status); f.source.sweep();
    assert.equal(f.source.state.peers.laptop.candidate.since, since);
    assert.equal(f.source.state.peers.laptop.candidate.reason, status);
    assert.equal(f.emitted.length, 0); // The state must hold strictly longer than the debounce.
  }
  f.advance(1); f.status('auth_error'); f.source.sweep();
  for (const status of ['offline', 'disabled', 'version_mismatch']) {
    f.advance(101); f.status(status); f.source.sweep();
  }
  assert.deepEqual(f.emitted, [{ type: 'peer.offline', data: { peer: 'laptop', reason: 'auth_error' } }]);
});
test('restart preserves an outage candidate across a change of offline reason', t => {
  const f = peerFixture(t); f.source.sweep(); f.status('offline'); f.source.sweep();
  f.advance(50); f.status('auth_error'); f.source.sweep();
  f.source.close(); f.source = new EventSources(f.options);
  f.advance(51); f.status('version_mismatch'); f.source.sweep(); f.source.sweep();
  assert.deepEqual(f.emitted, [{ type: 'peer.offline', data: { peer: 'laptop', reason: 'version_mismatch' } }]);
});
test('peer list, queue and token failures do not suppress urgent approvals and log once per kind', t => {
  for (const failing of ['peers', 'queue', 'tokens']) {
    const f = peerFixture(t); f.source.sweep();
    const fail = () => { throw new Error('private failure details'); };
    if (failing === 'peers') f.options.peers.list = fail;
    if (failing === 'queue') f.options.peers.queue.list = fail;
    if (failing === 'tokens') f.source.hermesActorIds = fail;
    const entry = f.create();
    f.source.sweep(); f.source.sweep();
    assert.deepEqual(f.emitted.map(event => [event.type, event.data.id]), [['approval.pending', entry.id]], failing);
    assert.deepEqual(f.errors, [failing === 'peers' ? 'EVENTS_PEERS_SOURCE_FAILED' : 'EVENTS_QUEUE_SOURCE_FAILED'], failing);
    assert.equal(f.source.approvalsDirty, false);
  }
});
test('approval failures retry independently and each source failure kind logs only once', t => {
  const f = peerFixture(t); f.source.sweep();
  const list = f.approvals.list;
  f.approvals.list = () => { throw new Error('approval unavailable'); };
  f.source.markApprovalsDirty();
  f.status('offline'); f.source.sweep(); f.advance(101); f.source.sweep();
  assert.equal(f.emitted[0].type, 'peer.offline');
  assert.equal(f.source.approvalsDirty, true);
  f.options.peers.list = () => { throw new Error('peer unavailable'); };
  f.source.sweep(); f.source.sweep();
  assert.deepEqual(f.errors, ['EVENTS_APPROVALS_SOURCE_FAILED', 'EVENTS_PEERS_SOURCE_FAILED']);
  f.approvals.list = list; const entry = f.create(); f.source.sweep();
  assert.equal(f.emitted.at(-1).data.id, entry.id);
  assert.equal(f.source.approvalsDirty, false);
});

for (const failing of ['queue', 'tokens']) {
  test(`${failing} failures after a candidate matures never replay peer.offline`, t => {
    const f = peerFixture(t); f.source.sweep();
    f.status('offline'); f.source.sweep();
    const fail = () => { throw new Error('private failure details'); };
    if (failing === 'queue') f.options.peers.queue.list = fail;
    else f.options.hermesActorIds = f.source.hermesActorIds = fail;
    f.advance(101);
    for (let i = 0; i < 19; i++) { f.source.sweep(); f.advance(1000); }
    assert.deepEqual(f.emitted, [{ type: 'peer.offline', data: { peer: 'laptop', reason: 'offline' } }]);
    assert.deepEqual(f.errors, ['EVENTS_QUEUE_SOURCE_FAILED']);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.source.file, 'utf8')).peers.laptop,
      { announced: 'offline', candidate: null });
    f.source.close(); f.source = new EventSources(f.options); f.source.sweep();
    assert.equal(f.emitted.length, 1, 'restart retains the committed peer state');
  });
}

test('queue diff runs independently when the peer list fails', t => {
  const f = peerFixture(t); f.source.sweep();
  f.options.peers.list = () => { throw new Error('unavailable'); };
  f.items([{ id: 'delivered', status: 'delivered', actor: 'h', kind: 'input' }]);
  f.source.sweep(); f.source.sweep();
  assert.deepEqual(f.emitted, [{ type: 'queue.delivered', data: { id: 'delivered', title: 'input' } }]);
  assert.deepEqual(f.errors, ['EVENTS_PEERS_SOURCE_FAILED']);
});
