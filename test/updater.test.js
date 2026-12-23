const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  Updater, decideUpdate, normalizeUpdateConfig, readUpdateConfig,
  readStateFile, writeStateFile, sanitizeText,
} = require('../updater.js');

function fixture(t, overrides) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-updater-state-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-updater-repo-'));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(stateDir, '.repo-root'), repo);
  t.after(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const values = {
    'fetch --quiet origin': '',
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': 'origin/main',
    'rev-parse HEAD': '1111111111111111111111111111111111111111',
    'rev-parse origin/main': '2222222222222222222222222222222222222222',
    'status --porcelain': '',
    'merge-base --is-ancestor HEAD origin/main': '',
    'rev-list --count HEAD..origin/main': '2',
    'rev-list --count origin/main..HEAD': '0',
    'log --oneline -5 HEAD..origin/main': '2222222 add feature\n3333333 fix bug',
    'merge --ff-only 2222222222222222222222222222222222222222': '',
    ...(overrides || {}),
  };
  const calls = [];
  const runGit = async (_repo, args, options) => {
    const key = args.join(' ');
    calls.push({ key, options });
    const value = values[key];
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error(`unexpected git call: ${key}`);
    return value;
  };
  return { stateDir, repo, values, calls, runGit };
}

test('decision logic only allows a clean, strictly-behind fast-forward', () => {
  assert.equal(decideUpdate({ behind: 2, ahead: 0, dirty: false, ffPossible: true, current: 'a', latest: 'b' }).canApply, true);

  const dirty = decideUpdate({ behind: 2, ahead: 0, dirty: true, ffPossible: true, current: 'a', latest: 'b' });
  assert.equal(dirty.canApply, false);
  assert.equal(dirty.blocked, 'dirty-tree');

  const diverged = decideUpdate({ behind: 2, ahead: 1, dirty: false, ffPossible: false, current: 'a', latest: 'b' });
  assert.equal(diverged.canApply, false);
  assert.equal(diverged.aheadOrDiverged, true);
  assert.equal(diverged.blocked, 'diverged');

  const current = decideUpdate({ behind: 0, ahead: 0, dirty: false, ffPossible: true, current: 'a', latest: 'a' });
  assert.equal(current.canApply, false);
  assert.equal(current.blocked, undefined);
});

test('update config defaults on and honors either kill switch', (t) => {
  assert.deepEqual(normalizeUpdateConfig(), { check: true, auto: true });
  assert.deepEqual(normalizeUpdateConfig({ update: { auto: false } }), { check: true, auto: false });
  assert.deepEqual(normalizeUpdateConfig({ update: { check: false } }), { check: false, auto: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-update-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(readUpdateConfig(dir), { check: true, auto: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ update: { check: false, auto: false } }));
  assert.deepEqual(readUpdateConfig(dir), { check: false, auto: false });
  fs.writeFileSync(path.join(dir, 'config.json'), '{bad');
  assert.deepEqual(readUpdateConfig(dir), { check: true, auto: true });
});

test('state round-trip is atomic and invalid state reads empty', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-update-roundtrip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nested', 'update-state.json');
  assert.equal(writeStateFile(file, { behind: 3, dirty: false }), true);
  assert.deepEqual(readStateFile(file), { behind: 3, dirty: false });
  assert.equal(fs.existsSync(file + '.tmp'), false);
  fs.writeFileSync(file, 'not json');
  assert.deepEqual(readStateFile(file), {});
});

test('check fetches origin, records availability, and sanitizes the log', async (t) => {
  const f = fixture(t, { 'log --oneline -5 HEAD..origin/main': '\u001b[31m2222222  add\tfeature\u001b[0m\n3333333 fix\u0001 bug' });
  const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, now: () => 1234 });
  const state = await updater.check();
  assert.deepEqual(state, {
    checkedAt: 1234, behind: 2, aheadOrDiverged: false, dirty: false,
    current: '1111111111111111111111111111111111111111',
    latest: '2222222222222222222222222222222222222222',
    log: ['2222222 add feature', '3333333 fix bug'], ffPossible: true,
  });
  assert.deepEqual(updater.readState(), state);
  assert.equal(f.calls[0].key, 'fetch --quiet origin');
  assert.ok(f.calls.every(call => call.options.timeoutMs > 0));
});

test('check falls back to origin/current-branch without an upstream', async (t) => {
  const noUpstream = Object.assign(new Error('no upstream'), { code: 128 });
  const f = fixture(t, {
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': noUpstream,
    'rev-parse --abbrev-ref HEAD': 'trunk',
    'rev-parse origin/trunk': '2222222222222222222222222222222222222222',
    'merge-base --is-ancestor HEAD origin/trunk': '',
    'rev-list --count HEAD..origin/trunk': '1',
    'rev-list --count origin/trunk..HEAD': '0',
    'log --oneline -5 HEAD..origin/trunk': '2222222 next',
  });
  const state = await new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false }).check();
  assert.equal(state.behind, 1);
  assert.ok(f.calls.some(call => call.key === 'rev-parse origin/trunk'));
});

test('checks and updates are serialized', async (t) => {
  const f = fixture(t);
  let releaseFirstFetch;
  let firstFetchStarted;
  const started = new Promise(resolve => { firstFetchStarted = resolve; });
  const gate = new Promise(resolve => { releaseFirstFetch = resolve; });
  let fetches = 0;
  const runGit = async (repo, args, options) => {
    if (args.join(' ') === 'fetch --quiet origin' && ++fetches === 1) {
      firstFetchStarted();
      await gate;
    }
    return f.runGit(repo, args, options);
  };
  const updater = new Updater({ stateDir: f.stateDir, runGit, auto: false });
  const first = updater.check();
  await started;
  const second = updater.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 1, 'the second check must wait for the first');
  releaseFirstFetch();
  await Promise.all([first, second]);
  assert.equal(fetches, 2);
});

test('manual update re-checks guards, records the transition, fast-forwards to the inspected sha, then detaches deploy', async (t) => {
  const f = fixture(t);
  const spawned = [];
  const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, now: () => 5678, spawnDeploy: (repo, stateDir) => { assert.equal(stateDir, f.stateDir); spawned.push(repo); } });
  const state = await updater.applyUpdate();
  assert.equal(state.status, 'started');
  assert.equal(state.updateStartedAt, 5678);
  assert.equal(state.from, '1111111111111111111111111111111111111111');
  assert.equal(state.to, '2222222222222222222222222222222222222222');
  assert.deepEqual(spawned, [f.repo]);
  assert.equal(f.calls.at(-1).key, 'merge --ff-only 2222222222222222222222222222222222222222');
});

test('a failed merge clears the optimistic updated marker and stays fail-soft', async (t) => {
  const f = fixture(t, { 'merge --ff-only 2222222222222222222222222222222222222222': new Error('merge failed') });
  const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, now: () => 5678, spawnDeploy: () => assert.fail('deploy must not start') });
  const state = await updater.applyUpdate();
  assert.equal(state.status, 'error');
  assert.equal(state.error, 'merge failed');
  assert.equal(state.updateStartedAt, undefined);
  assert.equal(state.from, undefined);
  assert.equal(state.to, undefined);
  assert.deepEqual(updater.readState(), state);
});

test('auto mode applies a safe update immediately after checking', async (t) => {
  const f = fixture(t);
  const spawned = [];
  const state = await new Updater({
    stateDir: f.stateDir, runGit: f.runGit, auto: true,
    spawnDeploy: repo => spawned.push(repo), now: () => 7000,
  }).check();
  assert.equal(state.status, 'started');
  assert.equal(state.updateStartedAt, 7000);
  assert.equal(f.calls.filter(call => call.key === 'fetch --quiet origin').length, 1);
  assert.equal(f.calls.filter(call => call.key === 'merge --ff-only 2222222222222222222222222222222222222222').length, 1);
  assert.deepEqual(spawned, [f.repo]);
});

test('manual update refuses dirty and diverged repositories without pulling', async (t) => {
  const dirty = fixture(t, { 'status --porcelain': ' M src/server.js' });
  const dirtyResult = await new Updater({ stateDir: dirty.stateDir, runGit: dirty.runGit, auto: false }).applyUpdate();
  assert.equal(dirtyResult.blocked, 'dirty-tree');
  assert.equal(dirtyResult.status, 'blocked');
  assert.equal(dirty.calls.some(call => call.key === 'merge --ff-only 2222222222222222222222222222222222222222'), false);

  const exitOne = Object.assign(new Error('not ancestor'), { code: 1 });
  const diverged = fixture(t, {
    'merge-base --is-ancestor HEAD origin/main': exitOne,
    'rev-list --count origin/main..HEAD': '1',
  });
  const divergedResult = await new Updater({ stateDir: diverged.stateDir, runGit: diverged.runGit, auto: false }).applyUpdate();
  assert.equal(divergedResult.blocked, 'diverged');
  assert.equal(diverged.calls.some(call => call.key === 'merge --ff-only 2222222222222222222222222222222222222222'), false);
});

test('missing repo and git failures are persisted and never thrown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-update-none-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const noRepo = new Updater({ stateDir: dir, auto: false });
  assert.deepEqual(await noRepo.check(), { status: 'no-repo' });

  const f = fixture(t, { 'fetch --quiet origin': new Error('network offline\nretry later') });
  const failed = await new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, now: () => 99 }).check();
  assert.deepEqual(failed, { checkedAt: 99, status: 'error', error: 'network offline retry later' });
  assert.deepEqual(readStateFile(path.join(f.stateDir, 'update-state.json')), failed);
});

test('sanitizeText strips terminal controls and flattens untrusted output', () => {
  assert.equal(sanitizeText('\u001b[1mhello\u001b[0m\nworld\u0000'), 'hello world');
});

test('_reconcile: started resolves to ok only after a restart, failed after 10min, else stays pending', () => {
  const mk = (bootAt, now) => new Updater({ stateDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ck-up-')), runGit: () => { throw new Error('no git'); }, auto: false, bootAt, now: () => now });
  const started = { status: 'started', updateStartedAt: 1000, from: 'aaa', to: 'bbb' };
  // restarted after the update began + HEAD is the target -> ok
  assert.deepEqual(mk(2000, 5000)._reconcile(started, 'bbb'), { status: 'ok', from: 'aaa', to: 'bbb', at: 1000 });
  // server never restarted (bootAt before start) -> not ok; young -> pending (undefined lastUpdate)
  assert.equal(mk(500, 5000)._reconcile(started, 'bbb'), undefined);
  assert.equal(mk(2000, 5000)._reconcile({ ...started, deployPending: true }, 'bbb'), undefined);
  // stale (>10min) without confirmation -> failed
  assert.deepEqual(mk(500, 1000 + 10 * 60 * 1000 + 1)._reconcile(started, 'aaa'), { status: 'failed', from: 'aaa', to: 'bbb', at: 1000 });
  // non-started state passes through its lastUpdate
  assert.deepEqual(mk(1, 2)._reconcile({ status: 'blocked', lastUpdate: { status: 'ok', at: 5 } }, 'x'), { status: 'ok', at: 5 });
});

async function waitFor(test, message) {
  const deadline = Date.now() + 5000;
  while (!test() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(test(), message);
}

test('detached deploy logs stdout/stderr and records failure after the initiating server exits', async (t) => {
  const f = fixture(t);
  const release = path.join(f.repo, 'release');
  fs.writeFileSync(path.join(f.repo, 'deploy.sh'), `#!${process.execPath}
console.log('deploy stdout');
console.error('deploy stderr');
const fs = require('fs');
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); process.exit(23); }
}, 25);
setTimeout(() => process.exit(99), 10000).unref();
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, ['-e', `
const { Updater } = require(${JSON.stringify(require.resolve('../updater.js'))});
const values = ${JSON.stringify(f.values)};
new Updater({ stateDir: ${JSON.stringify(f.stateDir)}, auto: false,
  runGit: async (_repo, args) => values[args.join(' ')]
}).applyUpdate().catch(error => { console.error(error); process.exitCode = 1; });
`], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const file = path.join(f.stateDir, 'update-state.json');
  const log = path.join(f.stateDir, 'update-deploy.log');
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('deploy stderr'), 'deploy output is logged');
  const started = readStateFile(file);
  assert.equal(started.deployPending, true);
  f.values['rev-parse HEAD'] = f.values['rev-parse origin/main'];
  f.values['rev-list --count HEAD..origin/main'] = '0';
  const restarted = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, bootAt: started.updateStartedAt + 1 });
  assert.equal((await restarted.check()).status, 'started', 'a restarted server must wait for deploy completion');
  fs.writeFileSync(release, '');
  await waitFor(() => readStateFile(file).status === 'failed', 'detached supervisor records failure');
  writeStateFile(file, started); // Model a concurrent check committing its pre-completion snapshot.
  assert.equal(restarted.getState().status, 'failed', 'completion receipt survives a racing stale write');
  const failed = await restarted.check();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 23);
  assert.equal(failed.supervisorPid, null, 'a completed child cannot be blocked by its exiting supervisor');
  assert.equal(failed.lastUpdate.status, 'failed');
  assert.equal(failed.lastUpdate.exitCode, 23);
  assert.match(fs.readFileSync(log, 'utf8'), /deploy stdout\ndeploy stderr/);
  const retries = [];
  const retry = await new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false,
    spawnDeploy: repo => retries.push(repo),
  }).applyUpdate();
  assert.equal(retry.status, 'started');
  assert.equal(retry.error, undefined);
  assert.equal(retry.exitCode, undefined);
  assert.deepEqual(retries, [f.repo]);
});

test('successful deploy completion still requires a restarted server before reporting updated', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'deploy.sh'), '#!/bin/sh\necho deployed\n', { mode: 0o755 });
  const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, bootAt: 1 });
  const started = await updater.applyUpdate();
  await waitFor(() => updater.readState().deployPending === false, 'deploy completion is persisted');
  assert.equal(updater.readState().exitCode, 0);
  f.values['rev-parse HEAD'] = f.values['rev-parse origin/main'];
  f.values['rev-list --count HEAD..origin/main'] = '0';
  assert.equal((await updater.check()).status, 'started');
  const restarted = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false, bootAt: started.updateStartedAt + 1 });
  assert.equal((await restarted.check()).lastUpdate.status, 'ok');
});

test('long deploy remains pending while its supervisor lives; a lost supervisor fails and permits retry', async (t) => {
  const f = fixture(t, {
    'rev-parse HEAD': 'new', 'rev-parse origin/main': 'new',
    'rev-list --count HEAD..origin/main': '0',
  });
  const file = path.join(f.stateDir, 'update-state.json');
  const started = {
    status: 'started', from: 'old', to: 'new', updateStartedAt: 1000,
    deployPending: true, supervisorPid: process.pid,
    lastUpdate: { status: 'failed', from: 'older', to: 'old', at: 500 },
  };
  writeStateFile(file, started);
  const launches = [];
  const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false,
    now: () => 1000 + 25 * 60 * 1000, bootAt: 2000, spawnDeploy: repo => launches.push(repo),
  });
  const active = await updater.check();
  assert.equal(active.status, 'started', 'a real test suite may run longer than ten minutes');
  assert.equal(active.updateStartedAt, 1000);
  assert.equal((await updater.applyUpdate()).status, 'started');
  assert.deepEqual(launches, [], 'an active retry must not launch a competing deploy');
  f.values['fetch --quiet origin'] = new Error('offline');
  const offline = await updater.check();
  assert.equal(offline.status, 'started');
  assert.equal(offline.updateStartedAt, 1000, 'a check error must retain the active attempt for its completion receipt');
  f.values['fetch --quiet origin'] = '';

  const exited = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  assert.equal(exited.status, 0);
  writeStateFile(file, { ...active, supervisorPid: exited.pid });
  const failed = await updater.check();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.deployPending, false);
  assert.equal(failed.lastUpdate.status, 'failed');
  assert.equal((await updater.applyUpdate()).status, 'started');
  assert.deepEqual(launches, [f.repo]);
});

for (const probe of ['alive', 'EPERM']) {
  test(`a two-hour ${probe} supervisor expires but refuses a concurrent redeploy retry`, async (t) => {
    const f = fixture(t, {
      'rev-parse HEAD': 'new', 'rev-parse origin/main': 'new',
      'rev-list --count HEAD..origin/main': '0',
    });
    const file = path.join(f.stateDir, 'update-state.json');
    const started = { status: 'started', from: 'old', to: 'new', updateStartedAt: 1000,
      deployPending: true, supervisorPid: process.pid };
    writeStateFile(file, started);
    if (probe === 'EPERM') t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
    const launches = [];
    const updater = new Updater({ stateDir: f.stateDir, runGit: f.runGit, auto: false,
      now: () => 1000 + 2 * 60 * 60 * 1000, spawnDeploy: repo => launches.push(repo) });
    assert.equal(updater._reconcile(started, 'new')?.status, 'failed');
    const expired = await updater.check();
    assert.equal(expired.status, 'failed');
    assert.equal(expired.deployPending, false);
    writeStateFile(file, started);
    const retried = await updater.applyUpdate();
    assert.equal(retried.status, 'failed');
    assert.equal(retried.lastUpdate.status, 'failed');
    assert.match(retried.error, /supervisor.*alive.*retry refused/i);
    assert.equal(retried.updateStartedAt, 1000);
    assert.deepEqual(launches, []);
    const afterCheck = await updater.check();
    assert.equal(afterCheck.status, 'failed');
    assert.equal((await updater.applyUpdate()).status, 'failed');
    assert.deepEqual(launches, [], 'persisted expiry must not bypass the guard');
  });
}

for (const rotate of [false, true]) {
  test(`deploy log ${rotate ? 'rotates over one MiB' : 'secures an existing file'} before appending`, (t) => {
    const f = fixture(t);
    const log = path.join(f.stateDir, 'update-deploy.log');
    const previous = rotate ? 'x'.repeat(1024 * 1024 + 1) : 'previous output\n';
    fs.writeFileSync(log, previous, { mode: rotate ? 0o600 : 0o644 });
    fs.writeFileSync(path.join(f.repo, 'deploy.sh'), '#!/bin/sh\necho deployed\n', { mode: 0o755 });
    writeStateFile(path.join(f.stateDir, 'update-state.json'), { updateStartedAt: 1000 });
    const result = spawnSync(process.execPath, [require.resolve('../updater.js'), '--deploy', f.repo, f.stateDir, '1000'],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.statSync(log).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(log, 'utf8'), rotate ? 'deployed\n' : previous + 'deployed\n');
    if (rotate) {
      assert.equal(fs.readFileSync(log + '.1', 'utf8'), previous);
      assert.equal(fs.statSync(log + '.1').mode & 0o777, 0o600);
    } else assert.equal(fs.existsSync(log + '.1'), false);
  });
}

test('apply deploys exactly the inspected sha even when origin moves before the merge', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-updater-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, args.join(' ') + r.stderr);
    return r.stdout.trim();
  };
  const origin = path.join(root, 'origin.git'), author = path.join(root, 'author'), repo = path.join(root, 'repo'), stateDir = path.join(root, 'state');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, author);
  const commit = message => { fs.writeFileSync(path.join(author, 'f'), message); git(author, 'add', 'f'); git(author, 'commit', '-qm', message); git(author, 'push', '-q', 'origin', 'HEAD:main'); return git(author, 'rev-parse', 'HEAD'); };
  commit('base');
  git(root, 'clone', '-q', origin, repo);
  const A = commit('A');
  git(repo, 'fetch', '-q', 'origin');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, '.repo-root'), repo);
  const real = require('../updater.js').defaultRunGit;
  let moved = false;
  const runGit = async (cwd, args, options) => {
    // Origin gains B after the apply inspected A and before the tree changes.
    if (args[0] === 'status' && !moved) { moved = true; commit('B'); }
    return real(cwd, args, options);
  };
  const state = await new Updater({ stateDir, runGit, auto: false, now: () => 1, spawnDeploy: () => {} }).applyUpdate();
  assert.ok(moved);
  assert.equal(state.status, 'started', JSON.stringify(state));
  assert.equal(state.to, A);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), A, 'the tree ends at the inspected sha, not the newer origin head');
});

test('a successful fetch clears a stale error and block after a failed deployment', async t => {
  const f = fixture(t);
  const launches = [];
  const u = new Updater({ ...f, auto: false, spawnDeploy: repo => launches.push(repo) });
  writeStateFile(u.file, { status: 'failed', blocked: 'dirty-tree', lastUpdate: {status:'failed', to:'old'} });
  f.values['fetch --quiet origin'] = new Error('offline');
  assert.equal((await u.check()).error, 'offline');
  f.values['fetch --quiet origin'] = '';
  const state = await u.check();
  assert.equal(state.error, undefined);
  assert.equal(state.blocked, undefined);
  assert.equal(state.lastUpdate.status, 'failed');
  assert.equal((await u.check({auto:true})).status, 'started');
  assert.deepEqual(launches, [f.repo]);
});

test('scheduled check retries a failed deployment once only on the clean matching commit', async t => {
  const f = fixture(t, { 'rev-parse HEAD': 'new', 'rev-parse origin/main': 'new', 'rev-list --count HEAD..origin/main': '0' });
  const launches = [];
  const u = new Updater({ ...f, auto: false, spawnDeploy: repo => launches.push(repo) });
  const failure = {status: 'failed', lastUpdate: {status:'failed',from:'old',to:'new'}};
  writeStateFile(u.file, failure);
  await u.check();
  f.values['status --porcelain'] = ' M work';
  await u.check({auto:true});
  f.values['status --porcelain'] = '';
  writeStateFile(u.file, {...failure, lastUpdate:{...failure.lastUpdate, to:'different'}});
  const healthy = await u.check({auto:true});
  assert.equal(healthy.lastUpdate, undefined);
  assert.equal(healthy.status, undefined);
  assert.equal((await u.applyUpdate()).blocked, 'up-to-date');
  assert.equal((await u.check()).lastUpdate, undefined);
  assert.deepEqual(launches, []);
  writeStateFile(u.file, failure);
  const started = await u.check({auto:true});
  assert.equal(started.status,'started');
  assert.deepEqual(launches,[f.repo]);
  writeStateFile(u.file, {...started, ...failure, lastUpdate:{status:'failed', from:'new', to:'new'}, deployPending:false});
  await u.check({auto:true});
  assert.deepEqual(launches,[f.repo]);
  assert.equal((await u.applyUpdate()).status,'started');
  assert.deepEqual(launches,[f.repo,f.repo]);
});

test('only a newer verified installation clears the matching deployment failure after a restart', async t => {
  const f = fixture(t, { 'rev-parse HEAD':'new', 'rev-parse origin/main':'new', 'rev-list --count HEAD..origin/main':'0' });
  const u = new Updater({ ...f, auto:false, spawnDeploy: () => assert.fail('already recovered') });
  const receipt = path.join(f.stateDir, '.verified-commit');
  writeStateFile(u.file, {status:'failed',lastUpdate:{status:'failed',from:'old',to:'new',at:20000}});
  assert.equal((await u.check()).status,'failed');
  fs.writeFileSync(receipt, 'old');
  assert.equal((await u.check()).status,'failed');
  fs.writeFileSync(receipt, 'new');
  fs.utimesSync(receipt, 1, 1);
  assert.equal((await u.check()).status,'failed');
  fs.writeFileSync(receipt, 'new\n');
  const recovered = await u.check({auto:true});
  assert.equal(recovered.status,undefined);
  assert.equal(recovered.lastUpdate.status,'ok');
});
