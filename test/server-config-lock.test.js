'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

// A second process holds the config lock across a slow read-merge-write while the three settings
// routes write. Without the shared lock the slow writer would drop the routes' fields (or vice versa).
test('config.json route writers and another locked writer never lose a field', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-config-lock-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ alwaysOn: true, clientMap: { keep: 1 }, notify: { enabled: false } }));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_TMUX_BIN: '/usr/bin/false', CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: 'ignore' });
  t.after(async () => { await stopServer(server); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(base, server);
  const headers = { 'x-cockpit-token': await (await fetch(base + '/api/token')).text(), 'Content-Type': 'application/json' };

  const writer = spawn(process.execPath, ['-e', `
    const fs = require('fs'), { withStoreLock } = require(${JSON.stringify(path.join(__dirname, '..', 'security.js'))});
    const file = ${JSON.stringify(file)};
    for (let i = 1; i <= 15; i++) withStoreLock(file, () => {
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      config.external = i;
      fs.writeFileSync(file + '.tmp', JSON.stringify(config)); fs.renameSync(file + '.tmp', file);
    });
  `], { stdio: 'inherit' });
  const writerDone = new Promise(resolve => writer.once('exit', resolve));
  const posts = [];
  for (let i = 0; i < 5; i++) {
    posts.push(fetch(base + '/api/update/config', { method: 'POST', headers, body: JSON.stringify({ auto: false, check: true }) }));
    posts.push(fetch(base + '/api/autowrap', { method: 'POST', headers, body: JSON.stringify({ enabled: true, thresholdPct: 0.7 }) }));
    posts.push(fetch(base + '/api/dispatch', { method: 'POST', headers, body: JSON.stringify({ enabled: false, concurrency: 2 }) }));
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  for (const response of await Promise.all(posts)) assert.equal(response.status, 200);
  assert.equal(await writerDone, 0);
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(config.update, { auto: false, check: true });
  assert.deepEqual(config.autoWrap, { enabled: true, thresholdPct: 0.7 });
  assert.equal(config.dispatch.concurrency, 2);
  assert.equal(config.external, 15);
  assert.deepEqual(config.clientMap, { keep: 1 });
  assert.ok(!fs.existsSync(file + '.lock'));
});

test('a config.json that exists but does not parse is never overwritten by a settings route', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-config-bad-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_TMUX_BIN: '/usr/bin/false', CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: 'ignore' });
  t.after(async () => { await stopServer(server); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(base, server);
  const headers = { 'x-cockpit-token': await (await fetch(base + '/api/token')).text(), 'Content-Type': 'application/json' };
  fs.writeFileSync(path.join(dir, 'config.json'), '{ broken');
  for (const route of ['/api/update/config', '/api/autowrap', '/api/dispatch']) {
    assert.equal((await fetch(base + route, { method: 'POST', headers, body: JSON.stringify({ enabled: true, auto: true }) })).status, 200);
    assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), '{ broken', route);
  }
});
