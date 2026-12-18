// Fix-up 5: exercise the real federation client, durable queue, target ledger and CLI.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { TokenStore } = require('../security');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-rotation-')));
const source = path.join(__dirname, '..');
let mini, laptop, proxy, oldToken, newToken, otherToken, ownChat, pendingApproval, legacyToken;
let loseNextCreate = false, holdTraffic = false, lostResponse;
const creates = [];
function cli(command, label = 'mini') {
  return execFileSync(process.execPath, [path.join(process.env.CK_REPO_ROOT, 'scripts/ck-token.js'), command, '--scope', 'peer', '--label', label], {
    env: { ...process.env, COCKPIT_DIR: laptop.dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
async function start(hostId, extra = {}, seed = () => {}) {
  const dir = path.join(root, hostId); fs.mkdirSync(dir, { recursive: true });
  for (const sub of ['sessions', 'workspace']) fs.mkdirSync(path.join(dir, sub));
  const port = await freePort(), remotePort = await freePort();
  fs.copyFileSync(path.join(source, 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId, allowedHosts: ['rotation.test.ts.net'], notify: { enabled: false }, peerPolicy: { workspaces: { cockpit: path.join(dir, 'workspace') } }, ...extra }));
  fs.writeFileSync(path.join(dir, 'live'), '');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/tmux.log'\nif [ "$1" = list-sessions ]; then cat '${dir}/live'; fi\nif [ "$1" = capture-pane ]; then printf '──────\\n❯ \\n──────\\n? for shortcuts\\n'; fi\nexit 0\n`, { mode: 0o755 });
  seed(dir);
  const proc = spawn(process.execPath, [path.join(source, 'server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_REMOTE_PORT: String(remotePort), AGENT_DASHBOARD_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'] });
  const instance = { dir, proc, base: `http://127.0.0.1:${port}`, remote: `http://127.0.0.1:${remotePort}`, errors: '' };
  proc.stderr.on('data', d => instance.errors += d);
  await waitForServer(instance.base, proc);
  instance.ui = await (await fetch(instance.base + '/api/token')).text();
  return instance;
}
async function call(instance, route, { method = 'GET', body, token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request((token ? instance.remote : instance.base) + route, { method, headers: {
      'Content-Type': 'application/json', ...(token ? { Host: 'rotation.test.ts.net', Authorization: 'Bearer ' + token } : { 'x-cockpit-token': instance.ui }), ...headers,
    } }, response => {
      let text = ''; response.setEncoding('utf8'); response.on('data', chunk => text += chunk);
      response.on('end', () => { let body; try { body = JSON.parse(text); } catch (_) { body = text; } resolve({ status: response.statusCode, body }); });
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function until(fn, message) {
  for (let i = 0; i < 180; i++) { if (await fn()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.fail(message);
}
function credential(token) { fs.writeFileSync(path.join(mini.dir, 'peers/laptop.token'), token, { mode: 0o600 }); }
function launches() { return fs.readFileSync(path.join(laptop.dir, 'tmux.log'), 'utf8').split('\n').filter(line => line.startsWith('new-session')).length; }
const forward = '/api/peers/laptop';
before(async () => {
  laptop = await start('laptop', {}, dir => {
    const tokens = new TokenStore(dir, { now: () => 1000 });
    const revoked = tokens.mint('peer', 'legacy-host'), rotated = tokens.mint('peer', 'legacy-host');
    tokens.revoke(revoked.id);
    legacyToken = tokens.rotate('peer', 'legacy-host', () => {}).token;
    const hash = values => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
    const digest = value => crypto.createHash('sha256').update(value).digest('hex');
    const forwardedKey = key => `ui:${digest('')}:${digest(key)}`;
    fs.writeFileSync(path.join(dir, 'idempotency.json'), JSON.stringify([revoked, rotated].map((token, i) => ({
      id: hash([token.id, forwardedKey('legacy-' + i)]), actorId: token.id, createdAt: 1000,
      fingerprint: hash(['POST', '/api/chats', { cwd: 'cockpit', profile: 'nondev' }]),
    }))));
  }); oldToken = cli('mint'); otherToken = cli('mint', 'other-host');
  proxy = http.createServer((req, res) => {
    if (holdTraffic) { req.resume(); res.destroy(); return; }
    const drop = loseNextCreate && req.method === 'POST' && req.url === '/api/chats';
    if (drop) { loseNextCreate = false; holdTraffic = true; }
    if (req.method === 'POST' && req.url === '/api/chats') creates.push(req.headers['idempotency-key']);
    const upstream = http.request(laptop.base + req.url, { method: req.method, headers: { ...req.headers, host: new URL(laptop.base).host } }, response => {
      if (drop) {
        let text = ''; response.setEncoding('utf8'); response.on('data', chunk => text += chunk);
        response.on('end', () => { lostResponse = { status: response.statusCode, body: JSON.parse(text) }; res.destroy(); });
      } else { res.writeHead(response.statusCode, response.headers); response.pipe(res); }
    });
    upstream.on('error', () => res.destroy()); req.pipe(upstream);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const dir = path.join(root, 'mini'); fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'peers/laptop.token'), oldToken, { mode: 0o600 });
  mini = await start('mini', { peers: [{ alias: 'laptop', url: `http://127.0.0.1:${proxy.address().port}`, tokenFile: 'peers/laptop.token' }] });
  await until(async () => (await call(mini, '/api/peers')).body.peers[0].status === 'online', 'mini authenticates');
  const created = await call(mini, forward + '/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'dev', title: 'Owned before rotation', model: 'sonnet' } });
  assert.equal(created.status, 202);
  const approved = await call(laptop, '/api/approvals/' + created.body.pendingApproval + '/approve', { method: 'POST' });
  assert.equal(approved.status, 200); ownChat = approved.body.chatName; assert.match(ownChat, /^ck-h-/);
  const pending = await call(mini, forward + '/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'dev', title: 'Pending before rotation' } });
  assert.equal(pending.status, 202); pendingApproval = pending.body.pendingApproval;
});
after(async () => {
  await stopServer(mini?.proc); await stopServer(laptop?.proc);
  if (proxy) { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); }
  fs.rmSync(root, { recursive: true, force: true });
});
test('startup migrates revoked and rotated legacy reservations before new credentials retry through both servers', async () => {
  const before = launches(); credential(legacyToken);
  try {
    for (const key of ['legacy-0', 'legacy-1']) {
      const response = await call(mini, forward + '/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'nondev' }, headers: { 'Idempotency-Key': key } });
      assert.equal(response.status, 409);
      assert.equal(response.body.error, 'request outcome unknown; inspect the chat before retrying');
    }
    assert.equal(launches(), before);
    const rows = JSON.parse(fs.readFileSync(path.join(laptop.dir, 'idempotency.json'), 'utf8'));
    assert.equal(rows.filter(row => row.actorId === 'peer:legacy-host' && row.legacyId).length, 2);
  } finally { credential(oldToken); }
});
test('lost create response queues its key and same-label rotation replays once through the real ledger', async () => {
  const before = launches(); loseNextCreate = true;
  const queued = await call(mini, forward + '/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'nondev', title: 'Uncertain create', model: 'sonnet' }, headers: { 'Idempotency-Key': 'rotation-uncertain-create' } });
  assert.equal(queued.status, 202); assert.ok(queued.body.queued);
  assert.equal(lostResponse.status, 201); assert.equal(launches(), before + 1);
  newToken = cli('rotate'); assert.match(newToken, /^[a-f0-9]{64}$/); assert.notEqual(newToken, oldToken);
  credential(newToken); holdTraffic = false;
  let delivered;
  await until(async () => {
    delivered = (await call(mini, '/api/peers/queue')).body.items.find(row => row.id === queued.body.queued);
    return delivered?.status === 'delivered';
  }, 'queue drain replays after rotation');
  assert.equal(launches(), before + 1, 'target did not execute the uncertain create twice');
  assert.equal(creates.at(-1), creates.at(-2), 'queue preserves the forwarded key');
  const rows = JSON.parse(fs.readFileSync(path.join(laptop.dir, 'idempotency.json'), 'utf8'));
  const matching = rows.filter(row => row.response && JSON.parse(row.response.body).name === lostResponse.body.name);
  assert.equal(matching.length, 1); assert.equal(matching[0].actorId, 'peer:mini');
  assert.deepEqual(delivered.result, lostResponse, 'drain returns the exact original target response');
  const fleet = (await call(mini, '/api/fleet')).body;
  assert.equal(fleet.hosts.find(host => host.alias === 'laptop').selfId, 'peer:mini');
  assert.equal(fleet.chats.find(chat => chat.host === 'laptop' && chat.name === ownChat).createdBy.principal, 'peer:mini');
});
test('same-label rotated peer retains approval visibility and chat wrap, resume and kill ownership', async () => {
  assert.equal((await call(mini, forward + '/approvals/' + pendingApproval)).body.status, 'pending');
  const beforeCancel = launches();
  const deniedCancel = await call(laptop, '/api/approvals/' + pendingApproval, { method: 'DELETE', token: otherToken });
  assert.equal(deniedCancel.status, 404);
  const cancelled = await call(mini, forward + '/approvals/' + pendingApproval, { method: 'DELETE' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body)); assert.equal(cancelled.body.status, 'cancelled');
  assert.equal(launches(), beforeCancel, 'cancelling approval never launches a chat');
  fs.writeFileSync(path.join(laptop.dir, 'live'), ownChat + '\n');
  // The owned chat has completed a prompt and is idle before automation wraps it.
  // Rotation preserves ownership; it does not bypass the input readiness guards.
  fs.writeFileSync(path.join(laptop.dir, 'sessions', 'owned.json'), JSON.stringify({
    sessionId: 'owned', chatName: ownChat, provider: 'claude', state: 'idle',
    lastActivityAt: Date.now(), lastPrompt: 'Completed work before rotation',
  }));
  await new Promise(resolve => setTimeout(resolve, 1100)); // Expire the real liveness snapshot.
  const wrapped = await call(mini, forward + '/chats/' + ownChat + '/wrap', { method: 'POST' });
  assert.equal(wrapped.status, 200, JSON.stringify(wrapped.body));
  // Model a naturally exited Claude pane with a saved conversation, without replacing ownership.
  fs.writeFileSync(path.join(laptop.dir, 'live'), '');
  const transcript = path.join(laptop.dir, '12345678-1234-4234-8234-123456789abc.jsonl'); fs.writeFileSync(transcript, '{}\n');
  const file = path.join(laptop.dir, 'chats.json'), chats = JSON.parse(fs.readFileSync(file, 'utf8'));
  chats.find(row => row.name === ownChat).transcriptPath = transcript; fs.writeFileSync(file, JSON.stringify(chats));
  const resumed = await call(mini, forward + '/chats/' + ownChat + '/resume', { method: 'POST' });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const killed = await call(mini, forward + '/chats/' + ownChat, { method: 'DELETE' });
  assert.equal(killed.status, 200, JSON.stringify(killed.body));
});
test('a different-label peer cannot manage the original peer chat or read its approval', async () => {
  credential(otherToken);
  for (const [method, suffix] of [['POST', '/wrap'], ['POST', '/resume'], ['DELETE', '']]) {
    const result = await call(mini, forward + '/chats/' + ownChat + suffix, { method });
    assert.equal(result.status, 403, suffix); assert.equal(result.body.error, 'peer may only manage its own chats');
  }
  assert.equal((await call(mini, forward + '/approvals/' + pendingApproval)).status, 404);
  assert.equal((await call(mini, forward + '/approvals/' + pendingApproval, { method: 'DELETE' })).status, 404);
  credential(newToken);
});
test('CLI rotation revokes every old same-label token and revoked bearers get remote 401', async () => {
  assert.equal((await call(laptop, '/api/whoami', { token: oldToken })).status, 401);
  assert.equal((await call(laptop, '/api/whoami', { token: newToken })).status, 200);
  assert.equal((await call(laptop, '/api/whoami', { token: otherToken })).status, 200);
  const extra = cli('mint'), latest = cli('rotate');
  for (const token of [oldToken, newToken, extra]) assert.equal((await call(laptop, '/api/whoami', { token })).status, 401);
  assert.equal((await call(laptop, '/api/whoami', { token: latest })).status, 200);
  assert.equal(new TokenStore(laptop.dir).list().filter(row => row.scope === 'peer' && row.label === 'mini' && !row.revokedAt).length, 1);
});
