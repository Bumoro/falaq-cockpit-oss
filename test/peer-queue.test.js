const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createQueue } = require(process.env.CK_REPO_ROOT ? '../peer-queue' : '../src/peer-queue');
const ui = { scope: 'ui' };
function setup(t, extra = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-queue-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let time = 1000;
  const events = [], sent = [];
  const options = { stateDir, now: () => time, checkPeerBody: () => null, emit: (...args) => events.push(args), send: async (alias, item) => { sent.push(item); return { status: 200, body: { name: 'ck-ok', transcript: 'private' } }; }, ...extra };
  const queue = createQueue(options); queue.start();
  return { queue, options, events, sent, stateDir, clock: n => { time = n; } };
}
function add(queue, chat = 'ck-one', extra = {}) { return queue.enqueue({ alias: 'laptop', method: 'POST', route: `/api/chats/${chat}/input`, body: { text: 'hello' }, requestedBy: ui, ...extra }); }
test('queue journals privately; restart retries delivering with the same key; corrupt rows skipped', async t => {
  const s = setup(t); const id = add(s.queue, 'ck-one', { idempotencyKey: 'same-key' }).queued;
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, JSON.stringify({ op: 'attempt', id, at: 1000 }) + '\ncorrupt\n');
  const logs = []; const restored = createQueue({ ...s.options, log: x => logs.push(x) });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600); assert.deepEqual(logs, []);
  restored.start(); assert.match(logs[0], /1 corrupt/); await restored.drain('laptop');
  assert.equal(s.sent[0].idempotencyKey, 'same-key'); assert.equal(restored.list({ requestedBy: ui })[0].status, 'delivered');
  assert.deepEqual(restored.list({ requestedBy: ui })[0].result, { status: 200, body: { name: 'ck-ok' } });
});
test('retry blocks only its lane; failure holds later inputs; release and cancel are explicit', async t => {
  let outcome = 409; const sent = [];
  const s = setup(t, { send: async (_, item) => { sent.push(item); return item.route.includes('ck-one') ? { status: outcome, body: { error: outcome === 409 ? 'busy' : 'draft present' } } : { status: 200, body: {} }; } });
  const first = add(s.queue, 'ck-one', { idempotencyKey: 'first' }).queued;
  const second = add(s.queue).queued, third = add(s.queue).queued; add(s.queue, 'ck-other');
  await s.queue.drain('laptop'); assert.equal(sent.length, 2); assert.equal(s.queue.list({ requestedBy: ui })[1].attempts, 0);
  s.clock(6000); outcome = 400; await s.queue.drain('laptop');
  let rows = s.queue.list({ requestedBy: ui }); assert.equal(rows[0].status, 'failed'); assert.equal(rows[1].status, 'held'); assert.equal(rows[1].heldBy, first);
  assert.equal(s.events.find(e => e[1].id === first)[1].held, 2);
  assert.deepEqual(s.queue.release(second, ui), { ok: true, status: 'pending' }); assert.equal(s.queue.cancel(third, ui).ok, true);
  outcome = 200; await s.queue.drain('laptop'); rows = s.queue.list({ requestedBy: ui });
  assert.equal(rows[1].status, 'delivered'); assert.equal(rows[2].status, 'cancelled'); assert.equal(sent.filter(x => x.id === first)[1].idempotencyKey, 'first');
});
test('retry truth table distinguishes post-paste and unknown-outcome conflicts', async t => {
  for (const [status, body, expected] of [[409,{error:'approval pending'},'pending'],[409,{error:'busy',detail:'left in input box'},'failed'],[503,{error:'request outcome unknown'},'pending'],[409,{error:'request outcome unknown'},'failed'],[403,{error:'forbidden'},'failed'],[429,{},'pending'],[202,{pendingApproval:'id'},'delivered']]) {
    const s = setup(t, { send: async () => ({ status, body }) }); add(s.queue); await s.queue.drain('laptop'); assert.equal(s.queue.list({ requestedBy: ui })[0].status, expected);
  }
});
test('TTL includes held; reads expire; Hermes sees own metadata only and cannot mutate UI items', t => {
  const s = setup(t); const id = add(s.queue).queued; add(s.queue, 'ck-other', { requestedBy: { scope: 'hermes', id: 'h1' } });
  assert.throws(() => s.queue.list({}), TypeError); assert.throws(() => s.queue.cancel(id), TypeError);
  const rows = s.queue.list({ requestedBy: { scope: 'hermes', id: 'h1' } }); assert.equal(rows.length, 1); assert.equal('body' in rows[0], false); assert.equal('preview' in rows[0], false);
  assert.equal(s.queue.cancel(id, { scope: 'hermes', id: 'h1' }).status, 403);
  s.clock(86401000); assert.ok(s.queue.list({ requestedBy: ui }).every(i => i.status === 'failed' && i.lastError === 'outcome unknown'));
});
test('validates before enqueue, enforces caps and never queues approvals', t => {
  const s = setup(t); for (let i = 0; i < 100; i++) assert.equal(add(s.queue).status, 202); assert.equal(add(s.queue).status, 429);
  assert.equal(add(s.queue, 'ck-one', { route: '/api/chats/ck-one/approve' }).status, 400);
  assert.deepEqual(add(s.queue, 'ck-one', { route: '/api/chats/ck-one/menu-key', body: { key: '1', menuHash: 'a'.repeat(16) } }),
    { status: 400, body: { error: 'not queueable' } });
  const invalid = setup(t, { checkPeerBody: () => ({ status: 413, body: { error: 'too long' } }) }); assert.equal(add(invalid.queue).status, 413); assert.equal(invalid.queue.pendingCount('laptop'), 0);
});
test('menu-key cannot replay from a journal disguised as a queued input or create', async t => {
  const s = setup(t), file = path.join(s.stateDir, 'queue.jsonl');
  for (const kind of ['input', 'create']) {
    fs.appendFileSync(file, JSON.stringify({ op: 'enqueue', item: {
      id: `menu-${kind}`, alias: 'laptop', kind, method: 'POST', route: '/api/chats/ck-one/menu-key',
      body: { key: '1', menuHash: 'a'.repeat(16) }, idempotencyKey: `menu-${kind}`, requestedBy: ui,
      createdAt: 1000, firstAttemptAt: 1000, status: 'pending',
    } }) + '\n');
  }
  const logs = [], restored = createQueue({ ...s.options, log: value => logs.push(value) });
  restored.start(); await restored.drain('laptop');
  assert.deepEqual(restored.list({ requestedBy: ui }), []);
  assert.deepEqual(s.sent, []);
  assert.match(logs[0], /2 corrupt journal lines/);
});
test('one in flight per peer, delivering cannot be cancelled', async t => {
  let resolve; const s = setup(t, { send: () => new Promise(r => { resolve = r; }) }); const id = add(s.queue).queued;
  const draining = s.queue.drain('laptop'); await s.queue.drain('laptop'); assert.equal(s.queue.cancel(id, ui).status, 409); resolve({ status: 200, body: {} }); await draining;
});
test('compaction starts only after bind, removes terminal bodies and old rows', t => {
  const s = setup(t); const id = add(s.queue).queued; s.queue.cancel(id, ui); const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, ' '.repeat(1024 * 1024)); const before = fs.readFileSync(file, 'utf8');
  const restored = createQueue(s.options); assert.equal(fs.readFileSync(file, 'utf8'), before); restored.start();
  const row = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).find(row => row.op === 'enqueue'); assert.equal(row.item.body, undefined); assert.ok(row.item.textBytes > 0); assert.equal(Object.hasOwn(row.item, 'op'), false);
});
test('duplicate keys replay even at capacity; mismatched bodies conflict', t => {
  const s=setup(t);const first=add(s.queue,'ck-one',{idempotencyKey:'stable'});
  for(let i=1;i<100;i++) add(s.queue);
  assert.equal(add(s.queue,'ck-one',{idempotencyKey:'stable'}).queued,first.queued);
  assert.equal(add(s.queue,'ck-one',{idempotencyKey:'stable',body:{text:'different'}}).status,409);
});
test('failed creates do not hold later creates and Retry-After gates one lane', async t => {
  let count=0;
  const s=setup(t,{send:async()=>({status:++count===1?400:202,body:{pendingApproval:'approval'}})});
  const create={route:'/api/chats',body:{prompt:'new'}};add(s.queue,'unused',create);add(s.queue,'unused',create);await s.queue.drain('laptop');
  assert.deepEqual(s.queue.list({requestedBy:ui}).map(x=>x.status),['failed','delivered']);
  const r=setup(t,{send:async()=>({status:429,headers:{'Retry-After':'30'},body:{}})});add(r.queue);await r.queue.drain('laptop');r.clock(30999);await r.queue.drain('laptop');assert.equal(r.queue.list({requestedBy:ui})[0].attempts,1);r.clock(31000);await r.queue.drain('laptop');assert.equal(r.queue.list({requestedBy:ui})[0].attempts,2);
});
test('total byte cap spans peers; held items expire and foreign release is denied', async t => {
  const s=setup(t);for(let i=0;i<20;i++) assert.equal(add(s.queue,'ck-one',{alias:`peer${i}`,body:{text:'x'.repeat(100000)}}).status,202);
  assert.equal(add(s.queue,'ck-one',{body:{text:'x'.repeat(100000)}}).status,429);
  const h=setup(t,{send:async()=>({status:409,body:{error:'draft present'}})});add(h.queue);const id=add(h.queue).queued;await h.queue.drain('laptop');assert.equal(h.queue.list({requestedBy:ui})[1].status,'held');assert.equal(h.queue.release(id,{scope:'hermes',id:'h1'}).status,403);h.clock(86401000);assert.equal(h.queue.list({requestedBy:ui})[1].status,'failed');assert.equal(h.queue.list({requestedBy:ui})[1].lastError,'outcome unknown');
});
test('demand check expires offline work without any consumer or successful drain', t => {
  const s=setup(t);add(s.queue);assert.equal(s.queue.hasPending('laptop'),true);s.clock(86401000);assert.equal(s.queue.hasPending('laptop'),false);assert.equal(s.events.at(-1)[1].status,'failed');assert.equal(s.events.at(-1)[1].reason,'outcome unknown');
});
test('crash after durable head failure restores holds and preserves later explicit release', async t => {
  const s = setup(t, { send: async () => ({ status: 409, body: { error: 'draft present' } }) });
  const first = add(s.queue).queued, second = add(s.queue).queued;
  const file = path.join(s.stateDir, 'queue.jsonl');
  const original = fs.fsyncSync;
  const injection = t.mock.method(fs, 'fsyncSync', fd => {
    original(fd);
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
    if (row.op === 'status' && row.status === 'failed') throw new Error('injected crash after failure persisted');
  });
  await assert.rejects(s.queue.drain('laptop'), /queue unavailable/);
  injection.mock.restore();
  let sent = 0;
  const options = { ...s.options, send: async () => { sent++; return { status: 200, body: {} }; } };
  const restored = createQueue(options); restored.start();
  assert.deepEqual(restored.list({ requestedBy: ui }).map(i => [i.status, i.heldBy]), [['failed', undefined], ['held', first]]);
  await restored.drain('laptop'); assert.equal(sent, 0);
  assert.equal(restored.release(second, ui).ok, true);
  const released = createQueue(options); released.start(); await released.drain('laptop');
  assert.equal(sent, 1); assert.equal(released.list({ requestedBy: ui })[1].status, 'delivered');
});
test('partial journal tail is repaired after bind before acknowledging the next enqueue', t => {
  const s = setup(t); add(s.queue);
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, '{"op":"enqueue","item":{"body":"broken ☃');
  const damaged = fs.readFileSync(file);
  const restored = createQueue({ ...s.options, log: () => {} });
  assert.deepEqual(fs.readFileSync(file), damaged);
  restored.start();
  const accepted = add(restored, 'ck-next', { idempotencyKey: 'after-tail' });
  assert.equal(accepted.status, 202);
  const restarted = createQueue(s.options); restarted.start();
  assert.equal(restarted.list({ requestedBy: ui }).find(i => i.id === accepted.queued).status, 'pending');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2);
});
test('compaction failure logs and keeps the original journal and in-memory rows usable', async t => {
  const s = setup(t); const terminal = add(s.queue).queued; s.queue.cancel(terminal, ui);
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, ' '.repeat(1024 * 1024) + '\n');
  const before = fs.readFileSync(file), logs = [];
  const original = fs.renameSync;
  const injection = t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination === file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return original(source, destination);
  });
  const restored = createQueue({ ...s.options, log: message => logs.push(message) });
  assert.doesNotThrow(() => restored.start()); injection.mock.restore();
  assert.match(logs[0], /maintenance failed/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(restored.list({ requestedBy: ui })[0].preview, 'hello');
  const next = add(restored, 'ck-next'); assert.equal(next.status, 202);
  await restored.drain('laptop');
  assert.equal(restored.list({ requestedBy: ui }).find(i => i.id === next.queued).status, 'delivered');
});

test('cancel and release return 503 on append failure and while unavailable until restart', async t => {
  for (const action of ['cancel', 'release']) {
    const s = setup(t, { send: async () => ({ status: 400, body: { error: 'draft' } }) });
    add(s.queue); const id = add(s.queue).queued;
    if (action === 'release') await s.queue.drain('laptop');
    const before = s.queue.list({ requestedBy: ui });
    const injection = t.mock.method(fs, 'openSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
    const expected = { status: 503, body: { error: 'queue unavailable' } };
    assert.deepEqual(s.queue[action](id, ui), expected);
    injection.mock.restore();
    assert.deepEqual(s.queue.cancel(id, ui), expected);
    assert.deepEqual(s.queue.release(id, ui), expected);
    assert.deepEqual(add(s.queue), expected);
    assert.deepEqual(s.queue.list({ requestedBy: ui }), before);
    const restored = createQueue(s.options); restored.start();
    assert.equal(restored.lastError, null);
    assert.equal(restored[action](id, ui).ok, true);
  }
});

// Existing journals predate first-attempt timing and cannot be replayed safely.
test('legacy queue rows fail closed when the replay deadline is unknown', async t => {
  const s = setup(t); const id = add(s.queue).queued;
  const file = path.join(s.stateDir, 'queue.jsonl');
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete row.item.firstAttemptAt; delete row.item.replayDeadline;
  fs.writeFileSync(file, JSON.stringify(row) + '\n');
  const restored = createQueue(s.options); restored.start(); await restored.drain('laptop');
  assert.equal(s.sent.length, 0);
  const item = restored.list({ requestedBy: ui }).find(i => i.id === id);
  assert.equal(item.status, 'failed'); assert.equal(item.lastError, 'outcome unknown');
});

test('drain rechecks replay deadline after another lane spends time in flight', async t => {
  const { REPLAY_WINDOW } = require(process.env.CK_REPO_ROOT ? '../peer-queue' : '../src/peer-queue');
  const sent = [];
  const s = setup(t, { send: async (_, item) => { sent.push(item.route); s.clock(1000 + REPLAY_WINDOW); return { status: 200, body: {} }; } });
  add(s.queue, 'ck-one'); add(s.queue, 'ck-two');
  await s.queue.drain('laptop');
  assert.deepEqual(sent, ['/api/chats/ck-one/input']);
  assert.deepEqual(s.queue.list({ requestedBy: ui }).map(item => [item.status, item.lastError]), [['delivered', ''], ['failed', 'outcome unknown']]);
});

test('first-attempt ledger survives compaction after terminal queue rows are discarded', async t => {
  const s = setup(t);
  assert.equal(s.queue.firstAttempt('laptop', 'direct-success'), 1000);
  const queued = add(s.queue, 'ck-one', { idempotencyKey: 'completed' });
  await s.queue.drain('laptop');
  assert.equal(s.queue.list({ requestedBy: ui }).find(row => row.id === queued.queued).status, 'delivered');
  // Evict the older terminal item by count while still inside target retention.
  for (let i = 0; i < 200; i++) { add(s.queue, 'ck-one'); await s.queue.drain('laptop'); }
  s.clock(86400000);
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, ' '.repeat(1024 * 1024));
  const restored = createQueue(s.options); restored.start();
  assert.equal(restored.list({ requestedBy: ui }).length, 200);
  assert.equal(restored.firstAttempt('laptop', 'direct-success'), 1000);
  assert.equal(restored.firstAttempt('laptop', 'completed'), 1000);
  const restarted = createQueue(s.options); restarted.start();
  assert.equal(restarted.firstAttempt('laptop', 'completed'), 1000);
  add(restarted, 'ck-one', { idempotencyKey: 'completed', firstAttemptAt: 86400000 });
  await restarted.drain('laptop');
  assert.equal(s.sent.length, 201);
  assert.equal(restarted.list({ requestedBy: ui }).at(-1).lastError, 'outcome unknown');
});

test('unreadable first-attempt journal fails closed before a new mutation can begin', t => {
  const s = setup(t);
  s.queue.firstAttempt('laptop', 'durable');
  const originalRead = fs.readFileSync;
  const file = path.join(s.stateDir, 'queue.jsonl');
  const injection = t.mock.method(fs, 'readFileSync', function (name, ...args) {
    if (name === file) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    return originalRead.call(this, name, ...args);
  });
  const restarted = createQueue({ ...s.options, log: () => {} });
  restarted.start(); injection.mock.restore();
  assert.equal(restarted.lastError, 'queue unavailable');
  assert.throws(() => restarted.firstAttempt('laptop', 'durable'), { code: 'QUEUE_UNAVAILABLE' });
  assert.equal(add(restarted).status, 503);
});

test('changing a peer alias cannot create a new replay window for the same outbound key', async t => {
  const s = setup(t);
  assert.equal(s.queue.firstAttempt('old-alias', 'fixed-key'), 1000);
  s.clock(86401000);
  const restored = createQueue(s.options); restored.start();
  assert.equal(restored.firstAttempt('new-alias', 'fixed-key'), 1000);
  add(restored, 'ck-one', { alias: 'new-alias', idempotencyKey: 'fixed-key' });
  await restored.drain('new-alias');
  assert.equal(s.sent.length, 0);
  const item = restored.list({ requestedBy: ui })[0];
  assert.equal(item.status, 'failed'); assert.equal(item.lastError, 'outcome unknown');
});


test('first-attempt pruning retains refuse-tombstones and keeps active and recent keys', t => {
  const { TARGET_RETENTION } = require(fs.existsSync(path.join(__dirname, '../peer-replay.js')) ? '../peer-replay' : '../src/peer-replay');
  const s = setup(t);
  for (let i = 0; i < 600; i++) s.queue.firstAttempt('laptop', `old-${i}`);
  add(s.queue, 'ck-one', { idempotencyKey: 'active' });
  s.clock(TARGET_RETENTION + 1001);
  // Runtime maintenance compacts old timestamps without requiring a restart.
  for (let i = 0; i < 256; i++) s.queue.firstAttempt('laptop', `recent-${i}`);
  const rows = fs.readFileSync(path.join(s.stateDir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const tombstones = rows.filter(row => row.op === 'tombstone');
  assert.equal(tombstones.length, 600);
  assert.ok(tombstones.every(row => /^[a-f0-9]{32}$/.test(row.hash) && row.at === 1000 && !Object.hasOwn(row, 'key')));
  assert.equal(rows.filter(row => row.op === 'firstAttempt').length, 257);
  assert.equal(rows.some(row => row.key?.startsWith('old-')), false);
  assert.equal(s.queue.firstAttempt('laptop', 'old-0'), -Infinity);
  const restored = createQueue(s.options); restored.start();
  assert.equal(restored.firstAttempt('renamed', 'old-0'), -Infinity);
  assert.deepEqual(add(restored, 'ck-one', { idempotencyKey: 'old-0' }), { status: 409, body: { error: 'outcome unknown' } });
  assert.equal(s.queue.firstAttempt('laptop', 'active'), 1000);
  assert.equal(s.queue.firstAttempt('laptop', 'recent-0'), TARGET_RETENTION + 1001);
});

test('principal bindings survive compaction with writable-file and directory durability', t => {
  const s = setup(t);
  s.queue.firstAttempt('laptop', 'bound');
  assert.equal(s.queue.bindPrincipal('bound', 'peer:original'), true);
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, ' '.repeat(1024 * 1024));
  const opened = new Map(), synced = [], events = [];
  const open = fs.openSync, sync = fs.fsyncSync, rename = fs.renameSync;
  t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    const fd = open(name, flags, ...args); opened.set(fd, { name, flags }); return fd;
  });
  t.mock.method(fs, 'fsyncSync', fd => { synced.push(opened.get(fd)); events.push(opened.get(fd)?.name === s.stateDir ? 'directory' : 'file'); return sync(fd); });
  t.mock.method(fs, 'renameSync', (...args) => { events.push('rename'); return rename(...args); });
  const restored = createQueue(s.options); restored.start();
  assert.ok(synced.some(row => row?.name.endsWith('.tmp') && row.flags === 'r+'));
  assert.ok(events.indexOf('directory') > events.indexOf('rename'));
  assert.equal(restored.bindPrincipal('bound', 'peer:original'), true);
  assert.equal(restored.bindPrincipal('bound', 'peer:relabeled'), false);
});


test('construction performs no persistent I/O; bind-winner start reads the latest queue under lock', t => {
  const s = setup(t), file = path.join(s.stateDir, 'queue.jsonl');
  const read = fs.readFileSync, open = fs.openSync;
  const reads = [], opens = [];
  const readMock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file) { reads.push(name); assert.ok(fs.existsSync(file + '.lock')); }
    return read(name, ...args);
  });
  const openMock = t.mock.method(fs, 'openSync', (name, ...args) => { opens.push(name); return open(name, ...args); });
  const contender = createQueue(s.options);
  assert.deepEqual(reads, []); assert.deepEqual(opens, []);
  assert.throws(() => contender.firstAttempt('laptop', 'before-bind'), /not started/);
  assert.deepEqual(reads, []); assert.deepEqual(opens, []);
  const accepted = add(s.queue, 'ck-one', { idempotencyKey: 'winner-late' });
  assert.equal(accepted.status, 202);
  s.clock(2000);
  contender.start();
  assert.equal(reads.length, 1);
  readMock.mock.restore(); openMock.mock.restore();
  assert.equal(contender.firstAttempt('laptop', 'winner-late'), 1000);
  assert.equal(contender.list({ requestedBy: ui })[0].id, accepted.queued);
});

test('compaction during an in-flight drain preserves item identity, successors and durable outcomes', async t => {
  let resolve;
  const sent = [];
  const s = setup(t, { send: async (_, item) => {
    sent.push(item.id);
    if (sent.length === 1) return new Promise(r => { resolve = r; });
    return { status: 200, body: {} };
  } });
  const first = add(s.queue).queued, second = add(s.queue).queued;
  const draining = s.queue.drain('laptop');
  assert.deepEqual(sent, [first]);
  const file = path.join(s.stateDir, 'queue.jsonl');
  fs.appendFileSync(file, ' '.repeat(1024 * 1024) + '\n');
  // The 256th first-attempt write invokes runtime maintenance while send awaits.
  for (let i = 0; i < 256; i++) s.queue.firstAttempt('laptop', `during-drain-${i}`);
  assert.ok(fs.statSync(file).size < 1024 * 1024);
  assert.equal(s.queue.list({ requestedBy: ui })[0].status, 'delivering');
  resolve({ status: 200, body: {} }); await draining;
  assert.deepEqual(sent, [first, second]);
  assert.deepEqual(s.queue.list({ requestedBy: ui }).map(item => [item.status, item.attempts]), [['delivered', 1], ['delivered', 1]]);
  const restored = createQueue(s.options); restored.start(); await restored.drain('laptop');
  assert.deepEqual(sent, [first, second]);
  assert.deepEqual(restored.list({ requestedBy: ui }).map(item => [item.status, item.attempts]), [['delivered', 1], ['delivered', 1]]);
});


test('runtime maintenance lock failure refuses mutations as queue unavailable', t => {
  const s = setup(t);
  for (let i = 0; i < 255; i++) s.queue.firstAttempt('laptop', `before-lock-failure-${i}`);
  const file = path.join(s.stateDir, 'queue.jsonl');
  s.queue.bindPrincipal('before-lock-failure-0', 'peer:sender');
  const before = fs.readFileSync(file, 'utf8'), open = fs.openSync;
  const injection = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file + '.lock') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return open(name, ...args);
  });
  assert.throws(() => s.queue.firstAttempt('laptop', 'unaccepted'), { code: 'QUEUE_UNAVAILABLE' });
  injection.mock.restore();
  assert.equal(s.queue.lastError, 'queue unavailable');
  assert.throws(() => s.queue.firstAttempt('laptop', 'before-lock-failure-0'), { code: 'QUEUE_UNAVAILABLE', message: 'queue unavailable' });
  for (const principal of ['peer:sender', 'peer:other']) {
    assert.throws(() => s.queue.bindPrincipal('before-lock-failure-0', principal), { code: 'QUEUE_UNAVAILABLE', message: 'queue unavailable' });
  }
  assert.deepEqual(add(s.queue), { status: 503, body: { error: 'queue unavailable' } });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});


test('tombstones expire after 30 days and evict oldest entries above 50k', t => {
  const hash = key => require('crypto').createHash('sha256').update(key).digest('hex').slice(0, 32);
  const s = setup(t), day = 86400000;
  s.clock(30 * day + 1000);
  const rows = [
    { op: 'tombstone', hash: hash('expired'), at: 999 },
    ...Array.from({ length: 50001 }, (_, i) => ({ op: 'tombstone', hash: hash('key-' + i), at: 1000 + i })),
  ];
  fs.writeFileSync(path.join(s.stateDir, 'queue.jsonl'), rows.map(JSON.stringify).join('\n') + '\n');
  const restored = createQueue(s.options); restored.start();
  const retained = fs.readFileSync(path.join(s.stateDir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(retained.length, 50000);
  assert.equal(restored.firstAttempt('laptop', 'expired'), 30 * day + 1000);
  assert.equal(restored.firstAttempt('laptop', 'key-0'), 30 * day + 1000);
  assert.equal(restored.firstAttempt('laptop', 'key-1'), -Infinity);
  assert.equal(restored.firstAttempt('laptop', 'key-50000'), -Infinity);
});

test('legacy full-key tombstones migrate to hashes and retain their refusal across restart', t => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.stateDir, 'queue.jsonl'), JSON.stringify({ op: 'firstAttempt', alias: 'laptop', key: 'legacy-key', at: null }) + '\n');
  const restored = createQueue(s.options); restored.start();
  assert.equal(restored.firstAttempt('renamed', 'legacy-key'), -Infinity);
  const journal = fs.readFileSync(path.join(s.stateDir, 'queue.jsonl'), 'utf8');
  assert.equal(journal.includes('legacy-key'), false);
  assert.equal(JSON.parse(journal).op, 'tombstone');
  const again = createQueue(s.options); again.start();
  assert.equal(again.firstAttempt('laptop', 'legacy-key'), -Infinity);
  assert.equal(again.firstAttempt('laptop', 'legitimate-new-key'), 1000);
});


test('reloading a tombstoned terminal item does not repeatedly compact the journal', t => {
  const s = setup(t), day = 86400000;
  const id = add(s.queue, 'ck-one', { idempotencyKey: 'terminal-key' }).queued;
  s.queue.cancel(id, ui);
  s.clock(3 * day);
  const compacted = createQueue(s.options); compacted.start();
  const file = path.join(s.stateDir, 'queue.jsonl');
  const before = fs.readFileSync(file, 'utf8');
  assert.ok(before.includes('"op":"tombstone"'));
  assert.ok(before.includes('"op":"enqueue"'));
  const rename = t.mock.method(fs, 'renameSync');
  const restored = createQueue(s.options); restored.start();
  assert.equal(restored.firstAttempt('laptop', 'terminal-key'), -Infinity);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
