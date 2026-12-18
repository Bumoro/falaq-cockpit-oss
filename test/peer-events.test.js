'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HermesEvents } = require('../events-hermes');
const { PeerEvents } = require('../peer-events');
function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pull-')); t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = Date.now(), status = 'online', touches = 0;
  const options = { stateDir, host: 'mini', now: () => now, policy: { quietHours: null }, peerOrigins: { laptop: 'https://laptop.example' } };
  const events = new HermesEvents(options), calls = [];
  const peers = { touch() { touches++; }, list: () => [{ alias: 'laptop', status }], async request(alias, options) { calls.push({ alias, ...options }); return { status: 200, body: { epoch: 'epoch-a', cursor: 0, events: [] } }; } };
  const pull = new PeerEvents({ peers, events, now: () => now, ownsChat: (host, chat) => host === 'laptop' && chat === 'ck-owned' });
  return { events, peers, pull, options, calls, get touches() { return touches; }, advance(ms) { now += ms; }, status(value) { status = value; } };
}
test('cadence touch, timeout, status skips and single flight use frozen request API', async t => {
  const f = fixture(t); await f.pull.tick(); await f.pull.tick(); assert.equal(f.calls.length, 1); assert.equal(f.touches, 2);
  assert.deepEqual(f.calls[0], { alias: 'laptop', route: '/api/events-hermes', query: { since: 0, limit: 50 }, timeoutMs: 5000 });
  f.advance(15000); await f.pull.tick(); assert.equal(f.calls.length, 2);
  f.status('offline'); await f.pull.tick(); f.advance(59000); await f.pull.tick(); assert.equal(f.calls.length, 3);
  f.advance(1000); await f.pull.tick(); assert.equal(f.calls.length, 4);
  for (const status of ['disabled', 'auth_error', 'version_mismatch']) { f.status(status); f.advance(60000); await f.pull.tick(); }
  assert.equal(f.calls.length, 4);
  f.status('online'); let resolve; f.peers.request = () => new Promise(r => { resolve = r; });
  const pending = f.pull.tick(); f.advance(60000); await f.pull.tick(); assert.equal(f.pull.inFlight.size, 1);
  resolve({ status: 500 }); await pending; assert.equal(f.pull.inFlight.size, 0);
});
test('durable merge sorts sequence, authenticates ownership, removes forged URLs, and resumes on restart', async t => {
  const f = fixture(t);
  f.peers.request = async () => ({ status: 200, body: { epoch: 'epoch-a', cursor: 3, events: [
    { seq: 2, type: 'chat.needs_you', chat: 'ck-owned', owner: 'other', data: { title: 'Title', pending: { kind: 'permission', promptId: 'a'.repeat(16), options: [{ key: '1', label: 'Yes' }] } } },
    { seq: 1, type: 'chat.finished', chat: 'ck-owned', owner: 'other', data: { title: 'Title', output: 'Done' } },
    { seq: 3, type: 'approval.pending', data: { id: 'abc', prompt: 'Approval', url: 'https://evil.example/m#approval-abc' } },
  ] } });
  await f.pull.tick(); const records = f.events.read({ since: 0 }).events;
  assert.deepEqual(records.map(e => e.type), ['chat.finished', 'chat.needs_you', 'approval.pending']);
  assert.equal(records[0].host, 'laptop'); assert.equal(records[0].owner, 'hermes'); assert.equal(records[2].data.url, undefined);
  const restarted = new HermesEvents(f.options); const calls = [];
  f.peers.request = async (_, options) => { calls.push(options); return { status: 200, body: { epoch: 'epoch-a', cursor: 3, events: [] } }; };
  await new PeerEvents({ peers: f.peers, events: restarted }).tick();
  assert.equal(calls[0].query.since, 3); assert.equal(restarted.read({ since: 0 }).events.length, 3);
});
test('epoch change and cursor ahead yield one gap and advance safely; failed request retains cursor', async t => {
  const f = fixture(t); await f.pull.tick();
  f.peers.request = async () => ({ status: 409, body: { error: 'cursor ahead', epoch: 'epoch-a', latestSeq: 5 } });
  f.advance(15000); await f.pull.tick(); f.advance(15000); await f.pull.tick();
  assert.equal(f.events.read({ since: 0 }).events.length, 1); assert.equal(f.events.state.peerCursors.laptop.seq, 5);
  f.peers.request = async () => ({ status: 200, body: { epoch: 'epoch-b', cursor: 0, events: [], gap: { reason: 'epoch_changed' } } });
  f.advance(15000); await f.pull.tick(); assert.equal(f.events.read({ since: 0 }).events.length, 2);
  f.peers.request = async () => { throw new Error('offline'); }; f.advance(15000); await f.pull.tick();
  assert.deepEqual(f.events.state.peerCursors.laptop, { epoch: 'epoch-b', seq: 0 });
});
test('unproved peer ownership cannot use a forged Hermes owner or ck-h prefix', async t => {
  const f = fixture(t);
  f.peers.request = async () => ({ status: 200, body: { epoch: 'epoch-a', cursor: 2, events: [
    { seq: 1, type: 'chat.finished', chat: 'ck-h-omar', owner: 'hermes', data: { title: 'Private prompt', output: 'Unowned output' } },
    { seq: 2, type: 'chat.needs_you', chat: 'ck-h-omar', owner: 'hermes', data: { title: 'Private prompt', pending: { kind: 'permission', promptId: 'a'.repeat(16), options: [] } } },
  ] } });
  await f.pull.tick(); const records = f.events.read({ since: 0 }).events;
  assert.equal(records.length, 1); assert.equal(records[0].data.title, 'ck-h-omar'); assert.equal(records[0].owner, 'other');
  assert.ok(!JSON.stringify(records).includes('Private prompt'));
});
test('peer normalization bounds malicious nested payload work before durable merge', async t => {
  const f = fixture(t); let errors = 0; f.pull.log = () => errors++;
  const nested = { seq: 1, type: 'digest', data: { events: Array.from({ length: 501 }, () => ({ type: 'peer.online', data: { peer: 'laptop' } })) } };
  f.peers.request = async () => ({ status: 200, body: { epoch: 'epoch-a', cursor: 1, events: [nested] } });
  await f.pull.tick(); assert.equal(errors, 1); assert.equal(f.events.state.peerCursors.laptop, undefined);
});
