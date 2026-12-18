'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ApprovalsStore, TTL_MS } = require('../approvals');
const { approvalSessions, buildMessage, decideNotifications } = require('../notify');
function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approvals-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = 1000;
  const store = new ApprovalsStore({ stateDir, now: () => now });
  return { store, stateDir, advance: ms => { now += ms; } };
}
const request = { prompt: 'review repository', cwd: 'cockpit', model: 'haiku', profile: 'dev' };
const actor = { scope: 'peer', id: 'mini-id', label: 'Mini', principal: 'peer:Mini' };

test('approval stores only launch fields, forces profile/prefix, survives restart privately', t => {
  const { store, stateDir } = fixture(t);
  const entry = store.create({ ...request, token: 'secret', headers: { authorization: 'secret' }, namePrefix: 'evil', ultracode: true }, actor);
  assert.equal(entry.status, 'pending');
  assert.deepEqual(entry.requestedBy, actor);
  assert.equal(entry.body.token, undefined);
  assert.equal(entry.body.headers, undefined);
  assert.equal(entry.body.namePrefix, 'ck-h-');
  assert.equal(entry.body.ultracode, true);
  assert.equal(fs.statSync(path.join(stateDir, 'approvals.json')).mode & 0o777, 0o600);
  assert.deepEqual(new ApprovalsStore({ stateDir, now: () => 1000 }).get(entry.id), entry);
  entry.body.prompt = 'mutated';
  assert.equal(store.get(entry.id).body.prompt, request.prompt);
});

test('approve is durable and cannot launch twice concurrently or after completion', async t => {
  const { store, stateDir } = fixture(t);
  const entry = store.create(request, actor);
  let release, count = 0;
  const first = store.decide(entry.id, 'approve', body => {
    count++;
    assert.equal(body.cwd, 'cockpit');
    assert.equal(body.namePrefix, 'ck-h-');
    return new Promise(resolve => { release = resolve; });
  });
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'approvals.json')))[0].status, 'approving');
  await assert.rejects(store.decide(entry.id, 'approve', () => count++), { statusCode: 409 });
  await assert.rejects(store.decide(entry.id, 'deny'), { statusCode: 409 });
  release({ name: 'ck-h-stub', createdAt: 1234 });
  assert.equal((await first).chatName, 'ck-h-stub');
  assert.equal(store.get(entry.id).status, 'approved');
  const persisted = new ApprovalsStore({ stateDir, now: () => 1000 }).get(entry.id);
  assert.equal(persisted.chatName, 'ck-h-stub');
  assert.equal(persisted.chatCreatedAt, 1234);
  await assert.rejects(store.decide(entry.id, 'approve', () => count++), { statusCode: 409 });
  assert.equal(count, 1);
});

test('deny and expiry never invoke chat creation', async t => {
  const { store, advance } = fixture(t);
  const a = store.create(request, actor), b = store.create(request, actor);
  assert.equal((await store.decide(a.id, 'deny')).status, 'denied');
  advance(TTL_MS);
  assert.equal(store.get(b.id).status, 'expired');
  assert.equal(store.list()[0].status, 'denied');
  await assert.rejects(store.decide(b.id, 'approve', () => assert.fail('expired launch')), { statusCode: 409 });
  await assert.rejects(store.decide('missing', 'approve'), { statusCode: 404 });
});

test('launch failure and interrupted launch fail closed across restarts', async t => {
  const { store, stateDir } = fixture(t);
  const a = store.create(request, actor);
  await assert.rejects(store.decide(a.id, 'approve', async () => { throw new Error('failed'); }), /failed/);
  assert.equal(store.get(a.id).status, 'failed');
  const b = store.create(request, actor);
  const entries = store.list(); entries.find(entry => entry.id === b.id).status = 'approving';
  fs.writeFileSync(path.join(stateDir, 'approvals.json'), JSON.stringify(entries));
  const before = fs.readFileSync(path.join(stateDir, 'approvals.json'), 'utf8');
  const restarted = new ApprovalsStore({ stateDir });
  assert.equal(fs.readFileSync(path.join(stateDir, 'approvals.json'), 'utf8'), before, 'constructor must not write before listener bind');
  assert.equal(restarted.get(b.id).status, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'approvals.json'))).find(entry => entry.id === b.id).status, 'failed', 'first read persists recovered status');
  await assert.rejects(restarted.decide(b.id, 'approve', () => assert.fail('duplicate')), { statusCode: 409 });
});

test('failed expiry persistence stays closed and retries until durable', async t => {
  const { store, advance, stateDir } = fixture(t);
  const entry = store.create(request, actor);
  advance(TTL_MS);
  const save = store.save.bind(store);
  store.save = () => { throw new Error('disk unavailable'); };
  assert.throws(() => store.list(), /disk unavailable/);
  assert.throws(() => store.get(entry.id), /disk unavailable/);
  await assert.rejects(store.decide(entry.id, 'approve', () => assert.fail('expired launch')), /disk unavailable/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'approvals.json')))[0].status, 'pending');
  store.save = save;
  assert.equal(store.list()[0].status, 'expired');
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'approvals.json')))[0].status, 'expired');
  await assert.rejects(store.decide(entry.id, 'approve', () => assert.fail('expired launch')), { statusCode: 409 });
});

test('failed decision persistence never launches a chat', async t => {
  const { store } = fixture(t);
  const entry = store.create(request, actor);
  const save = store.save.bind(store);
  store.save = () => { throw new Error('disk unavailable'); };
  await assert.rejects(store.decide(entry.id, 'approve', () => assert.fail('unrecorded launch')), /disk unavailable/);
  store.save = save;
  assert.equal(store.get(entry.id).status, 'pending');
});

test('approval notifications reuse needs-you delay and deduplication, escape requester and prompt', t => {
  const { store } = fixture(t);
  store.create({ ...request, prompt: '<!channel> review' }, { ...actor, label: '<@USER>' });
  const sessions = approvalSessions(store.list());
  assert.match(sessions[0].sessionId, /^approval:/);
  const config = { enabled: true, delaySec: 1, cooldownMin: 15 };
  const initial = decideNotifications(sessions, {}, config, 1000);
  assert.equal(initial.notifications.length, 0);
  const ready = decideNotifications(sessions, initial.nextState, config, 2000);
  assert.equal(ready.notifications.length, 1);
  assert.equal(decideNotifications(sessions, ready.nextState, config, 3000).notifications.length, 0);
  const message = buildMessage(sessions[0], config);
  assert.match(message, /&lt;!channel&gt;/);
  assert.match(message, /&lt;@USER&gt;/);
  assert.deepEqual(approvalSessions([{ status: 'denied' }]), []);
});

test('pending approvals cap each actor independently and release capacity on denial', async t => {
  const { store } = fixture(t);
  const entries = Array.from({ length: 10 }, () => store.create(request, actor));
  assert.throws(() => store.create(request, actor), { statusCode: 429 });
  assert.equal(store.create(request, { ...actor, id: 'another-peer', label: 'Another peer', principal: 'peer:Another peer' }).status, 'pending');
  await store.decide(entries[0].id, 'deny');
  assert.equal(store.create(request, actor).status, 'pending');
});

test('global retained-byte budget rejects growth without changing durable state', t => {
  const { store, stateDir } = fixture(t);
  store.create({ ...request, title: 'x'.repeat(1100 * 1024) }, actor);
  const before = fs.readFileSync(path.join(stateDir, 'approvals.json'), 'utf8');
  assert.throws(() => store.create({ ...request, title: 'x'.repeat(1100 * 1024) }, { ...actor, id: 'other' }), { statusCode: 429 });
  assert.equal(fs.readFileSync(path.join(stateDir, 'approvals.json'), 'utf8'), before);
  assert.equal(store.list().length, 1);
});

test('prunes terminal history after seven days and retains at most 200 newest terminal entries', t => {
  const { store, stateDir } = fixture(t);
  const sample = store.create(request, actor);
  const now = 20 * TTL_MS;
  const rows = Array.from({ length: 205 }, (_, i) => ({ ...sample, id: 'old-' + i, status: ['denied', 'expired', 'approved', 'failed'][i % 4], decidedAt: now - i, terminalAt: now - i }));
  rows.push({ ...sample, id: 'too-old', status: 'denied', decidedAt: now - 7 * TTL_MS - 1 });
  rows.push({ ...sample, id: 'pending', createdAt: now });
  fs.writeFileSync(path.join(stateDir, 'approvals.json'), JSON.stringify(rows));
  const restarted = new ApprovalsStore({ stateDir, now: () => now });
  const kept = restarted.list();
  assert.equal(kept.length, 201);
  assert.equal(kept.some(entry => entry.id === 'old-199'), true);
  assert.equal(kept.some(entry => entry.id === 'old-200' || entry.id === 'too-old'), false);
  assert.equal(kept.some(entry => entry.id === 'pending'), true);
});

test('legacy oversized terminal history is pruned back under the retained-byte budget', t => {
  const { store, stateDir } = fixture(t);
  const sample = store.create(request, actor);
  const rows = Array.from({ length: 60 }, (_, i) => ({ ...sample, id: 'expired-' + i, status: 'expired', terminalAt: 1000, body: { ...sample.body, prompt: 'x'.repeat(100 * 1024) } }));
  fs.writeFileSync(path.join(stateDir, 'approvals.json'), JSON.stringify(rows));
  const restarted = new ApprovalsStore({ stateDir, now: () => 2000 });
  assert.ok(restarted.list().length < 60);
  assert.ok(fs.statSync(path.join(stateDir, 'approvals.json')).size <= 2 * 1024 * 1024);
});

test('unchanged reads never rewrite approvals, and atomic saves leave no temp files', t => {
  const { store, stateDir } = fixture(t);
  const entry = store.create(request, actor);
  store.save = () => assert.fail('unchanged read must not save');
  store.list(); store.get(entry.id); store.list();
  assert.deepEqual(fs.readdirSync(stateDir), ['approvals.json']);
});

test('corrupt approval JSON is logged and quarantined on first post-bind use', t => {
  const { stateDir } = fixture(t);
  const file = path.join(stateDir, 'approvals.json');
  for (const invalid of ['{broken', '[null]', '{}']) {
    fs.writeFileSync(file, invalid);
    const logs = [];
    const original = console.error;
    console.error = (...args) => logs.push(args.join(' '));
    let restarted;
    try {
      restarted = new ApprovalsStore({ stateDir, now: () => 1000 });
      assert.equal(fs.readFileSync(file, 'utf8'), invalid, 'constructor must not touch durable state');
      restarted.initialize();
    }
    finally { console.error = original; }
    assert.equal(fs.readFileSync(file, 'utf8'), invalid, 'constructor must not mutate a bind winner\'s state');
    assert.deepEqual(restarted.list(), []);
    assert.ok(logs.some(line => line.includes('quarantining')));
    const quarantines = fs.readdirSync(stateDir).filter(name => name.startsWith('approvals.json.corrupt-'));
    assert.ok(quarantines.some(name => fs.readFileSync(path.join(stateDir, name), 'utf8') === invalid));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
  }
});

test('approved creation receives immutable requesting peer identity', async t => {
  const { store } = fixture(t);
  const entry = store.create(request, actor);
  await store.decide(entry.id, 'approve', async (body, requestedBy) => {
    assert.deepEqual(requestedBy, actor);
    requestedBy.id = 'tampered';
    return { name: 'ck-test' };
  });
  assert.deepEqual(store.get(entry.id).requestedBy, actor);
});

test('pending approval cap follows the peer principal across credential rotation', t => {
  const { store } = fixture(t);
  for (let i = 0; i < 10; i++) store.create(request, { ...actor, id: 'credential-' + i });
  assert.throws(() => store.create(request, { ...actor, id: 'replacement' }), /too many pending approvals/);
  assert.equal(store.create(request, { scope: 'peer', id: 'another-host', label: 'Laptop' }).status, 'pending');
});

test('request cancellation is durable and repeat-safe and cannot launch afterward', async t => {
  const { store, stateDir } = fixture(t);
  const entry = store.create(request, actor);
  const cancelled = store.cancel(entry.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(store.cancel(entry.id), cancelled);
  assert.equal(new ApprovalsStore({ stateDir, now: () => 1000 }).get(entry.id).status, 'cancelled');
  let launches = 0;
  await assert.rejects(store.decide(entry.id, 'approve', () => { launches++; }), { statusCode: 409 });
  assert.equal(launches, 0);
  const denied = store.create(request, actor);
  await store.decide(denied.id, 'deny');
  assert.throws(() => store.cancel(denied.id), { statusCode: 409 });
  const approving = store.create(request, actor);
  let finish;
  const decision = store.decide(approving.id, 'approve', () => new Promise(resolve => { finish = resolve; }));
  assert.throws(() => store.cancel(approving.id), { statusCode: 409 });
  finish({ name: 'ck-h-approved' }); await decision;
  assert.throws(() => store.cancel(approving.id), { statusCode: 409 });
});

// A contender must see approvals accepted by the incumbent after construction.
test('approval snapshot loads under its lock only when the bind winner initializes', t => {
  const { store, stateDir } = fixture(t);
  const contender = new ApprovalsStore({ stateDir, now: () => 1000 });
  const accepted = store.create(request, actor);
  assert.deepEqual(contender.entries, []);
  const read = fs.readFileSync;
  let locked = false;
  fs.readFileSync = function(file, ...args) {
    if (file === contender.file) locked = fs.existsSync(contender.file + '.lock');
    return read.call(this, file, ...args);
  };
  try { contender.initialize(); } finally { fs.readFileSync = read; }
  assert.equal(locked, true);
  assert.deepEqual(contender.get(accepted.id), accepted);
  contender.create(request, actor);
  assert.equal(JSON.parse(fs.readFileSync(contender.file)).length, 2);
});

test('merged approval store keeps Hermes identity and notifications separate from peer budgets', t => {
  const { store, stateDir } = fixture(t);
  for (let i = 0; i < 10; i++) store.create(request, { ...actor, id: 'shared-id' });
  let changes = 0;
  store.onChange(() => { changes++; });
  const id = '11111111-1111-4111-8111-111111111111';
  const entry = store.create(request, { scope: 'hermes', id: 'shared-id', label: 'Mini' }, { id });
  assert.equal(entry.id, id);
  assert.deepEqual(entry.requestedBy, { scope: 'hermes', id: 'shared-id', label: 'Hermes · Mini' });
  assert.equal(changes, 1);
  assert.deepEqual(new ApprovalsStore({ stateDir, now: () => 1000 }).get(id), entry);
  assert.throws(() => store.create(request, { ...actor, id: 'rotated-id' }), { statusCode: 429 });
});
