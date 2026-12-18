'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HermesLedger } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const { validatePolicy } = require('../hermes-policy');
function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reservation-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let time = Date.now();
  const options = { stateDir, now: () => time };
  const ledger = new HermesLedger(options);
  const reserve = id => ledger.append({ actorId: 'a', host: 'mini', kind: 'create', reservationId: id, status: 'reserved' });
  return { stateDir, options, ledger, reserve, advance: ms => { time += ms; } };
}
test('restart after an interrupted reservation frees cap one and permits creation', async t => {
  const f = fixture(t); f.reserve('orphan'); f.advance(4 * 86400000);
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 0);
  assert.equal(ledger.entries().at(-1).reason, 'interrupted');
  const records = [];
  const policy = validatePolicy({ workspaces: { test: { host: 'mini', path: f.stateDir } }, defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'], caps: { createsPerDay: 10, liveHermesChats: 1, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000 });
  const api = createHermesActions({ policy, ledger, now: f.options.now, chats: () => records, approvals: { list: () => [] }, actions: { create: async body => {
    const chat = { ...body, name: 'ck-h-retry', alive: true, firstPromptSentAt: f.options.now() };
    records.push(chat); return { status: 201, body: chat };
  } } });
  assert.deepEqual(await api.call('cockpit_create', { workspace: 'test', prompt: 'hello' }, { actorId: 'a' }), { status: 'started', chat: 'mini:ck-h-retry' });
  assert.equal(ledger.liveChats().length, 1);
});
test('restart one minute after a reservation frees cap one immediately', async t => {
  const f = fixture(t); f.reserve('recent-orphan'); f.advance(60000);
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 0);
  assert.equal(ledger.accounting()[0].status, 'released');
  const records = [];
  const policy = validatePolicy({ workspaces: { test: { host: 'mini', path: f.stateDir } }, defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'], caps: { createsPerDay: 10, liveHermesChats: 1, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000 });
  const api = createHermesActions({ policy, ledger, now: f.options.now, chats: () => records, approvals: { list: () => [] }, actions: { create: async body => {
    const chat = { ...body, name: 'ck-h-retry-minute', alive: true, firstPromptSentAt: f.options.now() };
    records.push(chat); return { status: 201, body: chat };
  } } });
  assert.deepEqual(await api.call('cockpit_create', { workspace: 'test', prompt: 'hello' }, { actorId: 'a' }), { status: 'started', chat: 'mini:ck-h-retry-minute' });
  assert.equal(ledger.liveChats().length, 1);
});
test('recent restart reservation correlates to a started registry chat before release', t => {
  const f = fixture(t); f.reserve('recent-started'); f.advance(60000);
  fs.writeFileSync(path.join(f.stateDir, 'chats.json'), JSON.stringify([{ name: 'ck-h-recent', createdBy: { scope: 'hermes', id: 'a', reservationId: 'recent-started' } }]));
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.accounting()[0].status, 'started');
  assert.equal(ledger.liveChats()[0].chat, 'ck-h-recent');
  assert.equal(ledger.entries().some(row => row.status === 'released'), false);
});
test('same-instance reservations retain the TTL fallback across rotation', t => {
  const f = fixture(t); f.reserve('same-instance'); f.advance(60000);
  f.ledger.rotate();
  f.ledger.recoverReservations([]);
  assert.equal(f.ledger.accounting()[0].status, 'reserved');
  f.advance(9 * 60000);
  f.ledger.recoverReservations([]);
  assert.equal(f.ledger.accounting()[0].status, 'released');
});
test('load correlates an interrupted launch with its persisted chat and retains original accounting date', t => {
  const f = fixture(t); const reserved = f.reserve('started'); f.advance(4 * 86400000);
  fs.writeFileSync(path.join(f.stateDir, 'chats.json'), JSON.stringify([{ name: 'ck-h-started', createdBy: { scope: 'hermes', id: 'a', reservationId: 'started' } }]));
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 0);
  assert.equal(ledger.liveChats()[0].chat, 'ck-h-started');
  assert.equal(ledger.accounting()[0].ts, reserved.ts);
  assert.equal(ledger.todayCreates(), 0);
  assert.equal(ledger.entries().some(row => row.status === 'released'), false);
});
test('reconciliation recovers started chats and releases aged orphans but retains fresh and approved reservations', t => {
  const f = fixture(t); f.reserve('orphan'); f.reserve('started'); f.reserve('approval');
  f.ledger.append({ actorId: 'a', host: 'mini', kind: 'approval', reservationId: 'approval', approvalId: 'approve', status: 'pending' });
  f.advance(11 * 60000); f.reserve('fresh'); f.reserve('active'); f.advance(11 * 60000);
  f.ledger.recoverReservations([{ name: 'ck-h-started', createdBy: { scope: 'hermes', id: 'a', reservationId: 'started' } }], new Set(['active']));
  assert.deepEqual(f.ledger.accounting().map(row => [row.reservationId, row.status]), [['orphan', 'released'], ['started', 'started'], ['approval', 'pending'], ['fresh', 'released'], ['active', 'reserved']]);
  f.reserve('new'); f.ledger.recoverReservations([]);
  assert.equal(f.ledger.accounting().find(row => row.reservationId === 'new').status, 'reserved');
});
test('load preserves pending approval accounting while releasing an unapproved orphan', t => {
  const f = fixture(t); f.reserve('approval'); f.reserve('orphan');
  f.ledger.append({ actorId: 'a', host: 'mini', kind: 'approval', reservationId: 'approval', approvalId: 'approve', status: 'pending' });
  f.advance(4 * 86400000);
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 1);
  assert.equal(ledger.accounting().find(row => row.reservationId === 'approval').status, 'pending');
});
test('rotation drops released orphan accounting after retained segments expire', t => {
  const f = fixture(t); f.reserve('orphan'); f.advance(4 * 86400000);
  const ledger = new HermesLedger(f.options);
  for (let i = 0; i < 4; i++) ledger.rotate();
  assert.equal(ledger.pendingCreates(), 0);
  assert.equal(ledger.accounting().some(row => row.reservationId === 'orphan'), false);
  assert.equal(fs.readFileSync(ledger.file, 'utf8').includes('orphan'), false);
});
test('rotation does not treat an active reservation as interrupted', t => {
  const f = fixture(t); f.reserve('active'); f.advance(11 * 60000);
  f.ledger.rotate();
  assert.equal(f.ledger.pendingCreates(), 1);
});
test('load preserves an inbox approval persisted before its ledger acknowledgement', t => {
  const f = fixture(t);
  f.ledger.append({ actorId: 'a', host: 'mini', kind: 'create', reservationId: 'approval-gap', approvalId: 'approve', status: 'reserved' });
  fs.writeFileSync(path.join(f.stateDir, 'approvals.json'), JSON.stringify([{ id: 'approve', requestedBy: { scope: 'hermes', id: 'a' }, status: 'pending' }]));
  f.advance(11 * 60000);
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 1);
  assert.equal(ledger.accounting()[0].status, 'pending');
  assert.equal(ledger.accounting()[0].approvalId, 'approve');
});
test('actions reconciliation releases stale reservations and holds on unreadable registry', async t => {
  const f = fixture(t); f.reserve('orphan'); f.advance(11 * 60000);
  const api = createHermesActions({ ledger: f.ledger, chats: () => [], approvals: { list: () => [] }, recoveryChats: () => { throw new Error('unreadable registry'); } });
  await assert.rejects(api.reconcile(), /unreadable registry/);
  assert.equal(f.ledger.pendingCreates(), 1);
  const recovered = createHermesActions({ ledger: f.ledger, chats: () => [], approvals: { list: () => [] } });
  await recovered.reconcile();
  assert.equal(f.ledger.pendingCreates(), 0);
});
test('interrupted approved launch retains its chat even after startup approval recovery fails', t => {
  const f = fixture(t); f.reserve('approved-launch');
  f.ledger.append({ actorId: 'a', host: 'mini', kind: 'approval', reservationId: 'approved-launch', approvalId: 'approve', status: 'pending' });
  f.ledger.append({ actorId: 'a', host: 'mini', kind: 'approval', approvalId: 'approve', status: 'failed' });
  fs.writeFileSync(path.join(f.stateDir, 'chats.json'), JSON.stringify([{ name: 'ck-h-approved', createdBy: { scope: 'hermes', id: 'a', reservationId: 'approved-launch' } }]));
  const ledger = new HermesLedger(f.options);
  assert.equal(ledger.pendingCreates(), 0);
  assert.equal(ledger.liveChats()[0].chat, 'ck-h-approved');
  assert.equal(ledger.todayCreates(), 1);
});
