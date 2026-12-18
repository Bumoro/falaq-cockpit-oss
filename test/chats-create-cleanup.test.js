'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

// tmux new-session fails; every other tmux call succeeds. All roots live in one temp dir.
function setup(t) {
  const dir = fs.mkdtempSync(path.join(process.env.CK_REPO_ROOT || os.homedir(), '.ckclean-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roots = { nondev: path.join(dir, 'nondev'), dispatch: path.join(dir, 'dispatch'), codex: path.join(dir, 'codex') };
  const tmux = path.join(dir, 'tmux');
  fs.writeFileSync(tmux, '#!/bin/bash\n[ "$1" = "new-session" ] && exit 1\nexit 0\n', { mode: 0o755 });
  for (const file of ['nondev-profile.json', 'dispatch-profile.json.template']) fs.copyFileSync(path.join(__dirname, '..', file), path.join(dir, file));
  const env = { COCKPIT_DIR: dir, CK_TMUX_BIN: tmux, CK_NONDEV_ROOT: roots.nondev, CK_DISPATCH_ROOT: roots.dispatch, CK_CODEX_LAUNCH_ROOT: roots.codex };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  delete require.cache[require.resolve('../chats.js')];
  return { dir, roots, chats: require('../chats.js') };
}
// Directories may remain; files and worktrees may not.
function leftovers(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true }).filter(entry => !fs.statSync(path.join(root, entry)).isDirectory() || /^(ws|wt|run)-/.test(path.basename(entry)));
}
const create = (chats, opts) => new Promise(resolve => chats.createChat(opts, resolve));

test('a failed tmux launch removes the nondev profile and workspace', async t => {
  const { roots, chats } = setup(t);
  const err = await create(chats, { title: 'safe', model: 'sonnet', effort: 'low', profile: 'nondev' });
  assert.match(err.message, /tmux new-session failed/);
  assert.deepStrictEqual(leftovers(roots.nondev), []);
  assert.deepStrictEqual(chats.listChats(), []);
});

test('a failed tmux launch removes the dispatch worktree, profile and branch', async t => {
  const { dir, roots, chats } = setup(t);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const err = await create(chats, { title: 'job', model: 'sonnet', effort: 'high', profile: 'dispatch', cwd: repo, branch: 'dispatch/job' });
  assert.match(err.message, /tmux new-session failed/);
  assert.deepStrictEqual(leftovers(roots.dispatch), []);
  assert.strictEqual(git('worktree', 'list').trim().split('\n').length, 1, 'only the main worktree remains');
  assert.strictEqual(git('branch', '--list', 'dispatch/job').trim(), '', 'the created branch is removed so a retry can reuse it');
});

test('a failed tmux launch removes the codex run dir', async t => {
  const { dir, roots, chats } = setup(t);
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const err = await create(chats, { title: 'cx', provider: 'codex', cwd: workspace });
  assert.match(err.message, /tmux new-session failed/);
  assert.deepStrictEqual(leftovers(roots.codex), []);
});
