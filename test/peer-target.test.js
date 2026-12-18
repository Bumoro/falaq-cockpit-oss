const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { IdempotencyStore, MutationLimit, workspaceBody } = require('../peer-target.js');

test('PEER_ROUTES is exactly the reviewed target allowlist', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const table = JSON.parse(JSON.stringify(vm.runInNewContext(source.match(/const PEER_ROUTES = (\[[\s\S]*?\n\]);/)[1])));
  assert.deepEqual(table, [
    ['GET', '/api/whoami'], ['GET', '/api/sessions'], ['GET', '/api/chats'],
    ...['screen', 'cursor', 'messages', 'transcript'].map(action => ['GET', '/api/chats/:name/' + action]),
    ['POST', '/api/chats'], ['POST', '/api/chats/:name/input'], ['POST', '/api/chats/:name/approve'],
    ['POST', '/api/chats/:name/menu-key'],
    ['POST', '/api/chats/:name/wrap', 'owned'], ['POST', '/api/chats/:name/resume', 'owned'],
    ['DELETE', '/api/chats/:name', 'owned'], ['GET', '/api/approvals/:id'],
    ['GET', '/api/chats/:name/mcp'], ['DELETE', '/api/approvals/:id'],
    ['GET', '/api/events-hermes'],
  ]);
});
test('workspace aliases expand home and reject raw paths, inherited keys and invalid config', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ peerPolicy: { workspaces: { cockpit: '~/falaq-cockpit' } } }));
  assert.equal(workspaceBody(dir, { cwd: 'cockpit', namePrefix: 'ck-' }).cwd, path.join(os.homedir(), 'falaq-cockpit'));
  assert.equal(workspaceBody(dir, { cwd: 'cockpit' }).namePrefix, 'ck-h-');
  for (const cwd of ['/tmp', '~/falaq-cockpit', 'toString', '__proto__', '', undefined]) assert.throws(() => workspaceBody(dir, { cwd }), { statusCode: 403 });
});
test('mutation windows are token-specific and expire at sixty seconds', () => {
  let now = 100; const limit = new MutationLimit({ now: () => now });
  for (let i = 0; i < 60; i++) assert.equal(limit.take('peer:a'), 0);
  assert.equal(limit.take('peer:a'), 60); assert.equal(limit.take('peer:b'), 0);
  now += 59001; assert.equal(limit.take('peer:a'), 1);
  now += 999; assert.equal(limit.take('peer:a'), 0);
});
test('mutation limit cannot double-burst across a fixed-window boundary', () => {
  let now = 0; const limit = new MutationLimit({ now: () => now });
  assert.equal(limit.take('peer:a'), 0);
  now = 59999;
  for (let i = 0; i < 59; i++) assert.equal(limit.take('peer:a'), 0);
  now = 60000;
  assert.equal(limit.take('peer:a'), 0); // Only the first request has left the rolling window.
  assert.equal(limit.take('peer:a'), 60);
  assert.equal(limit.take('peer:b'), 0);
  now = 119998; assert.equal(limit.take('peer:a'), 1);
  now = 119999;
  for (let i = 0; i < 59; i++) assert.equal(limit.take('peer:a'), 0);
  assert.equal(limit.take('peer:a'), 1);
});
test('idempotency persists replays, coalesces in-flight requests and refuses uncertain/crashed results', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir);
  const args = ['peer:a', 'key', 'POST', '/api/chats/ck-demo/input', { text: 'secret prompt' }];
  const first = await store.begin(...args);
  const concurrent = store.begin(...args);
  const response = { status: 200, body: '{"ok":true}' };
  store.finish(first.id, response);
  assert.deepEqual((await concurrent).replay, response);
  assert.deepEqual((await new IdempotencyStore(dir).begin(...args)).replay, response);
  await assert.rejects(store.begin('peer:a', 'key', 'POST', '/another', {}), { statusCode: 409 });
  await store.begin('peer:a', 'uncertain', 'POST', '/input', {});
  await assert.rejects(new IdempotencyStore(dir).begin('peer:a', 'uncertain', 'POST', '/input', {}), { statusCode: 409 });
  assert.ok((await store.begin('peer:b', 'key', 'POST', '/input', {})).id);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes('secret prompt'));
});
test('principal retries retain legacy credential reservations across upgrades', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 100;
  const { TokenStore } = require('../security');
  const tokens = new TokenStore(dir);
  const credential = tokens.mint('peer', 'mini');
  const legacy = new IdempotencyStore(dir, { now: () => now });
  const request = ['POST', '/api/chats/ck-demo/input', { text: 'once' }];
  const unknown = await legacy.begin(credential.id, 'unknown', ...request);
  legacy.fail(unknown.id);
  now += 2 * 86400000;
  const completed = await legacy.begin(credential.id, 'completed', ...request);
  const response = { status: 200, body: '{"sent":true}' };
  legacy.finish(completed.id, response);
  tokens.rotate('peer', 'mini', () => {});
  const upgraded = new IdempotencyStore(dir, { now: () => now });
  upgraded.initialize();
  const options = {};
  assert.ok(upgraded.read().every(row => row.actorId === 'peer:mini' && row.legacyId === credential.id));
  const originalRows = upgraded.read();
  await assert.rejects(upgraded.begin('peer:mini', 'unknown', ...request, options), {
    statusCode: 409, message: 'request outcome unknown; inspect the chat before retrying',
  });
  assert.deepEqual((await upgraded.begin('peer:mini', 'completed', ...request, options)).replay, response);
  await assert.rejects(upgraded.begin('peer:mini', 'completed', 'POST', '/another', {}, options), {
    statusCode: 409, message: 'Idempotency-Key already used for another request',
  });
  assert.deepEqual(upgraded.read(), originalRows, 'retries must not create a second reservation');
});
test('capacity refuses new keys and retains the oldest completed key through 48h', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 10; const store = new IdempotencyStore(dir, { now: () => now });
  const args = ['peer:a', 'oldest', 'POST', '/input', {}];
  let executions = 0;
  const response = { status: 200, body: '{}' };
  async function deliver() {
    const entry = await store.begin(...args);
    if (entry.replay) return entry.replay;
    executions++; store.finish(entry.id, response); return response;
  }
  await deliver();
  const rows = store.read();
  rows.push(...Array.from({ length: 4999 }, (_, i) => ({ id: 'newer' + i, actorId: 'peer:a', createdAt: now + 1, response })));
  fs.writeFileSync(store.file, JSON.stringify(rows));
  now += 22 * 3600000;
  await assert.rejects(store.begin('peer:a', 'latest', 'POST', '/input', {}), { statusCode: 429, message: 'peer request capacity full' });
  assert.deepEqual(await deliver(), response);
  assert.equal(executions, 1);
  assert.equal(store.read().length, 5000);
  now = 10 + 48 * 3600000 - 1;
  assert.equal(store.read().length, 5000);
  now += 2;
  assert.equal(store.read().length, 0);
  assert.ok((await store.begin('peer:a', 'latest', 'POST', '/input', {})).id);
});
test('idempotency retains unknown outcomes beyond TTL and refuses a full uncertain actor', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 10; const store = new IdempotencyStore(dir, { now: () => now });
  const args = ['peer:a', 'uncertain', 'POST', '/input', {}];
  const first = await store.begin(...args);
  store.fail(first.id);
  const rows = store.read();
  rows.push(...Array.from({ length: 4999 }, (_, i) => ({ id: 'unknown' + i, actorId: 'peer:a', createdAt: now })));
  fs.writeFileSync(store.file, JSON.stringify(rows));
  now += 2 * 86400000;
  const restarted = new IdempotencyStore(dir, { now: () => now });
  assert.equal(restarted.read().length, 5000);
  await assert.rejects(restarted.begin(...args), { statusCode: 409 });
  await assert.rejects(restarted.begin('peer:a', 'new', 'POST', '/input', {}), { statusCode: 429 });
  assert.ok((await restarted.begin('peer:b', 'new', 'POST', '/input', {})).id);
});
test('an in-flight reservation survives TTL and full-cap rejection until its result is recorded', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 10; const store = new IdempotencyStore(dir, { now: () => now });
  const args = ['peer:a', 'inflight', 'POST', '/input', {}];
  const first = await store.begin(...args);
  const rows = store.read();
  rows.push(...Array.from({ length: 4999 }, (_, i) => ({ id: 'unknown' + i, actorId: 'peer:a', createdAt: now })));
  fs.writeFileSync(store.file, JSON.stringify(rows));
  now += 86400000;
  await assert.rejects(store.begin('peer:a', 'new', 'POST', '/input', {}), { statusCode: 429 });
  const concurrent = store.begin(...args);
  const response = { status: 200, body: '{}' };
  store.finish(first.id, response);
  assert.deepEqual((await concurrent).replay, response);
});
test('one actor filling its cap never evicts another actor replay protection', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-idem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir);
  const response = { status: 200, body: '{"sent":true}' };
  const args = ['peer:b', 'protected', 'POST', '/input', {}];
  store.finish((await store.begin(...args)).id, response);
  const rows = store.read();
  rows.push(...Array.from({ length: 5000 }, (_, i) => ({ id: 'old' + i, actorId: 'peer:a', createdAt: Date.now(), response })));
  fs.writeFileSync(store.file, JSON.stringify(rows));
  await assert.rejects(store.begin('peer:a', 'latest', 'POST', '/input', {}), { statusCode: 429 });
  assert.deepEqual((await store.begin(...args)).replay, response);
  assert.equal(store.read().filter(row => row.actorId === 'peer:a').length, 5000);
  assert.equal(store.read().filter(row => row.actorId === 'peer:b').length, 1);
});

test('pre-side-effect refusal classifier releases only safe input conflicts', () => {
  const { preSideEffectRefusal: classify } = require('../peer-target');
  for (const error of ['busy', 'approval pending', 'draft present']) {
    assert.equal(classify('/api/chats/ck-test/input', 409, JSON.stringify({ error })), true);
    for (const detail of ['', null, 'left in input box']) assert.equal(classify('/api/chats/ck-test/input', 409, JSON.stringify({ error, detail })), false);
    for (const status of [200, 400, 403]) assert.equal(classify('/input', status, JSON.stringify({ error })), false);
    assert.equal(classify('/approve', 409, JSON.stringify({ error })), false);
  }
  for (const body of ['null', '[]', '{broken', '{"error":"prompt changed"}']) assert.equal(classify('/input', 409, body), false);
});
test('release removes durable reservation, resolves waiters and permits same-key delivery', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir), args = ['peer:a', 'key', 'POST', '/input', { text: 'hello' }];
  const first = await store.begin(...args), waiter = store.begin(...args);
  const response = { status: 409, body: '{"error":"busy"}' };
  store.release(first.id, response);
  assert.deepEqual((await waiter).replay, response);
  assert.deepEqual(store.read(), []);
  const next = await store.begin(...args);
  assert.ok(next.id);
  store.finish(next.id, { status: 200, body: '{}' });
  assert.equal((await store.begin(...args)).replay.status, 200);
  store.release(next.id, response); store.release(next.id, response);
});
test('peerComplete retains post-paste conflicts and releases only pre-paste conflicts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-complete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const peerIdempotency = new IdempotencyStore(dir), peerTarget = require('../peer-target');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  for (const detail of [undefined, 'left in input box']) {
    const args = ['peer:a', String(detail), 'POST', '/input', {}], entry = await peerIdempotency.begin(...args);
    const context = { peerIdempotency, peerTarget, entry, parsed: { pathname: '/input' }, res: {}, console, finished: false };
    vm.runInNewContext(source.match(/res.peerComplete = \(status, body\) => \{[\s\S]*?\n          \};/)[0], context);
    context.res.peerComplete(409, JSON.stringify({ error: 'busy', ...(detail ? { detail } : {}) }));
    const retry = await peerIdempotency.begin(...args);
    assert.equal(!!retry.replay, !!detail);
  }
});

test('rate guard refuses before reservation and same key executes after the window', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-rate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const peerLimit = new MutationLimit({ now: () => now });
  const store = new IdempotencyStore(dir, { now: () => now });
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const rateBlock = source.match(/    if \(req.method !== 'GET'\) \{\n(?:      \/\/[^\n]*\n)?      const retry = peerLimit.take\(requestActor.principal\);[\s\S]*?\n    \}/)[0];
  for (let i = 0; i < 60; i++) assert.equal(peerLimit.take('rate-actor'), 0);
  const args = ['rate-actor', 'stable-key', 'POST', '/api/chats/ck-x/input', { text: 'once' }];
  let submissions = 0;
  async function attempt() {
    const context = { req: { method: 'POST' }, requestActor: { principal: 'rate-actor' }, peerLimit,
      res: { setHeader() {} }, peerJson: (res, status, body) => ({ status, body }) };
    const refusal = vm.runInNewContext(`(() => { ${rateBlock} })()`, context);
    if (refusal) return refusal;
    const entry = await store.begin(...args);
    if (entry.replay) return entry.replay;
    submissions++;
    const response = { status: 200, body: '{}' }; store.finish(entry.id, response); return response;
  }
  assert.equal((await attempt()).status, 429);
  assert.deepEqual(store.read(), []);
  now += 60000;
  assert.equal((await attempt()).status, 200);
  assert.equal((await attempt()).status, 200);
  assert.equal(submissions, 1);
});

test('idempotency pending cap remains shared across same-label credentials', async t => {
  const { TokenStore, principalOf } = require('../security');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-principal-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokens = new TokenStore(dir), store = new IdempotencyStore(dir);
  const first = tokens.mint('peer', 'mini');
  const principal = principalOf(first);
  fs.writeFileSync(store.file, JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ id: 'pending-' + i, actorId: principal, createdAt: Date.now() }))));
  const rotated = tokens.rotate('peer', 'mini', () => {});
  await assert.rejects(store.begin(principalOf(rotated), 'new-key', 'POST', '/api/chats', {}), { statusCode: 429 });
  assert.ok((await store.begin(principalOf(tokens.mint('peer', 'other')), 'new-key', 'POST', '/api/chats', {})).id);
});

test('unresolved legacy unknown keys fail closed for every principal indefinitely', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-orphan-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 100;
  const legacy = new IdempotencyStore(dir, { now: () => now });
  const args = ['orphan-key', 'POST', '/input', {}];
  legacy.fail((await legacy.begin('missing-credential', ...args)).id);
  now += 100 * 86400000;
  const restarted = new IdempotencyStore(dir, { now: () => now });
  for (const principal of ['peer:mini', 'peer:other']) {
    await assert.rejects(restarted.begin(principal, ...args), { statusCode: 409, message: 'request outcome unknown; inspect the chat before retrying' });
  }
  assert.equal(restarted.read().length, 1);
  assert.ok((await restarted.begin('peer:mini', 'different-key', 'POST', '/input', {})).id);
});

test('migration interruption before atomic rename preserves every row and restart migrates once', async t => {
  const { TokenStore } = require('../security');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-migration-crash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = () => 1000, tokens = new TokenStore(dir, { now });
  const revoked = tokens.mint('peer', 'mini');
  const rotated = tokens.mint('peer', 'mini');
  const legacy = new IdempotencyStore(dir, { now });
  for (const [credential, key] of [[revoked, 'revoked-key'], [rotated, 'rotated-key']]) {
    legacy.fail((await legacy.begin(credential.id, key, 'POST', '/input', {})).id);
  }
  tokens.revoke(revoked.id); tokens.rotate('peer', 'mini', () => {});
  const original = fs.readFileSync(legacy.file, 'utf8');
  assert.throws(() => new IdempotencyStore(dir, { now, beforeMigrationRename(temp) {
    const migrated = JSON.parse(fs.readFileSync(temp, 'utf8'));
    assert.equal(migrated.length, 2);
    assert.ok(migrated.every(row => row.actorId === 'peer:mini' && row.legacyId));
    throw new Error('simulated crash before rename');
  } }).initialize(), /simulated crash/);
  assert.equal(fs.readFileSync(legacy.file, 'utf8'), original);
  const restarted = new IdempotencyStore(dir, { now });
  restarted.initialize();
  const migrated = fs.readFileSync(legacy.file, 'utf8');
  const again = new IdempotencyStore(dir, { now });
  again.initialize();
  assert.equal(again.read().length, 2);
  assert.equal(fs.readFileSync(legacy.file, 'utf8'), migrated, 'second startup is idempotent');
  for (const key of ['revoked-key', 'rotated-key']) {
    await assert.rejects(restarted.begin('peer:mini', key, 'POST', '/input', {}), { statusCode: 409, message: 'request outcome unknown; inspect the chat before retrying' });
  }
  assert.equal(restarted.read().length, 2);
});

test('sender age header can only refuse unknown keys and never bypass an existing outcome', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-age-header-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hour = 3600000;
  let now = 100 * hour;
  const store = new IdempotencyStore(dir, { now: () => now });
  const args = ['peer:mini', 'known', 'POST', '/input', {}];
  const response = { status: 200, body: '{}' };
  store.finish((await store.begin(...args)).id, response);
  assert.deepEqual((await store.begin(...args, { firstAttemptAt: now - 48 * hour })).replay, response);
  await assert.rejects(store.begin('peer:mini', 'old', 'POST', '/input', {}, { firstAttemptAt: now - 47 * hour - 1 }), { statusCode: 409, message: 'replay window expired' });
  assert.ok((await store.begin('peer:mini', 'boundary', 'POST', '/input', {}, { firstAttemptAt: now - 47 * hour })).id);
  store.fail((await store.begin('peer:mini', 'unknown', 'POST', '/input', {})).id);
  await assert.rejects(store.begin('peer:mini', 'unknown', 'POST', '/input', {}, { firstAttemptAt: now + 100 * hour }), { statusCode: 409, message: 'request outcome unknown; inspect the chat before retrying' });
  now += 48 * hour;
  await assert.rejects(store.begin(...args, { firstAttemptAt: now - 48 * hour }), { statusCode: 409, message: 'replay window expired' });
});

test('orphan completed legacy keys refuse replay under every replacement principal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-orphan-completed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir);
  const args = ['same-key', 'POST', '/input', {}];
  store.finish((await store.begin('missing-credential', ...args)).id, { status: 200, body: '{}' });
  store.initialize();
  for (const principal of ['peer:mini', 'peer:other']) await assert.rejects(store.begin(principal, ...args), { statusCode: 409 });
  assert.equal(store.read().length, 1);
});

test('approval reservations bypass and do not consume the principal capacity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approval-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir);
  fs.writeFileSync(store.file, JSON.stringify(Array.from({ length: 4999 }, (_, i) => ({ id: 'pending-' + i, actorId: 'peer:a', createdAt: Date.now() }))));
  assert.ok((await store.begin('peer:a', 'approval', 'POST', '/api/chats/ck-one/approve', { promptId: 'p1' })).id);
  assert.ok((await store.begin('peer:a', 'input', 'POST', '/api/chats/ck-one/input', {})).id);
  await assert.rejects(store.begin('peer:a', 'input-2', 'POST', '/api/chats/ck-one/input', {}), { statusCode: 429 });
  assert.ok((await store.begin('peer:a', 'approval-2', 'POST', '/api/chats/ck-one/approve', { promptId: 'p2' })).id);
  await assert.rejects(store.begin('peer:a', 'cancel', 'DELETE', '/api/approvals/a1', {}), { statusCode: 429 });
});

test('ledger inspection and clearing remove only completed rows older than the sender window plus one hour for one principal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-clear-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hour = 3600000, now = 100 * hour;
  const store = new IdempotencyStore(dir, { now: () => now });
  const response = { status: 200, body: 'private response' };
  fs.writeFileSync(store.file, JSON.stringify([
    { id: 'old', actorId: 'peer:a', createdAt: now - 24 * hour - 1, response },
    { id: 'boundary', actorId: 'peer:a', createdAt: now - 24 * hour, response },
    { id: 'margin', actorId: 'peer:a', createdAt: now - 23.5 * hour, response },
    { id: 'unknown', actorId: 'peer:a', createdAt: 0 },
    { id: 'other', actorId: 'peer:b', createdAt: 0, response },
  ]));
  const before = store.inspect();
  assert.equal(before.total, 5); assert.equal(before.completed, 4); assert.equal(before.unknown, 1);
  assert.equal(before.principals[0].oldestAt, 0);
  assert.equal(before.oldestRows[0].id, 'unknown');
  assert.ok(!JSON.stringify(before).includes('private response'));
  assert.throws(() => store.clearCompleted(''), { statusCode: 400 });
  assert.deepEqual(store.clearCompleted('peer:a'), { removed: 1 });
  assert.deepEqual(store.readAll().map(row => row.id), ['boundary', 'margin', 'unknown', 'other']);
});

test('migration holds the reservation lock and preserves a concurrent process reservation', async t => {
  const { spawn } = require('child_process');
  const { TokenStore } = require('../security');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-concurrent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const credential = new TokenStore(dir).mint('peer', 'mini');
  const store = new IdempotencyStore(dir);
  store.fail((await store.begin(credential.id, 'legacy', 'POST', '/input', {})).id);
  const modulePath = require.resolve('../peer-target');
  const ready = path.join(dir, 'ready'), release = path.join(dir, 'release');
  function child(script) {
    const process = spawn(global.process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => process.kill());
    let error = ''; process.stderr.on('data', data => { error += data; });
    const done = new Promise((resolve, reject) => { process.on('error', reject); process.on('exit', code => code === 0 ? resolve() : reject(new Error(error || `exit ${code}`))); });
    return { process, done };
  }
  const migration = child(`const fs=require('fs'); const {IdempotencyStore}=require(${JSON.stringify(modulePath)});
    new IdempotencyStore(${JSON.stringify(dir)}, {beforeMigrationRename(){
      fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
      const until=Date.now()+2500;
      while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>until) throw Error('release timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);}
    }}).initialize();`);
  const until = Date.now() + 2500;
  while (!fs.existsSync(ready)) { assert.ok(Date.now() < until, 'migration acquires lock'); await new Promise(resolve => setTimeout(resolve, 5)); }
  const reservation = child(`const {IdempotencyStore}=require(${JSON.stringify(modulePath)}); process.stdout.write('attempting'); new IdempotencyStore(${JSON.stringify(dir)}).begin('peer:other','concurrent','POST','/input',{}).catch(e=>{console.error(e);process.exitCode=1;});`);
  await new Promise(resolve => reservation.process.stdout.once('data', resolve));
  assert.equal(store.readAll().length, 1, 'reservation cannot publish through the held migration lock');
  fs.writeFileSync(release, 'go');
  await Promise.all([migration.done, reservation.done]);
  assert.deepEqual(store.readAll().map(row => row.actorId).sort(), ['peer:mini', 'peer:other']);
  assert.ok(store.readAll().find(row => row.actorId === 'peer:mini').legacyId);
});

test('reservations sync a writable file before rename and the parent directory after rename', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-durable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new IdempotencyStore(dir), descriptors = new Map(), events = [];
  const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  fs.openSync = function(file, flags, ...rest) {
    const fd = original.openSync.call(fs, file, flags, ...rest);
    descriptors.set(fd, { file, flags }); return fd;
  };
  fs.fsyncSync = function(fd) {
    events.push({ event: 'sync', ...descriptors.get(fd) });
    return original.fsyncSync.call(fs, fd);
  };
  fs.renameSync = function(from, to) { events.push({ event: 'rename', from, to }); return original.renameSync.call(fs, from, to); };
  try { assert.ok((await store.begin('peer:a', 'durable', 'POST', '/input', {})).id); }
  finally { Object.assign(fs, original); }
  assert.equal(events.length, 3);
  assert.equal(events[0].event, 'sync'); assert.equal(events[0].flags, 'r+');
  assert.equal(events[1].event, 'rename'); assert.equal(events[1].from, events[0].file); assert.equal(events[1].to, store.file);
  assert.deepEqual(events[2], { event: 'sync', file: dir, flags: 'r' });
});

test('concurrent stale-lock reclaimers preserve mutual exclusion for ledger writes', async t => {
  const { spawn, spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'idempotency.json');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(file + '.lock', JSON.stringify({ pid: deadPid }));
  fs.writeFileSync(file, '[]');
  const ready = path.join(dir, 'ready'), release = path.join(dir, 'release');
  const security = require.resolve('../security');
  const script = `const fs=require('fs'), {withStoreLock}=require(${JSON.stringify(security)}), file=${JSON.stringify(file)};
    const sleep=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
    if(process.argv[1]==='first') {
      const stat=fs.statSync; let paused=false;
      fs.statSync=function(p,...args){const result=stat.call(fs,p,...args); if(p===file+'.lock'&&!paused){paused=true;fs.writeFileSync(${JSON.stringify(ready)},'ready'); const until=Date.now()+2500;while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>until)throw Error('release timeout');sleep();}}return result;};
    }
    process.stdout.write('starting');
    for(let i=0;i<8;i++) withStoreLock(file,()=>{const rows=JSON.parse(fs.readFileSync(file));sleep();rows.push(process.argv[1]+i);fs.writeFileSync(file,JSON.stringify(rows));});`;
  function start(name) {
    const child = spawn(process.execPath, ['-e', script, name], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', data => { stderr += data; });
    t.after(() => child.kill());
    return { child, done: new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`))); }) };
  }
  const first = start('first');
  const until = Date.now() + 2500;
  while (!fs.existsSync(ready)) { assert.ok(Date.now() < until); await new Promise(resolve => setTimeout(resolve, 5)); }
  const second = start('second');
  await new Promise(resolve => second.child.stdout.once('data', resolve));
  assert.equal(JSON.parse(fs.readFileSync(file + '.lock')).pid, deadPid, 'second reclaimer cannot remove the guarded stale lock');
  fs.writeFileSync(release, 'go');
  await Promise.all([first.done, second.done]);
  assert.equal(JSON.parse(fs.readFileSync(file)).length, 16);
  assert.equal(fs.existsSync(file + '.lock.recovery'), false);
});

test('an abandoned recovery guard fails closed without deleting either lock', t => {
  const { withStoreLock } = require('../security');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-recovery-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'idempotency.json');
  fs.writeFileSync(file + '.lock', '{"pid":2147483647}');
  fs.writeFileSync(file + '.lock.recovery', '{"pid":2147483647}');
  const original = Date.now; let tick = original();
  Date.now = () => (tick += 4000);
  try { assert.throws(() => withStoreLock(file, () => assert.fail('must never enter')), /store busy/); }
  finally { Date.now = original; }
  assert.equal(fs.readFileSync(file + '.lock', 'utf8'), '{"pid":2147483647}');
  assert.equal(fs.readFileSync(file + '.lock.recovery', 'utf8'), '{"pid":2147483647}');
});


test('approval reservations have a separate bounded per-principal cap and preserve replay at capacity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approval-bound-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const store = new IdempotencyStore(dir, { now: () => now });
  const args = ['peer:a', 'known-approval', 'POST', '/api/chats/ck-one/approve', { promptId: 'p1' }];
  const response = { status: 200, body: '{}' };
  store.finish((await store.begin(...args)).id, response);
  const rows = store.readAll();
  rows.push(...Array.from({ length: 1999 }, (_, i) => ({ id: 'approval-' + i, actorId: 'peer:a', createdAt: now, capExempt: true })));
  fs.writeFileSync(store.file, JSON.stringify(rows));
  await assert.rejects(store.begin('peer:a', 'new-approval', 'POST', '/api/chats/ck-one/approve', {}), { statusCode: 429, message: 'peer approval capacity full' });
  assert.deepEqual((await store.begin(...args)).replay, response);
  assert.ok((await store.begin('peer:a', 'input', 'POST', '/api/chats/ck-one/input', {})).id);
  assert.ok((await store.begin('peer:b', 'new-approval', 'POST', '/api/chats/ck-one/approve', {})).id);
  now += 48 * 3600000;
  assert.ok((await store.begin('peer:a', 'replacement', 'POST', '/api/chats/ck-one/approve', {})).id);
  await assert.rejects(store.begin('peer:a', 'over-cap', 'POST', '/api/chats/ck-one/approve', {}), { statusCode: 429 });
  assert.equal(store.read().filter(row => row.actorId === 'peer:a' && row.capExempt).length, 2000, 'unknown approvals survive TTL and still count toward their cap');
});

test('ledger initialization refuses to read registry history through a held token-store lock', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-token-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'tokens.json');
  fs.writeFileSync(tokenFile + '.lock', JSON.stringify({ pid: process.pid }));
  const originalRead = fs.readFileSync, originalNow = Date.now;
  let tick = originalNow(), tokenReads = 0;
  fs.readFileSync = function(file, ...args) {
    if (file === tokenFile) tokenReads++;
    return originalRead.call(fs, file, ...args);
  };
  Date.now = () => (tick += 4000);
  try { assert.throws(() => new IdempotencyStore(dir).initialize(), /store busy/); }
  finally { fs.readFileSync = originalRead; Date.now = originalNow; }
  assert.equal(tokenReads, 0);
  assert.equal(fs.existsSync(path.join(dir, 'idempotency.json.lock')), false, 'ledger lock releases on initialization failure');
});


test('create refusal classification enumerates capacity and validation, not uncertain outcomes', () => {
  const { preSideEffectRefusal: classify } = require('../peer-target');
  for (const [status, error] of [
    [429, 'too many pending approvals'], [429, 'approval storage limit reached'],
    [403, 'peer cwd must be an allowed workspace alias'], [403, 'peer workspace must resolve to an absolute path'],
    [400, 'invalid provider'], [400, 'unknown permission profile'], [400, 'invalid model'], [400, 'invalid effort'],
    [400, 'dispatch requires a git repo cwd and branch'], [400, 'dispatch cwd is not a real git repo'],
    [400, 'non-dev profile template missing/invalid at /tmp/profile'],
  ]) {
    assert.equal(classify('/api/chats', status, JSON.stringify({ error })), true, error);
    assert.equal(classify('/api/chats', status, JSON.stringify({ error, detail: 'side effect' })), false);
    assert.equal(classify('/api/chats/ck-a/approve', status, JSON.stringify({ error })), false);
  }
  for (const error of ['tmux new-session failed: refused', 'dispatch worktree/profile setup failed: refused', 'disk full', 'unknown refusal']) {
    for (const status of [400, 429, 503]) assert.equal(classify('/api/chats', status, JSON.stringify({ error })), false);
  }
});
