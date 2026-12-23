// test/start-portcheck.test.js — start.js is the SessionStart-hook launcher. It must gate on the
// PORT (not the pid file): don't spawn a duplicate when a server already listens, and do spawn when
// the port is free — always exiting promptly (a hung hook would delay every new Claude session).
const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const { freePort, waitForServer } = require('./_server-helper.js');

const DIR = path.join(__dirname, '..');       // flat layout: server.js + start.js live at the root
const SERVER = path.join(DIR, 'server.js');
const START = path.join(DIR, 'start.js');
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-start-launchctl-'));
const absentJob = path.join(stubDir, 'launchctl');
fs.writeFileSync(absentJob, '#!/bin/sh\necho "Could not find service com.falaq.cockpit" >&2\nexit 113\n', { mode: 0o755 });
const detachedEnv = { ...process.env, CK_LAUNCHCTL: absentJob };
after(() => fs.rmSync(stubDir, { recursive: true, force: true }));

const wait = ms => new Promise(r => setTimeout(r, ms));

function listening(port) {
  return new Promise(resolve => {
    const s = net.createConnection({ port, host: '127.0.0.1' });
    let done = false;
    const fin = v => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(v); };
    s.on('connect', () => fin(true));
    s.on('error', () => fin(false));
    s.setTimeout(500, () => fin(false));
  });
}
async function waitListen(port, tries = 60) {
  for (let i = 0; i < tries; i++) { if (await listening(port)) return true; await wait(50); }
  return false;
}
function killPidFile(port) {
  try {
    const pid = parseInt(fs.readFileSync(path.join(DIR, `server-${port}.pid`), 'utf8').trim());
    if (pid) process.kill(pid, 'SIGTERM');
  } catch (_) {}
}

function tempMirror(serverSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-start-'));
  fs.copyFileSync(START, path.join(dir, 'start.js'));
  fs.writeFileSync(path.join(dir, 'server.js'), serverSource);
  return dir;
}

test('launchd starts the server without passing its role to session hooks', t => {
  const dir = tempMirror("console.log(process.env.CK_LAUNCHD || 'hook')");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.join(dir, 'start.js')], {
    env: { ...process.env, CK_LAUNCHD: '1' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'hook');
});

test('start.js does NOT spawn a duplicate when the port is already served', async () => {
  const PORT = String(await freePort());
  const seed = spawn('node', [SERVER], { env: { ...process.env, AGENT_DASHBOARD_PORT: PORT }, stdio: 'ignore' });
  try {
    await waitForServer(`http://127.0.0.1:${PORT}`, seed);
    const res = spawnSync('node', [START], { env: { ...process.env, AGENT_DASHBOARD_PORT: PORT }, timeout: 5000 });
    assert.equal(res.status, 0, 'start.js exits 0 when the port is held');
    assert.equal(res.signal, null, 'start.js returned on its own (not killed by the 5s watchdog) — never hangs');
    assert.ok(await listening(Number(PORT)), 'the original server is still the one serving the port');
  } finally {
    seed.kill();
    await wait(200);
  }
});

test('start.js spawns exactly one server when the port is free', async () => {
  const PORT = String(await freePort());
  assert.equal(await listening(Number(PORT)), false, 'port must be free before the test');
  const res = spawnSync('node', [START], { env: { ...detachedEnv, AGENT_DASHBOARD_PORT: PORT }, timeout: 5000 });
  try {
    assert.equal(res.status, 0, 'start.js exits 0 on a free port');
    assert.equal(res.signal, null, 'start.js returned before the 5s watchdog — never hangs');
    assert.ok(await waitListen(Number(PORT)), 'start.js should have launched a detached server that comes up');
  } finally {
    killPidFile(PORT);
    await wait(200);
  }
});

test('native Windows startup directs users to WSL before probing launchd', () => {
  const result = spawnSync(process.execPath, ['-e', `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.getuid = undefined;
    require(${JSON.stringify(START)});
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WSL 2/);
});

for (const absentGui of [false, true]) {
test(`start.js verifies a healthy detached server when ${absentGui ? 'the GUI domain is absent (launchctl 112)' : 'the job is absent'}`, async () => {
  const port = await freePort();
  const mirror = tempMirror(`const http = require('http');
const fs = require('fs');
const path = require('path');
const port = parseInt(process.env.AGENT_DASHBOARD_PORT, 10);
const server = http.createServer((req, res) => { res.writeHead(req.url === '/live' ? 200 : 404); res.end(); });
server.listen(port, '127.0.0.1', () => fs.writeFileSync(path.join(__dirname, 'server.pid'), String(process.pid)));
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
`);
  const start = path.join(mirror, 'start.js');
  const launchctl = path.join(mirror, 'launchctl');
  fs.writeFileSync(launchctl, '#!/bin/sh\necho "Could not find domain for user gui" >&2\nexit 112\n', { mode: 0o755 });
  const res = spawnSync(process.execPath, [start], { env: { ...detachedEnv,
    CK_LAUNCHCTL: absentGui ? launchctl : process.platform === 'linux' ? undefined : absentJob, AGENT_DASHBOARD_PORT: String(port) }, timeout: 5000 });
  try {
    assert.equal(res.status, 0, 'start.js exits 0 only after /live responds');
    assert.equal(await listening(port), true, 'detached fixture server should be listening');
  } finally {
    try { process.kill(parseInt(fs.readFileSync(path.join(mirror, 'server.pid'), 'utf8')), 'SIGTERM'); } catch (_) {}
    await wait(200);
    fs.rmSync(mirror, { recursive: true, force: true });
  }
});
}

test('start.js reports a require-time server crash and exits 1', async () => {
  const port = await freePort();
  const mirror = tempMirror("throw new Error('fixture require-time crash');\n");
  const res = spawnSync(process.execPath, [path.join(mirror, 'start.js')], {
    env: { ...detachedEnv, AGENT_DASHBOARD_PORT: String(port) },
    timeout: 5000,
  });
  try {
    assert.equal(res.status, 1, 'start.js must fail when the child never serves /live');
    assert.match(fs.readFileSync(path.join(mirror, 'error.log'), 'utf8'), /start server failed to serve \/live/);
  } finally {
    fs.rmSync(mirror, { recursive: true, force: true });
  }
});

for (const kickstartFails of [false, true]) {
  test(`start.js ${kickstartFails ? 'refuses detached fallback when loaded-job kickstart fails' : 'kickstarts a loaded idle job without spawning a hook server'}`, async () => {
    const port = await freePort();
    const mirror = tempMirror(`const fs = require('fs');
const path = require('path');
const server = require('http').createServer((req, res) => { res.writeHead(200); res.end(); });
server.listen(Number(process.env.AGENT_DASHBOARD_PORT), '127.0.0.1', () => {
  fs.writeFileSync(path.join(__dirname, 'server.pid'), String(process.pid));
  fs.writeFileSync(path.join(__dirname, 'launched-by'), process.env.CK_STUB_LAUNCH || 'hook');
});
`);
    const stub = path.join(mirror, 'launchctl');
    // Keep launchctl's control path tiny: cold-starting Node for each command can
    // exceed the real launcher's 2s command budget when the machine is overloaded.
    // The shell stub still starts a real HTTP child for the health verification.
    fs.writeFileSync(stub, `#!/bin/sh
printf '["%s","%s"]\\n' "$1" "$2" >> "$CK_STUB_CALLS"
if [ "$1" = print ]; then printf 'state = not running\\n'; exit 0; fi
if [ "${kickstartFails}" = true ]; then exit 1; fi
CK_STUB_LAUNCH=launchd "$CK_STUB_NODE" "$CK_STUB_SERVER" >/dev/null 2>&1 &
exit 0
`, { mode: 0o755 });
    try {
      const result = spawnSync(process.execPath, [path.join(mirror, 'start.js')], {
        env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_LAUNCHCTL: stub,
          CK_STUB_CALLS: path.join(mirror, 'launchctl.calls'), CK_STUB_NODE: process.execPath,
          CK_STUB_SERVER: path.join(mirror, 'server.js') }, timeout: 10000,
      });
      assert.equal(result.status, kickstartFails ? 1 : 0, String(result.stderr));
      const job = `gui/${process.getuid()}/com.falaq.cockpit`;
      const calls = fs.readFileSync(path.join(mirror, 'launchctl.calls'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(calls, [['print', job], ['kickstart', job]]);
      if (kickstartFails) {
        assert.equal(fs.existsSync(path.join(mirror, 'launched-by')), false);
        assert.match(fs.readFileSync(path.join(mirror, 'error.log'), 'utf8'), /kickstart failed; refusing detached server/);
      } else {
        assert.equal(fs.readFileSync(path.join(mirror, 'launched-by'), 'utf8'), 'launchd');
      }
    } finally {
      try { process.kill(Number(fs.readFileSync(path.join(mirror, 'server.pid'), 'utf8')), 'SIGTERM'); } catch (_) {}
      await wait(200);
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  });
}

for (const timedOut of [true, false]) {
  test(`start.js refuses detached launch when launchctl print ${timedOut ? 'times out after its 10s budget' : 'fails without definite job absence'}`, async () => {
    const port = await freePort();
    const mirror = tempMirror("require('fs').writeFileSync(require('path').join(__dirname, 'spawned'), 'yes');\n");
    const stub = path.join(mirror, 'launchctl');
    fs.writeFileSync(stub, timedOut ? '#!/bin/sh\nexec sleep 20\n' : '#!/bin/sh\necho "permission denied" >&2\nexit 1\n', { mode: 0o755 });
    try {
      const started = Date.now();
      const result = spawnSync(process.execPath, [path.join(mirror, 'start.js')], {
        env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_LAUNCHCTL: stub }, timeout: 15000,
      });
      assert.equal(result.status, 1, String(result.stderr));
      if (timedOut) assert.ok(Date.now() - started >= 10000, 'print receives the full 10s timeout');
      assert.equal(fs.existsSync(path.join(mirror, 'spawned')), false);
      assert.equal(await listening(port), false);
      assert.match(fs.readFileSync(path.join(mirror, 'error.log'), 'utf8'), timedOut
        ? /print timed out; assuming job present, refusing detached server/
        : /print failed; refusing detached server/);
    } finally {
      fs.rmSync(mirror, { recursive: true, force: true });
    }
  });
}
