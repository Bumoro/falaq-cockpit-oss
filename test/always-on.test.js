const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { freePort, waitForServer } = require('./_server-helper.js');

const DIR = path.join(__dirname, '..');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function start(t, port, config = {}, extra = {}) {
  const state = extra.COCKPIT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ck-always-on-'));
  if (!extra.COCKPIT_DIR) fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ update: { check: false, auto: false }, ...config }));
  const proc = spawn(process.execPath, [path.join(DIR, extra.CK_LAUNCHD ? 'start.js' : 'server.js')], {
    env: { ...process.env, HOME: state, COCKPIT_DIR: state, AGENT_DASHBOARD_PORT: String(port), CK_CCUSAGE_CMD: '/usr/bin/false', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', data => { output += data; });
  proc.stderr.on('data', data => { output += data; });
  proc.done = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM');
      await proc.done;
    }
    if (!extra.COCKPIT_DIR) fs.rmSync(state, { recursive: true, force: true });
  });
  proc.output = () => output;
  proc.state = state;
  return proc;
}

async function exited(proc) {
  let timer;
  try {
    const result = await Promise.race([proc.done, new Promise(resolve => { timer = setTimeout(() => resolve(null), 10000); })]);
    assert.ok(result, `process should exit promptly: ${proc.output()}`);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

test('alwaysOn keeps the server alive beyond an idle timeout', async t => {
  const port = await freePort();
  const proc = start(t, port, { alwaysOn: true }, { CK_IDLE_TIMEOUT_MS: '2000', CK_IDLE_CHECK_MS: '50' });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  await wait(2300);
  assert.equal(proc.exitCode, null);
  assert.equal((await fetch(`http://127.0.0.1:${port}/live`)).status, 200);
});

test('without alwaysOn the idle server still exits successfully', async t => {
  const port = await freePort();
  const proc = start(t, port, {}, { CK_IDLE_TIMEOUT_MS: '2000', CK_IDLE_CHECK_MS: '50' });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  assert.deepEqual(await exited(proc), { code: 0, signal: null });
});

test('launchd supervises the HTTP process and a healthy bind loser exits 0 without deleting its PID', async t => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const winner = start(t, port, { alwaysOn: true }, { CK_LAUNCHD: '1' });
  await waitForServer(base, winner);
  const loser = start(t, port, { alwaysOn: true });
  assert.deepEqual(await exited(loser), { code: 0, signal: null });
  assert.equal((await fetch(`${base}/api/token`)).headers.get('x-cockpit-pid'), String(winner.pid));
  assert.equal(fs.readFileSync(path.join(DIR, `server-${port}.pid`), 'utf8'), String(winner.pid));
});

test('bind loss to an unrelated HTTP listener exits 1', async t => {
  const port = await freePort();
  const listener = http.createServer((req, res) => { res.writeHead(200); res.end('unrelated'); });
  await new Promise(resolve => listener.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const loser = start(t, port, { alwaysOn: true });
  assert.deepEqual(await exited(loser), { code: 1, signal: null });
  assert.deepEqual(fs.readdirSync(loser.state), ['config.json'], 'bind loser must not initialize token/device state or background caches');
});

test('a bind loser sharing COCKPIT_DIR leaves the winner pending prompt unchanged', async t => {
  const port = await freePort();
  const winner = start(t, port, { alwaysOn: true }, { CK_LAUNCHD: '1' });
  await waitForServer(`http://127.0.0.1:${port}`, winner);
  // Seed the in-flight record after startup, as if the winner had just accepted a chat.
  const file = path.join(winner.state, 'chats.json');
  const record = JSON.stringify([{ name: 'ck-pending', provider: 'claude', pendingPrompt: 'still settling', createdAt: Date.now() }]);
  fs.writeFileSync(file, record);
  const before = fs.statSync(file).mtimeMs;
  const loser = start(t, port, {}, { CK_LAUNCHD: '1', COCKPIT_DIR: winner.state });
  assert.deepEqual(await exited(loser), { code: 0, signal: null });
  assert.equal(fs.readFileSync(file, 'utf8'), record);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('an unhealthy Cockpit identity is not treated as a healthy bind winner', async t => {
  const port = await freePort();
  const listener = http.createServer((req, res) => {
    assert.equal(req.url, '/api/whoami');
    res.writeHead(500, { 'X-Cockpit-Pid': String(process.pid) });
    res.end('unhealthy');
  });
  await new Promise(resolve => listener.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const loser = start(t, port, { alwaysOn: true });
  assert.deepEqual(await exited(loser), { code: 1, signal: null });
});

test('bind-loss probe tolerates a healthy peer responding after the old 1.5s deadline', async t => {
  const port = await freePort();
  const listener = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(401, { 'X-Cockpit-Pid': String(process.pid) });
      res.end('pair this device');
    }, 1750);
  });
  await new Promise(resolve => listener.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const loser = start(t, port, { alwaysOn: true });
  assert.deepEqual(await exited(loser), { code: 0, signal: null });
});

test('overlapping bind loser cannot migrate a stale ledger over a live reservation', async t => {
  const { TokenStore } = require('../security');
  const { IdempotencyStore } = require('../peer-target');
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const winner = start(t, port, { alwaysOn: true, peerPolicy: { workspaces: { test: os.tmpdir() } } });
  await waitForServer(base, winner);
  const token = new TokenStore(winner.state).mint('peer', 'startup');
  const store = new IdempotencyStore(winner.state);
  const legacy = await store.begin(token.id, 'legacy-startup', 'POST', '/input', {});
  store.fail(legacy.id);
  const marker = path.join(winner.state, 'startup-paused'), release = path.join(winner.state, 'startup-release');
  const preload = path.join(winner.state, 'pause-startup.cjs');
  // Old code pauses after reading its stale constructor snapshot; fixed code
  // reaches listen without reading the ledger. Both pause before trying the bind.
  fs.writeFileSync(preload, `const fs = require('fs'), http = require('http');
    const read = fs.readFileSync, listen = http.Server.prototype.listen;
    let paused = false;
    function pause() { if (paused) return; paused = true; fs.writeFileSync(${JSON.stringify(marker)}, 'ready');
      const deadline = Date.now() + 10000;
      while (!fs.existsSync(${JSON.stringify(release)})) { if (Date.now() > deadline) throw Error('pause timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
    }
    fs.readFileSync = function(file, ...args) { const result = read.call(this, file, ...args); if (String(file) === ${JSON.stringify(store.file)}) pause(); return result; };
    http.Server.prototype.listen = function(...args) { pause(); return listen.apply(this, args); };
  `);
  const loser = start(t, port, {}, { COCKPIT_DIR: winner.state, NODE_OPTIONS: `--require=${preload}` });
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await wait(10);
  assert.ok(fs.existsSync(marker), loser.output());
  try {
    const response = await fetch(base + '/api/chats', { method: 'POST', headers: {
      Authorization: 'Bearer ' + token.token, 'Content-Type': 'application/json', 'Idempotency-Key': 'winner-during-startup',
    }, body: JSON.stringify({ cwd: 'test', profile: 'dev', prompt: 'once' }) });
    assert.equal(response.status, 202);
    const live = store.read().find(row => row.actorId === 'peer:startup');
    assert.ok(live?.response, 'winner reserved and completed while startup paused');
    fs.writeFileSync(release, 'continue');
    assert.deepEqual(await exited(loser), { code: 0, signal: null });
    assert.deepEqual(store.read().find(row => row.id === live.id), live, 'live reservation survives losing startup');
    assert.equal(store.read().find(row => row.id === legacy.id).actorId, token.id, 'bind loser never migrates');
  } finally { fs.writeFileSync(release, 'continue'); }
});

test('overlapping successor loads all peer stores after winning bind and preserves queued first attempt through compaction', async t => {
  const { TokenStore } = require('../security');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-handover-'));
  const port = await freePort(), targetPort = await freePort(), base = `http://127.0.0.1:${port}`;
  const config = { alwaysOn: true, remotePort: 0, hostId: 'mini', update: { check: false, auto: false },
    peerPolicy: { workspaces: { test: os.tmpdir() } },
    peers: [{ alias: 'laptop', url: `http://127.0.0.1:${targetPort}`, tokenFile: 'peer.token' }] };
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(state, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  const winner = start(t, port, {}, { COCKPIT_DIR: state });
  await waitForServer(base, winner);
  const ui = await (await fetch(base + '/api/token')).text();
  const marker = path.join(state, 'paused'), release = path.join(state, 'release'), preload = path.join(state, 'pause.cjs');
  const stores = ['config.json', 'queue.jsonl', 'approvals.json', 'tokens.json', 'idempotency.json', 'peer.token'];
  fs.writeFileSync(preload, `const fs = require('fs'), http = require('http');
    const read = fs.readFileSync, listen = http.Server.prototype.listen, reads = [];
    fs.readFileSync = function(file, ...args) { if (${JSON.stringify(stores.map(file => path.join(state, file)))}.includes(String(file))) reads.push(String(file)); return read.call(this, file, ...args); };
    let paused = false;
    http.Server.prototype.listen = function(...args) {
      if (!paused) { paused = true; fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(reads));
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(${JSON.stringify(release)})) { if (Date.now() > deadline) throw Error('pause timeout'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
      }
      return listen.apply(this, args);
    };
  `);
  const successor = start(t, port, {}, { COCKPIT_DIR: state, NODE_OPTIONS: `--require=${preload}` });
  t.after(async () => {
    fs.writeFileSync(release, 'continue');
    for (const proc of [successor, winner]) if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGTERM'); await proc.done; }
    fs.rmSync(state, { recursive: true, force: true });
  });
  for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await wait(10);
  assert.ok(fs.existsSync(marker), successor.output());
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)), [], 'no persistent peer store is read before the bind');
  const headers = { 'x-cockpit-token': ui, 'Content-Type': 'application/json', 'Idempotency-Key': 'handover-input' };
  const postInput = () => fetch(base + '/api/peers/laptop/chats/ck-handover/input', { method: 'POST', headers, body: JSON.stringify({ text: 'preserve me' }) });
  assert.equal((await postInput()).status, 202);
  const file = path.join(state, 'queue.jsonl');
  const original = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).find(row => row.op === 'enqueue').item;
  const token = new TokenStore(state).mint('peer', 'handover');
  const approvalResponse = await fetch(base + '/api/chats', { method: 'POST', headers: { Authorization: 'Bearer ' + token.token, 'Content-Type': 'application/json', 'Idempotency-Key': 'handover-approval' }, body: JSON.stringify({ cwd: 'test', profile: 'dev', prompt: 'review' }) });
  assert.equal(approvalResponse.status, 202);
  const approval = await approvalResponse.json();
  winner.kill('SIGTERM'); await winner.done;
  // Force startup maintenance to compact the incumbent's newly accepted records.
  fs.appendFileSync(file, ' '.repeat(1024 * 1024) + '\n');
  fs.writeFileSync(path.join(state, 'replacement.token'), 'b'.repeat(64), { mode: 0o600 });
  config.hostId = 'desktop'; config.peers[0].tokenFile = 'replacement.token';
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify(config));
  fs.unlinkSync(path.join(state, 'peer.token'));
  fs.writeFileSync(release, 'continue');
  await waitForServer(base, successor);
  const peersResponse = await (await fetch(base + '/api/peers', { headers })).json();
  assert.equal(peersResponse.hostId, 'desktop');
  assert.notEqual(peersResponse.peers[0].status, 'disabled', 'post-bind config and replacement credential loaded');
  const queued = await (await fetch(base + '/api/peers/queue', { headers })).json();
  assert.equal(queued.items.length, 1); assert.equal(queued.items[0].id, original.id);
  assert.equal((await postInput()).status, 202);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(fs.statSync(file).size < 1024 * 1024, 'startup compacted the journal');
  assert.equal(rows.find(row => row.op === 'enqueue').item.firstAttemptAt, original.firstAttemptAt);
  assert.ok(rows.filter(row => row.op === 'firstAttempt' && row.key === original.idempotencyKey).every(row => row.at === original.firstAttemptAt));
  const pending = await fetch(base + '/api/approvals/' + approval.pendingApproval, { headers: { Authorization: 'Bearer ' + token.token } });
  assert.equal(pending.status, 200, 'successor loads token and approval accepted while it was paused');
  assert.equal((await pending.json()).status, 'pending');
});
