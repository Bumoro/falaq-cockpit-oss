const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const { freePort } = require('./_server-helper');

const REPO = process.env.CK_REPO_ROOT;
const INSTALL = path.join(REPO, 'install.sh');
const roots = [];
const ports = [];

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-install-'));
  roots.push(root);
  return { root, home: path.join(root, 'home'), mirror: path.join(root, 'mirror'), settings: path.join(root, 'settings.json') };
}

function run(f, args, port = 0, env = {}) {
  return spawnSync('bash', [INSTALL, ...args], {
    env: { ...process.env, HOME: f.home, CK_MIRROR_DIR: f.mirror, CK_SETTINGS_FILE: f.settings, AGENT_DASHBOARD_PORT: String(port), ...env },
    encoding: 'utf8', timeout: 15000
  });
}

function status(port, pathname = '/live') {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1000 }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
  });
}

after(() => {
  for (const port of ports) {
    const found = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    for (const pid of found.stdout.trim().split(/\s+/).filter(Boolean)) { try { process.kill(Number(pid), 'SIGTERM'); } catch (_) {} }
  }
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

test('fresh --no-start install syncs whitelist, seeds config, and generates portable hooks', () => {
  const f = fixture();
  const res = run(f, ['--no-start']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const whitelist = fs.readFileSync(path.join(REPO, 'files.whitelist'), 'utf8').trim().split(/\s+/);
  assert.ok(whitelist.includes('mobile.html'), 'mobile.html must be installed');
  assert.ok(whitelist.includes('home.html'), 'home.html must be installed');
  assert.ok(whitelist.includes('help.html'), 'help.html must be installed');
  assert.ok(whitelist.includes('client.js'));
  assert.ok(whitelist.includes('bin/ck'));
  for (const file of whitelist) assert.deepEqual(fs.readFileSync(path.join(f.mirror, file)), fs.readFileSync(path.join(REPO, file === 'bin/ck' ? '' : 'src', file)));
  assert.equal(fs.readlinkSync(path.join(f.home, '.local/bin/ck')), path.join(f.mirror, 'bin/ck'));
  const help = spawnSync(path.join(f.home, '.local/bin/ck'), ['--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(fs.existsSync(path.join(f.mirror, 'config.json')));
  assert.ok(fs.existsSync(path.join(f.mirror, 'watchers', 'watcher-config.json')));
  const hooks = fs.readFileSync(path.join(f.mirror, 'generated-hooks.json'), 'utf8');
  assert.doesNotThrow(() => JSON.parse(hooks));
  assert.ok(!hooks.includes('alexoperator'));
  const template = fs.readFileSync(path.join(REPO, 'src', 'hooks.template.json'), 'utf8');
  assert.doesNotMatch(template, /"command"\s*:\s*"node /, 'cockpit hook commands must not use bare node');
  const commands = Object.values(JSON.parse(hooks).hooks).flat().flatMap(entry => entry.hooks).map(hook => hook.command);
  assert.ok(commands.every(command => !command.includes('/Cellar/')), 'hooks must never pin a Cellar version');
  const node = commands[0].match(/^"([^"]+)" /)[1];
  assert.ok(path.isAbsolute(node));
  assert.ok(commands.every(command => command.startsWith(`"${node}" `)));
  assert.equal(fs.realpathSync(node), fs.realpathSync(process.execPath));
});

test('reinstall never overwrites personalized config', () => {
  const f = fixture();
  assert.equal(run(f, ['--no-start']).status, 0);
  const config = path.join(f.mirror, 'config.json');
  fs.writeFileSync(config, '{"personal":true}\n');
  const res = run(f, ['--no-start']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(config, 'utf8'), '{"personal":true}\n');
});

test('--merge-hooks installs settings idempotently', () => {
  const f = fixture();
  let res = run(f, ['--no-start', '--merge-hooks']);
  assert.equal(res.status, 0, res.stderr);
  const first = fs.readFileSync(f.settings, 'utf8');
  res = run(f, ['--no-start', '--merge-hooks']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), first);
});

test('full install starts the cockpit and serves /live and /m', async () => {
  const f = fixture();
  const port = await freePort();
  ports.push(port);
  const res = run(f, [], port);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(await status(port), 200);
  assert.equal(await status(port, '/m'), 200);
});

for (const kind of ['file', 'symlink', 'dangling symlink', 'directory', 'own symlink']) {
  test(`install preserves an existing ck ${kind}`, () => {
    const f = fixture();
    const link = path.join(f.home, '.local/bin/ck');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    const target = kind === 'own symlink' ? path.join(f.mirror, 'bin/ck') : path.join(f.root, 'foreign');
    if (kind === 'file') fs.writeFileSync(link, 'foreign executable');
    else if (kind === 'directory') fs.mkdirSync(link);
    else {
      if (kind === 'symlink') fs.writeFileSync(target, 'foreign executable');
      fs.symlinkSync(target, link);
    }
    const res = run(f, ['--no-start']);
    assert.equal(res.status, 0, res.stderr);
    if (kind === 'file') assert.equal(fs.readFileSync(link, 'utf8'), 'foreign executable');
    else if (kind === 'directory') assert.ok(fs.lstatSync(link).isDirectory());
    else assert.equal(fs.readlinkSync(link), target);
  });
}

test('install dry run describes CLI link without creating it', () => {
  const f = fixture();
  const res = run(f, ['--no-start', '--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WOULD symlink:/);
  assert.equal(fs.existsSync(f.home), false);
  assert.equal(fs.existsSync(f.mirror), false);
});

test('installer prefers Homebrew stable path even when Node reports a Cellar execPath', () => {
  const f = fixture();
  const bin = path.join(f.root, 'bin');
  const prefix = path.join(f.root, 'homebrew');
  const stable = path.join(prefix, 'bin', 'node');
  fs.mkdirSync(path.dirname(stable), { recursive: true });
  fs.mkdirSync(bin);
  const cellar = path.join(prefix, 'Cellar', 'node', '0.0.0', 'bin', 'node');
  fs.mkdirSync(path.dirname(cellar), { recursive: true });
  fs.writeFileSync(cellar, `#!/bin/sh\nif [ "$1" = "-p" ]; then echo '${cellar}'; else exec '${process.execPath}' "$@"; fi\n`, { mode: 0o755 });
  fs.symlinkSync(cellar, path.join(bin, 'node'));
  fs.symlinkSync(cellar, stable);
  fs.writeFileSync(path.join(bin, 'brew'), `#!/bin/sh\necho '${prefix}'\n`, { mode: 0o755 });
  const env = { PATH: `${bin}:${process.env.PATH}`, CK_NODE_PATH: '' };
  const res = run(f, ['--no-start'], undefined, env);
  assert.equal(res.status, 0, res.stderr);
  const hooks = JSON.parse(fs.readFileSync(path.join(f.mirror, 'generated-hooks.json'), 'utf8'));
  assert.ok(Object.values(hooks.hooks).flat().every(entry => entry.hooks[0].command.startsWith(`"${stable}" `)));
  const override = run(f, ['--no-start'], undefined, { ...env, CK_NODE_PATH: path.join(bin, 'node') });
  assert.equal(override.status, 0, override.stderr);
  const explicit = JSON.parse(fs.readFileSync(path.join(f.mirror, 'generated-hooks.json'), 'utf8'));
  assert.ok(explicit.hooks.Stop[0].hooks[0].command.startsWith(`"${bin}/node" `));
  fs.unlinkSync(stable);
  const refused = run(f, ['--no-start'], undefined, { ...env, CK_NODE_PATH: cellar });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /WARN: only a versioned Cellar Node path/);
});
