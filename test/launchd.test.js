const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const installer = path.join(repo, 'scripts/install-launchd.sh');

test('launchd dry-run renders a valid plist under a temporary HOME without installing', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-launchd-test-'));
  const home = path.join(tmp, 'Home & files');
  fs.mkdirSync(home);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  const run = spawnSync('bash', [installer, '--dry-run'], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^--- .*existing\)/m);
  assert.match(run.stdout, /^\+\+\+ .*rendered\)/m);
  assert.equal(fs.existsSync(path.join(home, 'Library')), false, 'dry-run must not create LaunchAgents');
  const rendered = run.stdout.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n') + '\n';
  const plist = path.join(tmp, 'rendered.plist');
  fs.writeFileSync(plist, rendered);
  assert.equal(spawnSync('plutil', ['-lint', plist], { encoding: 'utf8' }).status, 0);
  const parsed = spawnSync('plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
  const config = JSON.parse(parsed.stdout);
  assert.deepEqual(config.ProgramArguments, ['/opt/homebrew/bin/node', path.join(home, '.claude/agent-dashboard/start.js')]);
  assert.equal(config.RunAtLoad, true);
  assert.deepEqual(config.KeepAlive, { SuccessfulExit: false, Crashed: true });
  assert.equal(config.ThrottleInterval, 10);
  assert.equal(config.EnvironmentVariables.CK_LAUNCHD, '1');
  assert.equal(config.EnvironmentVariables.HOME, home);
  assert.equal(config.EnvironmentVariables.COCKPIT_DIR, path.join(home, '.claude/agent-dashboard'));
  assert.equal(config.EnvironmentVariables.PATH, `/opt/homebrew/bin:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`);
  assert.equal(config.StandardErrorPath, path.join(home, '.claude/agent-dashboard/launchagent.log'));
  assert.equal(config.StandardOutPath, config.StandardErrorPath);
  // An existing plist is compared, not replaced; no backup or launchctl operation is performed.
  const target = path.join(home, 'Library/LaunchAgents/com.falaq.cockpit.plist');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, rendered);
  const again = spawnSync('bash', [installer, '--dry-run'], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout, '');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['com.falaq.cockpit.plist']);
  assert.equal(fs.readFileSync(target, 'utf8'), rendered);
});

test('launchd stage honors internal mirror and node paths with spaces/XML characters without loading', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-launchd-stage-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'External Home & files');
  const mirror = path.join(tmp, 'Internal Mirror <shared>');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const node = path.join(bin, 'node & "quoted"');
  fs.symlinkSync(process.execPath, node);
  const called = path.join(tmp, 'launchctl-called');
  fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/sh\ntouch "$CK_CALLED"\nexit 1\n', { mode: 0o755 });
  const staged = path.join(tmp, 'staged plist', 'com.falaq.cockpit.plist');
  const env = { ...process.env, HOME: home, CK_MIRROR_DIR: mirror, CK_NODE_PATH: node,
    PATH: `${bin}:${process.env.PATH}`, CK_CALLED: called };
  const result = spawnSync('bash', [installer, '--stage', staged], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(called), false, 'staging must never call launchctl');
  assert.equal(fs.existsSync(path.join(home, 'Library')), false, 'staging must never create user LaunchAgents');
  assert.equal(fs.statSync(staged).mode & 0o777, 0o644);
  const parsed = spawnSync('plutil', ['-convert', 'json', '-o', '-', staged], { encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
  const config = JSON.parse(parsed.stdout);
  assert.deepEqual(config.ProgramArguments, [node, path.join(mirror, 'start.js')]);
  assert.equal(config.EnvironmentVariables.HOME, home);
  assert.equal(config.EnvironmentVariables.COCKPIT_DIR, mirror);
  assert.equal(config.StandardErrorPath, path.join(mirror, 'launchagent.log'));
  assert.equal(config.StandardOutPath, config.StandardErrorPath);
});

test('launchd stage refuses incomplete flags and relative mirror paths', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-launchd-invalid-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const args of [['--stage'], ['--dry-run', '--stage', path.join(tmp, 'unused.plist')]]) {
    const result = spawnSync('bash', [installer, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2);
  }
  const staged = path.join(tmp, 'unused.plist');
  const result = spawnSync('bash', [installer, '--stage', staged], {
    env: { ...process.env, CK_MIRROR_DIR: 'relative/path' }, encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /must be absolute paths/);
  assert.equal(fs.existsSync(staged), false);
});

test('renderer uses PATH Node while the plist retains the Homebrew default', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-launchd-path-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const called = path.join(tmp, 'node-called');
  fs.writeFileSync(path.join(tmp, 'node'), `#!/bin/sh\ntouch '${called}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const staged = path.join(tmp, 'staged.plist');
  const result = spawnSync('bash', [installer, '--stage', staged], {
    env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, CK_NODE_PATH: '' }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(called));
  assert.match(fs.readFileSync(staged, 'utf8'), /<string>\/opt\/homebrew\/bin\/node<\/string>/);
});
