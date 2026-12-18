const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');

test('ledger operator endpoints require local UI token and clear only old completed rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-ledger-api-'));
  const port = await freePort(), remotePort = await freePort();
  const base = `http://127.0.0.1:${port}`, remote = `http://127.0.0.1:${remotePort}`;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, allowedHosts: ['ledger.test'] }));
  const tokens = new TokenStore(dir);
  const peer = tokens.mint('peer', 'operator'), hermes = tokens.mint('hermes', 'operator');
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort) }, stdio: 'ignore',
  });
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(base, proc);
  const ui = await (await fetch(base + '/api/token')).text();
  const now = Date.now(), old = now - 24 * 3600000;
  const rows = [
    { id: 'old', actorId: 'peer:operator', createdAt: old, response: { status: 200, body: '{}' } },
    { id: 'unknown', actorId: 'peer:operator', createdAt: old },
    { id: 'recent', actorId: 'peer:operator', createdAt: now, response: { status: 200, body: '{}' } },
    { id: 'other', actorId: 'peer:other', createdAt: old, response: { status: 200, body: '{}' } },
  ];
  fs.writeFileSync(path.join(dir, 'idempotency.json'), JSON.stringify(rows));
  async function call(origin, headers = {}, clear = false, body = { principal: 'peer:operator' }) {
    return fetch(origin + '/api/peers/ledger' + (clear ? '/clear-completed' : ''), {
      method: clear ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(origin === remote ? { Host: 'ledger.test' } : {}), ...headers },
      ...(clear ? { body: JSON.stringify(body) } : {}),
    });
  }
  for (const clear of [false, true]) {
    for (const token of ['', peer.token, hermes.token]) {
      const res = await call(base, token ? { Authorization: 'Bearer ' + token } : {}, clear);
      assert.ok([401, 403].includes(res.status));
    }
    assert.ok([401, 403].includes((await call(remote, { 'x-cockpit-token': ui }, clear)).status));
  }
  const headers = { 'x-cockpit-token': ui };
  const inspect = await call(base, headers);
  assert.equal(inspect.status, 200);
  const counts = await inspect.json();
  assert.equal(counts.total, 4); assert.equal(counts.completed, 3); assert.equal(counts.unknown, 1);
  assert.equal((await call(base, headers, true, {})).status, 400);
  const cleared = await call(base, headers, true);
  assert.equal(cleared.status, 200); assert.deepEqual(await cleared.json(), { removed: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'idempotency.json'))).map(row => row.id), ['unknown', 'recent', 'other']);
});
