const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'install-hooks.js');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hooks-'));
  return { root, mirror: path.join(root, 'custom-mirror'), settings: path.join(root, 'settings.json') };
}

function run(f, args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, CK_MIRROR_DIR: f.mirror, ...env }, encoding: 'utf8'
  });
}

test('fresh merge resolves hooks, preserves user settings, backs up, and is idempotent', () => {
  const f = fixture();
  fs.writeFileSync(f.settings, JSON.stringify({ theme: 'user', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-hook' }] }] } }, null, 2) + '\n');

  let res = run(f, ['--merge', '--settings', f.settings]);
  assert.equal(res.status, 0, res.stderr);
  const first = fs.readFileSync(f.settings, 'utf8');
  const merged = JSON.parse(first);
  assert.equal(merged.theme, 'user');
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    assert.equal(merged.hooks[event][0].matcher, '*');
    assert.ok(merged.hooks[event][0].hooks[0].command.includes('session-hook.js'));
  }
  assert.equal(merged.hooks.PermissionRequest, undefined, 'real current PermissionRequest payloads lack a tool_use_id');
  assert.equal(merged.hooks.Stop[0].hooks[0].command, 'user-hook');
  assert.ok(merged.hooks.Stop.some(entry => entry.hooks[0].command.includes(f.mirror)));
  assert.ok(fs.readdirSync(f.root).some(name => name.startsWith('settings.json.bak-cockpit-')));

  res = run(f, ['--merge', '--settings', f.settings]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), first);
});

test('--print writes resolved, portable generated-hooks.json and --check reports both states', () => {
  const f = fixture();
  let res = run(f, ['--print']);
  assert.equal(res.status, 0, res.stderr);
  const output = fs.readFileSync(path.join(f.mirror, 'generated-hooks.json'), 'utf8');
  assert.deepEqual(JSON.parse(output), JSON.parse(res.stdout));
  assert.ok(!output.includes('__MIRROR__'));
  assert.ok(!output.includes('alexoperator'));

  res = run(f, ['--check', '--settings', f.settings]);
  assert.equal(res.status, 1);
  assert.equal(run(f, ['--merge', '--settings', f.settings]).status, 0);
  assert.equal(run(f, ['--check', '--settings', f.settings]).status, 0);
});

test('unparsable settings are refused without being clobbered', () => {
  const f = fixture();
  fs.writeFileSync(f.settings, '{ broken');
  const res = run(f, ['--merge', '--settings', f.settings]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /refusing to modify unparsable settings/);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), '{ broken');
});

test('merge repairs stale Cockpit Node paths in place and leaves unrelated hooks intact', () => {
  const f = fixture();
  const node = path.join(f.root, 'node');
  fs.symlinkSync(process.execPath, node);
  const env = { CK_NODE_PATH: node };
  assert.equal(run(f, ['--merge', '--settings', f.settings], env).status, 0);
  const settings = JSON.parse(fs.readFileSync(f.settings, 'utf8'));
  const stale = '/opt/homebrew/Cellar/node/0.0.0/bin/node';
  const unrelated = { matcher: 'other', hooks: [{ type: 'command', command: `"${stale}" "/other/hook.js"`, timeout: 73 }] };
  settings.hooks.Stop.unshift(unrelated);
  for (const entries of Object.values(settings.hooks)) {
    for (const entry of entries) {
      for (const hook of entry.hooks) {
        if (hook.command.includes(f.mirror)) {
          hook.command = hook.command.replace(node, stale);
          hook.timeout = 42;
          entry.matcher = 'custom';
        }
      }
    }
  }
  // Multiple commands within a marker entry are preserved too.
  settings.hooks.Stop[1].hooks.unshift({ type: 'command', command: 'echo user-hook', timeout: 9 });
  fs.writeFileSync(f.settings, JSON.stringify(settings, null, 2) + '\n');
  const before = fs.readFileSync(f.settings, 'utf8');
  const check = run(f, ['--check', '--settings', f.settings], env);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /stale or nonexistent Node path/);
  const merge = run(f, ['--merge', '--settings', f.settings], env);
  assert.equal(merge.status, 0, merge.stderr);
  assert.equal((merge.stdout.match(/rewrote Node path/g) || []).length, 11);
  for (const entries of Object.values(settings.hooks)) {
    for (const entry of entries) {
      for (const hook of entry.hooks) {
        if (hook.command.includes(f.mirror)) hook.command = hook.command.replace(stale, node);
      }
    }
  }
  const repaired = fs.readFileSync(f.settings, 'utf8');
  assert.equal(repaired, JSON.stringify(settings, null, 2) + '\n');
  assert.notEqual(repaired, before);
  assert.equal(run(f, ['--check', '--settings', f.settings], env).status, 0);
  const again = run(f, ['--merge', '--settings', f.settings], env);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /rewrote/);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), repaired);
  fs.unlinkSync(node);
  assert.equal(run(f, ['--check', '--settings', f.settings], env).status, 1, 'missing interpreter fails check');
});

for (const executable of ['echo', 'less', 'cat', 'node --trace-warnings', 'not-node', 'node']) {
  test(`merge preserves foreign ${executable} hooks and adds the real entries`, () => {
    const f = fixture();
    const foreign = Object.fromEntries(['SessionStart', 'Stop'].map(event => [event,
      ['start.js', 'session-hook.js'].map(script => ({ matcher: 'custom', hooks: [{
        type: 'command', command: `${executable} "${f.mirror}/${script}"${executable === 'node' ? ' --extra' : ''}`, timeout: 73,
      }] }))]));
    fs.writeFileSync(f.settings, JSON.stringify({ hooks: foreign }));
    assert.equal(run(f, ['--check', '--settings', f.settings]).status, 1);
    const result = run(f, ['--merge', '--settings', f.settings]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /rewrote/);
    const merged = JSON.parse(fs.readFileSync(f.settings, 'utf8'));
    for (const event of Object.keys(foreign)) {
      assert.deepEqual(merged.hooks[event].slice(0, 2), foreign[event]);
      assert.equal(merged.hooks[event].length, event === 'SessionStart' ? 4 : 3);
    }
    assert.equal(run(f, ['--check', '--settings', f.settings]).status, 0);
    const first = fs.readFileSync(f.settings, 'utf8');
    assert.equal(run(f, ['--merge', '--settings', f.settings]).status, 0);
    assert.equal(fs.readFileSync(f.settings, 'utf8'), first);
  });
}

for (const executable of ['node', "'node'", '/old/bin/node', '"/old path/bin/node"']) {
  test(`merge recognizes the two-token Node invocation ${executable}`, () => {
    const f = fixture();
    fs.writeFileSync(f.settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{
      type: 'command', command: `${executable} "${f.mirror}/session-hook.js"`, timeout: 73,
    }] }] } }));
    const result = run(f, ['--merge', '--settings', f.settings]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /rewrote Node path for Stop/);
    const stop = JSON.parse(fs.readFileSync(f.settings, 'utf8')).hooks.Stop;
    assert.equal(stop.length, 1);
    assert.equal(stop[0].hooks[0].timeout, 73);
    assert.equal(run(f, ['--check', '--settings', f.settings]).status, 0);
  });
}

test('Post-only global settings gain PreToolUse without changing foreign hook bytes', () => {
  const f = fixture();
  const foreign = '{ "matcher" : "Bash", "hooks" : [ {"type":"command", "command":"echo private-user-hook", "timeout": 17} ] }';
  const original = '{\n "theme" : "dark", "hooks" : {"PostToolUse":[' + foreign + ',{"hooks":[{"type":"command","command":' + JSON.stringify(`"${process.execPath}" "${f.mirror}/session-hook.js"`) + '}]}]}\n}\n';
  fs.writeFileSync(f.settings, original);
  const result = run(f, ['--merge', '--settings', f.settings]);
  assert.equal(result.status, 0, result.stderr);
  const output = fs.readFileSync(f.settings, 'utf8');
  assert.ok(output.includes(foreign), 'foreign entry bytes must survive exactly');
  assert.ok(output.includes('"theme" : "dark"'));
  assert.ok(JSON.parse(output).hooks.PreToolUse);
  const backup = fs.readdirSync(f.root).find(name => name.startsWith('settings.json.bak-cockpit-'));
  assert.equal(fs.readFileSync(path.join(f.root, backup), 'utf8'), original);
  assert.equal(run(f, ['--merge', '--settings', f.settings]).status, 0);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), output);
});
