'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ApprovalsStore, TTL_MS } = require('../approvals');
const { EventSources } = require('../event-sources');
const { HermesEvents } = require('../events-hermes');
const { eventsExtraTool } = require('../mcp-events');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approval-event-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('approval decisions retain exact correlation through disk, peer import and MCP without secrets or replay', async t => {
  const stateDir = directory(t), miniDir = directory(t);
  let now = Date.parse('2026-11-11T01:00:00Z');
  const options = { stateDir, host: 'laptop', now: () => now, policy: { mode: 'peer-source' } };
  const approvals = new ApprovalsStore({ stateDir, now: () => now });
  const events = new HermesEvents(options);
  const source = new EventSources({ stateDir, approvals, events, now: () => now });
  t.after(() => source.close());
  source.sweep();
  const expected = [];
  for (const decision of ['approved', 'denied', 'expired', 'failed']) {
    const entry = approvals.create({ prompt: 'private prompt', title: 'private title', cwd: '/private/work' }, { scope: 'hermes', id: 'private-requester' });
    if (decision === 'expired') now += TTL_MS;
    else if (decision === 'failed') await assert.rejects(approvals.decide(entry.id, 'approve', async () => { throw new Error('private error'); }));
    else await approvals.decide(entry.id, decision === 'approved' ? 'approve' : 'deny', async () => ({ name: 'ck-exact-chat', createdAt: now }));
    source.sweep();
    expected.push({ id: entry.id, decision });
  }
  const restored = new HermesEvents(options);
  const batch = restored.read();
  assert.deepEqual(batch.events.map(event => event.data), expected);
  assert.deepEqual(batch.events.map(event => event.chat), ['ck-exact-chat', undefined, undefined, undefined]);
  assert.deepEqual(batch.events.map(event => event.chatCreatedAt), [Date.parse('2026-11-11T01:00:00Z'), undefined, undefined, undefined]);
  const mini = new HermesEvents({ stateDir: miniDir, host: 'mini', now: () => now, policy: { maxPerHour: 0 } });
  mini.mergePeer('laptop', batch);
  mini.mergePeer('laptop', batch);
  assert.equal(mini.latestSeq(), 4);
  const tool = eventsExtraTool({ getEvents: () => mini, stateDir: miniDir, localHost: 'mini', peerOrigins: { laptop: 'https://laptop.example' } });
  const result = await tool.call({}, { actorId: 'watcher' });
  assert.deepEqual(result.events.map(event => event.data), expected);
  assert.deepEqual(result.events.map(event => event.chatId), ['laptop:ck-exact-chat', undefined, undefined, undefined]);
  assert.deepEqual(result.events.map(event => event.chatCreatedAt), batch.events.map(event => event.chatCreatedAt));
  assert.ok(result.events.every((event, index) => event.host === 'laptop' && event.origin.epoch === batch.epoch && event.origin.seq === index + 1));
  assert.doesNotMatch(JSON.stringify(result), /private|prompt|token|requester/);
  assert.deepEqual(await tool.call({}, { actorId: 'watcher' }), result, 'unacknowledged lease is stable');
});

test('decisions bypass quiet hours and ordinary cap but share the durable per-host urgent cap', t => {
  let now = Date.parse('2026-11-11T01:00:00Z'); // 04:00 Kuwait, still quiet after the rate window clears.
  const options = { stateDir: directory(t), host: 'mini', now: () => now, policy: { maxPerHour: 0, urgentPerHour: 2 } };
  const events = new HermesEvents(options);
  events.emit('approval.pending', { data: { id: 'pending' } });
  assert.ok(events.emit('approval.decided', { data: { id: 'denied', decision: 'denied' } }));
  assert.equal(events.emit('approval.decided', { chat: 'ck-exact', data: { id: 'approved', decision: 'approved' } }), null);
  assert.equal(events.state.buffer.length, 1);
  events.mergePeer('laptop', { epoch: 'laptop-epoch', cursor: 1, events: [{ seq: 1, type: 'approval.decided', data: { id: 'expired', decision: 'expired' } }] });
  assert.equal(events.latestSeq(), 3, 'a peer has an independent urgent quota');
  const restarted = new HermesEvents(options);
  assert.equal(restarted.flush(), null);
  now += 3600000;
  const released = restarted.flush();
  assert.equal(released.type, 'approval.decided');
  assert.equal(released.chat, 'ck-exact');
  assert.deepEqual(released.data, { id: 'approved', decision: 'approved' });
  assert.equal(restarted.state.buffer.length, 0);
  assert.equal(restarted.flush(), null);
});
