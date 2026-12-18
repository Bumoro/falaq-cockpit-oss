const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync, spawn } = require('child_process');

const { freePort } = require('./_server-helper');
const { Updater } = require('../updater');

const REAL_REPO = process.env.CK_REPO_ROOT;
assert.ok(REAL_REPO, 'run-tests.sh must export CK_REPO_ROOT');
const DEPLOY = path.join(REAL_REPO, 'deploy.sh');

const roots = [];
const ports = [];
// Exercise the shipped manifest itself: a fixture-only dependency can mask broken deploys.
const whitelist = fs.readFileSync(path.join(REAL_REPO, 'files.whitelist'), 'utf8').trim().split(/\s+/);

test('deploy fixture whitelist covers every runtime file and config template', () => {
  for (const file of ['install-hooks.js', 'hooks.template.json', 'session-completions.js', 'peer-target.js', 'approvals.js', 'client.js', 'bin/ck', 'notify.js', 'providers/ollama-chat.js', 'providers/ollama.js', 'providers/antigravity.js', 'providers/session.js', 'dispatch.js', 'dispatch/eligibility.js', 'dispatch/completion.js', 'dispatch/trigger.js', 'dispatch-profile.json.template', 'live.html', 'mobile.html', 'home.html', 'help.html', 'index.html', 'dashboard-state.js', 'purpose.js', 'duplicates.js', 'updater.js', 'md.js', 'chat-list.js', 'chat-files.js', 'files-view.js', 'files-view.css', 'config.json.template']) {
    assert.ok(whitelist.includes(file), `${file} missing from deploy fixture whitelist`);
    assert.match(fs.readFileSync(path.join(REAL_REPO, 'files.whitelist'), 'utf8'), new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  }
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function listenerPids(port) {
  const res = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  if (res.status !== 0 && !res.stdout.trim()) return [];
  return res.stdout.trim().split(/\s+/).filter(Boolean);
}

async function waitListen(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    if (listenerPids(port).length > 0) return true;
    await wait(50);
  }
  return false;
}

function requestStatus(port, pathname) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1000 }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => {
      req.destroy();
      resolve(0);
    });
  });
}

function killPort(port) {
  for (const pid of listenerPids(port)) {
    try { process.kill(Number(pid), 'SIGTERM'); } catch (_) {}
  }
}

after(async () => {
  for (const port of ports) killPort(port);
  await wait(200);
  for (const root of roots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeFile(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
}

function serverSource() {
  return `#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = parseInt(process.env.AGENT_DASHBOARD_PORT || '3847', 10);
const DIR = __dirname;
const PID_FILE = path.join(DIR, process.env.AGENT_DASHBOARD_PORT ? 'server-' + PORT + '.pid' : 'server.pid');
const server = http.createServer((req, res) => {
  if (req.url === '/live') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('live');
    return;
  }
  if (req.url === '/api/chats/x/transcript') {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('auth');
    return;
  }
  res.writeHead(404);
  res.end('missing');
});
function cleanup() { try { fs.unlinkSync(PID_FILE); } catch (_) {} }
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });
server.on('error', () => { if (!server.listening) process.exit(1); });
server.listen(PORT, '127.0.0.1', () => fs.writeFileSync(PID_FILE, String(process.pid)));
`;
}

function startSource() {
  return `#!/usr/bin/env node
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const PORT = parseInt(process.env.AGENT_DASHBOARD_PORT || '3847', 10);
const DIR = __dirname;
function launch() {
  spawn('node', [path.join(DIR, 'server.js')], { detached: true, stdio: 'ignore', cwd: DIR, env: process.env }).unref();
  process.exit(0);
}
const sock = net.createConnection({ port: PORT, host: '127.0.0.1' });
let settled = false;
function decide(up) {
  if (settled) return;
  settled = true;
  try { sock.destroy(); } catch (_) {}
  if (up) process.exit(0);
  launch();
}
sock.on('connect', () => decide(true));
sock.on('error', () => decide(false));
sock.setTimeout(500, () => decide(false));
`;
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-deploy-'));
  roots.push(root);
  const repo = path.join(root, 'repo');
  const mirror = path.join(root, 'mirror');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(mirror, { recursive: true });

  writeFile(path.join(repo, 'run-tests.sh'), '#!/bin/bash\nexit 0\n', 0o755);
  writeFile(path.join(repo, 'files.whitelist'), whitelist.join('\n') + '\n');
  writeFile(path.join(repo, 'src/server.js'), serverSource(), 0o755);
  writeFile(path.join(repo, 'src/start.js'), startSource(), 0o755);
  writeFile(path.join(repo, 'src/config.json'), '{"source":true}\n');
  for (const file of whitelist) {
    if (file === 'server.js' || file === 'start.js') continue;
    writeFile(path.join(repo, file === 'bin/ck' ? '' : 'src', file), `NEW ${file}\n`);
  }

  for (const file of ['install-hooks.js', 'hooks.template.json', 'package.json']) {
    fs.copyFileSync(path.join(REAL_REPO, 'src', file), path.join(repo, 'src', file));
  }

  for (const file of whitelist) {
    writeFile(path.join(mirror, file), `OLD ${file}\n`);
  }
  // Node validates package scope even for the pre-deploy fixture server.
  fs.copyFileSync(path.join(REAL_REPO, 'src/package.json'), path.join(mirror, 'package.json'));
  writeFile(path.join(mirror, 'config.json'), '{"CUSTOM_MARKER":true}\n');
  writeFile(path.join(mirror, 'sessions/x.json'), 'STATE session\n');
  writeFile(path.join(mirror, 'watchers/salla.json'), 'STATE watcher\n');
  writeFile(path.join(mirror, '.token'), 'STATE token\n');

  return { root, repo, mirror };
}

function runDeploy(fixture, port, args = [], extraEnv = {}) {
  return spawnSync('bash', [DEPLOY, ...args], {
    env: {
      ...process.env,
      HOME: path.join(fixture.root, 'home'),
      CK_REPO: fixture.repo,
      CK_MIRROR_DIR: fixture.mirror,
      CK_SETTINGS_FILE: '',
      AGENT_DASHBOARD_PORT: String(port),
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
}

function launchctlStub(fixture, mode = 'success') {
  const stub = path.join(fixture.root, 'launchctl');
  writeFile(stub, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const pidFile = path.join(__dirname, 'job.pid');
fs.appendFileSync(path.join(__dirname, 'launchctl.calls'), JSON.stringify(args) + '\\n');
if (args[0] === 'print') {
  if (fs.existsSync(pidFile)) console.log('pid = ' + fs.readFileSync(pidFile, 'utf8'));
  process.exit(0);
}
if (${JSON.stringify(mode)} === 'fail-kickstart') process.exit(119);
const child = require('child_process').spawn(process.execPath, [path.join(process.env.CK_MIRROR_DIR, 'server.js')], {
  detached: true, stdio: 'ignore', env: process.env
});
fs.writeFileSync(pidFile, ${JSON.stringify(mode)} === 'wrong-pid' ? '99999999' : String(child.pid));
child.unref();
`, 0o755);
  return stub;
}

async function seedListener(fixture, port) {
  writeFile(path.join(fixture.mirror, 'server.js'), serverSource());
  const old = spawn(process.execPath, [path.join(fixture.mirror, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port) }, detached: true, stdio: 'ignore',
  });
  old.unref();
  assert.ok(await waitListen(port), 'pre-deploy fixture server should listen');
  return old;
}

test('deploy.sh performs a full whitelist sync, preserves state, restarts, and verifies pid ownership', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);

  const res = runDeploy(fixture, port, [], {
    CK_SETTINGS_FILE: path.join(fixture.root, 'home/.claude/settings.json'),
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);

  for (const file of whitelist) {
    const content = fs.readFileSync(path.join(fixture.mirror, file), 'utf8');
    if (file === 'server.js') assert.match(content, /server\.listen/);
    else if (file === 'start.js') assert.match(content, /net\.createConnection/);
    else if (['install-hooks.js', 'hooks.template.json', 'package.json'].includes(file)) assert.equal(content, fs.readFileSync(path.join(REAL_REPO, 'src', file), 'utf8'));
    else assert.equal(content, `NEW ${file}\n`);
  }
  const settings = JSON.parse(fs.readFileSync(path.join(fixture.root, 'home/.claude/settings.json'), 'utf8'));
  assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.includes('session-hook.js'));
  assert.match(fs.readFileSync(path.join(fixture.mirror, 'config.json'), 'utf8'), /CUSTOM_MARKER/);
  assert.equal(fs.readFileSync(path.join(fixture.mirror, 'sessions/x.json'), 'utf8'), 'STATE session\n');
  assert.equal(fs.readFileSync(path.join(fixture.mirror, 'watchers/salla.json'), 'utf8'), 'STATE watcher\n');
  assert.equal(fs.readFileSync(path.join(fixture.mirror, '.token'), 'utf8'), 'STATE token\n');
  assert.ok(fs.readdirSync(fixture.mirror).some(name => name.startsWith('.deploy-backup-')));

  assert.ok(await waitListen(port), 'server should listen after deploy');
  const pids = listenerPids(port);
  assert.equal(pids.length, 1, 'exactly one listener should remain');
  assert.equal(fs.readFileSync(path.join(fixture.mirror, `server-${port}.pid`), 'utf8'), pids[0]);
  assert.equal(await requestStatus(port, '/live'), 200);
});

test('deploy.sh restarts a loaded launchd job with kickstart -k and verifies it', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  // Any detached start would make the deployment fail its health check.
  writeFile(path.join(fixture.repo, 'src/start.js'), "throw new Error('must use launchd');\n");
  const stub = launchctlStub(fixture);
  const result = runDeploy(fixture, port, [], { CK_LAUNCHCTL: stub });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const job = `gui/${process.getuid()}/com.falaq.cockpit`;
  const calls = fs.readFileSync(path.join(fixture.root, 'launchctl.calls'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls, [['print', job], ['kickstart', '-k', job], ['print', job]]);
  assert.equal(await requestStatus(port, '/live'), 200);
});

test('deploy.sh reports failed kickstart with restore guidance even when the old job is healthy', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  const old = await seedListener(fixture, port);
  writeFile(path.join(fixture.root, 'job.pid'), String(old.pid));
  const result = runDeploy(fixture, port, [], { CK_LAUNCHCTL: launchctlStub(fixture, 'fail-kickstart') });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /❌ launchctl kickstart failed/);
  assert.match(result.stderr, /❌ Deploy verify failed/);
  assert.match(result.stderr, /Restore then restart manually/);
  assert.doesNotMatch(result.stdout, /✅ Deploy complete|SIGTERM listener/);
  assert.equal(listenerPids(port)[0], String(old.pid), 'a known launchd-owned listener is not signaled directly');
});

test('deploy.sh replaces a foreign detached listener before kickstarting the loaded job', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  const old = await seedListener(fixture, port);
  const result = runDeploy(fixture, port, [], { CK_LAUNCHCTL: launchctlStub(fixture) });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`SIGTERM listener pid ${old.pid} \\(not launchd job pid none\\)`));
  const [newPid] = listenerPids(port);
  assert.notEqual(newPid, String(old.pid));
  assert.equal(newPid, fs.readFileSync(path.join(fixture.root, 'job.pid'), 'utf8'));
  await wait(100);
  assert.throws(() => process.kill(old.pid, 0), { code: 'ESRCH' });
});

test('deploy.sh rejects a healthy listener whose pid differs from the kickstarted job', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  const result = runDeploy(fixture, port, [], { CK_LAUNCHCTL: launchctlStub(fixture, 'wrong-pid') });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /❌ Verify failed: listener [0-9]+ != launchd job pid 99999999/);
  assert.match(result.stderr, /Restore then restart manually/);
  assert.doesNotMatch(result.stdout, /✅ Deploy complete/);
});

test('deploy.sh --dry-run prints a plan without mutating files or starting a server', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  const before = new Map(whitelist.map(file => [file, fs.readFileSync(path.join(fixture.mirror, file), 'utf8')]));

  const res = runDeploy(fixture, port, ['--dry-run']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Planned source sync:/);
  assert.match(res.stdout, /Planned restart:/);
  assert.match(res.stdout, /WOULD symlink:/);
  assert.equal(fs.existsSync(path.join(fixture.root, 'home')), false);

  for (const file of whitelist) {
    assert.equal(fs.readFileSync(path.join(fixture.mirror, file), 'utf8'), before.get(file));
  }
  assert.equal(fs.readdirSync(fixture.mirror).filter(name => name.startsWith('.deploy-backup-')).length, 0);
  assert.equal(listenerPids(port).length, 0);
});

test('deploy.sh --no-restart syncs whitelisted files without starting the server', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);

  const res = runDeploy(fixture, port, ['--no-restart']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Synced, not restarted/);
  assert.equal(fs.readFileSync(path.join(fixture.mirror, 'chats.js'), 'utf8'), 'NEW chats.js\n');
  assert.match(fs.readFileSync(path.join(fixture.mirror, 'config.json'), 'utf8'), /CUSTOM_MARKER/);
  assert.equal(listenerPids(port).length, 0);
});

const backups = mirror => fs.readdirSync(mirror).filter(name => name.startsWith('.deploy-backup-')).sort();
function seedBackups(mirror) {
  for (let i = 1; i <= 8; i++) writeFile(path.join(mirror, `.deploy-backup-100000000${i}`, 'chats.js'), `old ${i}\n`);
}

test('a successful deploy keeps only the five newest backups', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);
  seedBackups(fixture.mirror);
  const res = runDeploy(fixture, port, ['--no-restart']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const kept = backups(fixture.mirror);
  assert.equal(kept.length, 5, kept.join(' '));
  assert.deepEqual(kept.slice(0, 4), ['.deploy-backup-1000000005', '.deploy-backup-1000000006', '.deploy-backup-1000000007', '.deploy-backup-1000000008']);
  assert.match(res.stdout, new RegExp('Backup: .*' + kept[4]), 'the backup this deploy took is kept');
});

test('a failed or dry-run deploy deletes no backup', async () => {
  const failed = makeFixture();
  const port = await freePort();
  ports.push(port);
  seedBackups(failed.mirror);
  const res = runDeploy(failed, port, [], { CK_LAUNCHCTL: launchctlStub(failed, 'wrong-pid') });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(backups(failed.mirror).length, 9);

  const dry = makeFixture();
  seedBackups(dry.mirror);
  assert.equal(runDeploy(dry, port, ['--dry-run']).status, 0);
  assert.equal(backups(dry.mirror).length, 8);
});

test('deploy.sh custom mirror leaves global settings byte-identical and logs the skipped merge', async () => {
  const fixture = makeFixture();
  const settingsFile = path.join(fixture.root, 'home/.claude/settings.json');
  const original = '{\n  "permissions": { "allow": [] }, "hooks": {}\n}\n';
  writeFile(settingsFile, original);
  const result = runDeploy(fixture, await freePort(), ['--skip-tests', '--no-restart']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Skipping global Cockpit hook merge for custom mirror/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(settingsFile)), ['settings.json']);
});

test('deploy.sh default live mirror still merges hooks without an explicit settings target', async () => {
  const fixture = makeFixture();
  const liveMirror = path.join(fixture.root, 'home/.claude/agent-dashboard');
  fs.mkdirSync(path.dirname(liveMirror), { recursive: true });
  fs.renameSync(fixture.mirror, liveMirror);
  fixture.mirror = liveMirror;
  const result = runDeploy(fixture, await freePort(), ['--skip-tests', '--no-restart']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const settings = JSON.parse(fs.readFileSync(path.join(fixture.root, 'home/.claude/settings.json'), 'utf8'));
  assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.includes(path.join(liveMirror, 'session-hook.js')));
});

test('updater default detached deploy targets its own mirror and preserves global settings', async () => {
  const fixture = makeFixture();
  const settingsFile = path.join(fixture.root, 'home/.claude/settings.json');
  const original = '{ "hooks": {}, "permissions": {"allow": []} }\n';
  writeFile(settingsFile, original);
  fs.mkdirSync(path.join(fixture.repo, '.git'));
  writeFile(path.join(fixture.mirror, '.repo-root'), fixture.repo);
  const resultFile = path.join(fixture.root, 'deploy-result.json');
  // Exercise defaultSpawnDeploy, then the real deploy with restarts disabled in this fixture.
  writeFile(path.join(fixture.repo, 'deploy.sh'), `#!${process.execPath}
const fs = require('fs');
const result = require('child_process').spawnSync('bash', [${JSON.stringify(DEPLOY)}, '--skip-tests', '--no-restart'], {
  encoding: 'utf8', env: { ...process.env, HOME: ${JSON.stringify(path.join(fixture.root, 'home'))},
    CK_REPO: ${JSON.stringify(fixture.repo)}, CK_SETTINGS_FILE: '', AGENT_DASHBOARD_PORT: '0' }
});
fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr, mirror: process.env.CK_MIRROR_DIR }));
`, 0o755);
  const answers = {
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': 'origin/main',
    'rev-parse HEAD': 'old', 'rev-parse origin/main': 'new',
    'status --porcelain': '', 'merge-base --is-ancestor HEAD origin/main': '',
    'rev-list --count HEAD..origin/main': '1', 'rev-list --count origin/main..HEAD': '0',
    'log --oneline -5 HEAD..origin/main': 'new fix', 'merge --ff-only new': '',
  };
  const state = await new Updater({ stateDir: fixture.mirror, runGit: async (_repo, args) => {
    assert.ok(Object.hasOwn(answers, args.join(' ')), args.join(' '));
    return answers[args.join(' ')];
  } }).applyUpdate();
  assert.equal(state.status, 'started');
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(resultFile) && Date.now() < deadline) await wait(50);
  assert.ok(fs.existsSync(resultFile), 'detached deploy must finish');
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.mirror, fixture.mirror);
  assert.match(result.stdout, /Skipping global Cockpit hook merge for custom mirror/);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(settingsFile)), ['settings.json']);
});

test('deploy.sh SIGTERMs a live listener and hands off to exactly one NEW server (the core EADDRINUSE-safety path)', async () => {
  const fixture = makeFixture();
  const port = await freePort();
  ports.push(port);

  // Simulate the real pre-deploy state: a running server already holding the port.
  writeFile(path.join(fixture.mirror, 'server.js'), serverSource());
  const old = spawn('node', [path.join(fixture.mirror, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port) },
    detached: true,
    stdio: 'ignore',
  });
  old.unref();
  assert.ok(await waitListen(port), 'pre-deploy server should be listening');
  const oldPids = listenerPids(port);
  assert.equal(oldPids.length, 1, 'exactly one pre-deploy listener');
  const oldPid = oldPids[0];

  const res = runDeploy(fixture, port);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  // The kill loop + wait_port_empty + relaunch must yield exactly one NEW listener.
  assert.ok(await waitListen(port), 'a server should be listening after redeploy');
  const newPids = listenerPids(port);
  assert.equal(newPids.length, 1, 'exactly one listener after redeploy');
  assert.notEqual(newPids[0], oldPid, 'a NEW server must have replaced the old listener');
  assert.equal(fs.readFileSync(path.join(fixture.mirror, `server-${port}.pid`), 'utf8'), newPids[0]);
  assert.equal(await requestStatus(port, '/live'), 200);

  // The old process must actually be gone (SIGTERM took effect), not merely unbound.
  let dead = false;
  for (let i = 0; i < 40 && !dead; i++) {
    try { process.kill(Number(oldPid), 0); await wait(50); } catch (_) { dead = true; }
  }
  assert.ok(dead, 'the old server process should have exited after SIGTERM');
});

for (const kind of ['absent', 'file', 'symlink', 'dangling symlink', 'directory', 'own symlink']) {
  test(`deploy preserves foreign content when ck path is ${kind}`, async () => {
    const fixture = makeFixture();
    const link = path.join(fixture.root, 'home/.local/bin/ck');
    const target = kind === 'own symlink' || kind === 'absent' ? path.join(fixture.mirror, 'bin/ck') : path.join(fixture.root, 'foreign');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    if (kind === 'file') fs.writeFileSync(link, 'foreign executable');
    else if (kind === 'directory') fs.mkdirSync(link);
    else if (kind !== 'absent') {
      if (kind === 'symlink') fs.writeFileSync(target, 'foreign executable');
      fs.symlinkSync(target, link);
    }
    const result = runDeploy(fixture, await freePort(), ['--skip-tests', '--no-restart']);
    assert.equal(result.status, 0, result.stderr);
    if (kind === 'file') assert.equal(fs.readFileSync(link, 'utf8'), 'foreign executable');
    else if (kind === 'directory') assert.ok(fs.lstatSync(link).isDirectory());
    else assert.equal(fs.readlinkSync(link), target);
  });
}
