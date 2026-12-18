const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { freePort, waitForServer } = require('./_server-helper');

test('remote Hosts require pairing for data/pages; local management and legacy token routes retain their guards', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pair-server-'));
  const port = await freePort();
  const remotePort = await freePort();
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, COCKPIT_DIR: stateDir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_ALLOWED_HOSTS: 'test.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => { if (proc.exitCode === null) { proc.kill(); await new Promise(resolve => proc.once('exit', resolve)); } fs.rmSync(stateDir, { recursive: true, force: true }); });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  function req(url, { host = 'test.ts.net', local = false, method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: local ? port : remotePort, path: url, method, headers: { Host: host, ...headers } }, response => {
        let data = ''; response.on('data', chunk => data += chunk); response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: data }));
      }); request.on('error', reject); request.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  }
  const local = { local: true, host: `localhost:${port}` };
  const tokenResponse = await req('/api/token', local);
  assert.equal(tokenResponse.status, 200);
  assert.equal(tokenResponse.headers['cache-control'], 'no-store');
  const auth = { 'x-cockpit-token': tokenResponse.body, 'content-type': 'application/json' };
  const paths = ['/api/token', '/api/sessions', '/api/events', '/api/duplicates', '/api/notify', '/api/usage', '/api/models', '/api/providers/ollama/models', '/api/watchers', '/api/workers', '/api/new-chat-defaults', '/', '/new', '/home', '/live', '/m', '/chat', '/classic', '/index.html'];
  for (const url of paths) { const response = await req(url); assert.equal(response.status, 401, url); assert.match(response.body, url.startsWith('/api/') ? /pair this device/ : /This device isn't paired/, url); }
  for (const host of ['127.0.0.1', 'localhost', '[::1]', `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    assert.equal((await req('/api/token', { host })).status, 403);
    assert.equal((await req('/live', { host })).status, 403);
    assert.equal((await req('/api/pair/start', { host, method: 'POST', headers: auth, body: {} })).status, 403);
    assert.equal((await req('/api/pair/devices', { host, headers: auth })).status, 403);
    assert.equal((await req('/api/token', { host, local: true })).status, 200);
    assert.equal((await req('/api/pair/start', { host, local: true, method: 'POST', headers: auth, body: {} })).status, 200);
    assert.equal((await req('/api/pair/devices', { host, local: true, headers: auth })).status, 200);
  }
  for (const url of ['/api/token', '/live', '/api/pair/start']) {
    const denied = await req(url, { local: true, method: url.endsWith('/start') ? 'POST' : 'GET', headers: auth, body: url.endsWith('/start') ? {} : undefined });
    assert.equal(denied.status, 403, url);
    assert.match(denied.headers['content-type'], /text\/plain/);
    assert.equal(denied.body, 'This port is local-only. Point tailscale serve at the remote listener (see docs/onboarding/PAIRING.md).');
    assert.equal(denied.headers['x-cockpit-pid'], undefined);
  }
  assert.equal(stderr.split('This port is local-only.').length - 1, 1, 'primary rejection warning is rate limited');
  assert.equal((await req('/help')).headers['x-cockpit-pid'], undefined);
  assert.equal((await req('/help')).status, 200);
  assert.equal((await req('/md.js')).status, 200);
  assert.equal((await req('/api/pair/start', { method: 'POST', headers: auth, body: {} })).status, 403);
  assert.equal((await req('/api/pair/start', { ...local, method: 'POST', body: {} })).status, 403);
  const start = await req('/api/pair/start', { ...local, method: 'POST', headers: auth, body: { label: 'Test phone' } });
  assert.equal(start.status, 200);
  const code = JSON.parse(start.body).code;
  assert.equal((await req(`/pair?code=${code}`)).status, 200);
  assert.equal((await req(`/pair?code=${code}`)).status, 200);
  // A real browser derives the form POST's Origin from the page's Referrer-Policy: no-referrer makes it "null"
  // and the Origin check then rejects every genuine pairing (shipped 2026-10-05, phone could not pair).
  assert.equal((await req(`/pair?code=${code}`)).headers['referrer-policy'], 'same-origin');
  const pairOptions = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', Origin: 'https://test.ts.net' }, body: 'code=' + code };
  for (const origin of ['https://evil.example', 'http://test.ts.net', 'null']) {
    assert.equal((await req('/pair', { ...pairOptions, headers: { ...pairOptions.headers, Origin: origin } })).status, 403);
  }
  const paired = await req('/pair', pairOptions);
  assert.equal(paired.status, 302);
  assert.equal(paired.headers.location, '/');
  assert.match(paired.headers['set-cookie'][0], /; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=31536000$/);
  const cookie = paired.headers['set-cookie'][0].split(';')[0];
  assert.equal((await req('/pair', pairOptions)).status, 403);
  for (const url of ['/api/token', '/api/sessions', '/api/events', '/', '/home', '/m']) assert.equal((await req(url, { headers: { cookie } })).status, 200, url);
  assert.equal((await req('/api/chats', { headers: { cookie } })).status, 403, 'pair cookie does not replace existing UI token');
  assert.equal((await req('/api/pair/devices', { headers: auth })).status, 403);
  assert.equal((await req('/api/chats', { headers: { ...auth, cookie } })).status, 200);
  assert.equal((await req('/api/chats', { headers: auth })).status, 401);
  const devices = JSON.parse((await req('/api/pair/devices', { ...local, headers: auth })).body);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].label, 'Test phone');
  assert.equal(devices[0].hash, undefined);
  const secondCode = JSON.parse((await req('/api/pair/start', { ...local, method: 'POST', headers: auth, body: { label: 'Other phone' } })).body).code;
  const secondPair = await req('/pair', { ...pairOptions, body: 'code=' + secondCode });
  const secondCookie = secondPair.headers['set-cookie'][0].split(';')[0];
  assert.equal((await req('/api/pair/revoke', { ...local, method: 'POST', headers: auth, body: { id: devices[0].id } })).status, 200);
  assert.equal((await req('/api/chats', { headers: { ...auth, cookie: secondCookie } })).status, 200);
  for (const url of ['/api/token', '/api/sessions', '/api/events', '/m']) assert.equal((await req(url, { headers: { cookie } })).status, 401, url);
  for (const cookieHeaders of [{}, { cookie }]) {
    assert.equal((await req('/api/chats', { headers: { ...auth, ...cookieHeaders } })).status, 401);
    assert.equal((await req('/api/dispatch', { headers: { ...auth, ...cookieHeaders } })).status, 401);
  }
  const script = path.join(process.env.CK_REPO_ROOT, 'scripts', 'ck-token.js');
  execFileSync(process.execPath, [script, 'rotate-ui'], { env: { ...process.env, COCKPIT_DIR: stateDir } });
  assert.equal((await req('/api/chats', { ...local, headers: auth })).status, 403);
  const newToken = (await req('/api/token', local)).body;
  assert.notEqual(newToken, tokenResponse.body);
  assert.equal(fs.statSync(path.join(stateDir, '.token')).mode & 0o777, 0o600);
  assert.equal((await req('/api/chats', { ...local, headers: { 'x-cockpit-token': newToken } })).status, 200);
  assert.equal((await req('/api/token/rotate', { ...local, method: 'POST', headers: { 'x-cockpit-token': newToken } })).status, 200);
  assert.equal((await req('/api/chats', { ...local, headers: { 'x-cockpit-token': newToken } })).status, 403);
  assert.equal(fs.statSync(path.join(stateDir, 'paired-devices.json')).mode & 0o777, 0o600);
});

test('remotePort:0 creates only the primary listener; occupied remote port leaves primary healthy', async t => {
  const net = require('net');
  for (const disabled of [true, false]) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-listeners-'));
    const port = await freePort(), remotePort = await freePort();
    fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ remotePort: disabled ? 0 : remotePort, update: { check: false, auto: false } }));
    const preload = path.join(stateDir, 'listen-probe.js');
    fs.writeFileSync(preload, "const net=require('net'); const original=net.Server.prototype.listen; net.Server.prototype.listen=function(...args){if(process.send)process.send({listen:args[0]});return original.apply(this,args);};");
    const blocker = disabled ? null : net.createServer();
    if (blocker) await new Promise(resolve => blocker.listen(remotePort, '127.0.0.1', resolve));
    const env = { ...process.env, COCKPIT_DIR: stateDir, AGENT_DASHBOARD_PORT: String(port), CK_CCUSAGE_CMD: '/usr/bin/false' };
    delete env.CK_REMOTE_PORT;
    const listens = []; let stderr = '';
    const proc = spawn(process.execPath, ['--require', preload, path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    proc.on('message', event => listens.push(event.listen));
    proc.stderr.on('data', chunk => { stderr += chunk; });
    try {
      await waitForServer(`http://127.0.0.1:${port}`, proc);
      if (disabled) assert.deepEqual(listens, [port]);
      else {
        const deadline = Date.now() + 5000;
        while (!stderr.includes('REMOTE LISTENER FAILED') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        assert.match(stderr, /REMOTE LISTENER FAILED.*EADDRINUSE/);
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/token`)).status, 200);
        assert.equal(proc.exitCode, null);
      }
    } finally {
      if (proc.exitCode === null) { proc.kill(); await new Promise(resolve => proc.once('exit', resolve)); }
      if (blocker) await new Promise(resolve => blocker.close(resolve));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});
