const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createPeers } = require(process.env.CK_REPO_ROOT ? '../peers' : '../src/peers');
const { IdempotencyStore } = require(process.env.CK_REPO_ROOT ? '../peer-target' : '../src/peer-target');
const HOUR = 3600000;
const ui = { scope: 'ui' };

// Both HTTP endpoints are real servers; only clocks and mutation side effects are
// injected. A response is lost after the target ledger has recorded its result.
async function pair(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-replay-'));
  fs.mkdirSync(path.join(dir, 'target'));
  fs.writeFileSync(path.join(dir, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  let clock = 0, executions = 0, lose = false, peers;
  const attempts = [];
  const ledger = new IdempotencyStore(path.join(dir, 'target'), { now: () => clock });
  const target = http.createServer(async (req, res) => {
    res.setHeader('X-Cockpit-Peer-Api', '1');
    if (req.method === 'GET') {
      res.end(JSON.stringify(req.url === '/api/whoami' ? { scope: 'peer', id: 'credential', label: 'source' } : []));
      return;
    }
    let text = ''; for await (const chunk of req) text += chunk;
    attempts.push({ key: req.headers['idempotency-key'], firstAttemptAt: req.headers['x-cockpit-first-attempt-at'] });
    let response;
    try {
      const reserved = await ledger.begin('peer:source', req.headers['idempotency-key'], req.method, req.url, JSON.parse(text), { firstAttemptAt: req.headers['x-cockpit-first-attempt-at'] });
      if (reserved.replay) response = reserved.replay;
      else { executions++; response = { status: 200, body: { ok: true } }; ledger.finish(reserved.id, response); }
    } catch (error) { response = { status: error.statusCode || 500, body: { error: error.message } }; }
    if (lose) { lose = false; res.destroy(); return; }
    res.statusCode = response.status; res.end(JSON.stringify(response.body));
  });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:' + target.address().port, tokenFile: 'peer.token' }] };
  function build() { return createPeers({ stateDir: dir, config, now: () => clock }); }
  peers = build();
  const source = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const result = await peers.forward('laptop', { method: 'POST', route: '/api/chats/ck-a/input', body: JSON.parse(text), idempotencyKey: req.headers['idempotency-key'], requestedBy: ui });
    res.statusCode = result.status; res.end(JSON.stringify(result.body));
  });
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    peers.stop();
    source.closeAllConnections(); target.closeAllConnections();
    await Promise.all([new Promise(resolve => source.close(resolve)), new Promise(resolve => target.close(resolve))]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  peers.start(); peers.touch(); await peers.poll();
  return {
    dir, ledger, attempts,
    get peers() { return peers; }, get executions() { return executions; },
    clock(value) { clock = value; }, lose() { lose = true; },
    async restart() { peers.stop(); peers = build(); peers.start(); peers.touch(); await peers.poll(); },
    async send(key = 'stable') {
      const response = await fetch('http://127.0.0.1:' + source.address().port, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ text: 'once' }) });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('two servers: h22 lost replay cannot reset the h23 deadline, including sender restart', async t => {
  const s = await pair(t);
  assert.equal((await s.send()).status, 200);
  assert.equal(s.executions, 1);
  s.clock(22 * HOUR); await s.restart(); s.lose();
  const queued = await s.send();
  assert.equal(queued.status, 202);
  const journal = fs.readFileSync(path.join(s.dir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(journal.filter(row => row.op === 'firstAttempt').length, 1);
  const item = journal.find(row => row.op === 'enqueue').item;
  assert.equal(item.firstAttemptAt, 0);
  assert.equal(item.replayDeadline, 23 * HOUR);
  assert.deepEqual(s.attempts.map(row => row.firstAttemptAt), ['0', '0']);
  s.clock(25 * HOUR); await s.restart(); await s.peers.queue.drain('laptop');
  const row = s.peers.queue.list({ requestedBy: ui }).find(row => row.id === queued.body.queued);
  assert.equal(row.status, 'failed'); assert.equal(row.lastError, 'outcome unknown');
  assert.equal((await s.send()).status, 409);
  assert.equal(s.attempts.length, 2); assert.equal(s.executions, 1);
  assert.equal((await s.send('manual-new-key')).status, 200);
  assert.equal(s.executions, 2);
});

test('two servers: capacity 429 queues the same key until old retained records expire', async t => {
  const s = await pair(t);
  const records = Array.from({ length: 5000 }, (_, i) => ({ id: 'seed-' + i, actorId: 'peer:source', fingerprint: 'seed', createdAt: -47 * HOUR, response: { status: 200, body: {} } }));
  fs.writeFileSync(s.ledger.file, JSON.stringify(records));
  const queued = await s.send('capacity');
  assert.equal(queued.status, 202);
  assert.equal(queued.body.reason, 'peer request capacity full');
  assert.equal(s.ledger.read().length, 5000);
  assert.equal(s.executions, 0);
  s.clock(2 * HOUR); await s.peers.queue.drain('laptop');
  assert.equal(s.peers.queue.list({ requestedBy: ui })[0].status, 'delivered');
  assert.equal(s.attempts.length, 2);
  assert.equal(s.attempts[0].key, s.attempts[1].key);
  assert.deepEqual(s.attempts.map(row => row.firstAttemptAt), ['0', '0']);
  assert.equal(s.executions, 1);
});
