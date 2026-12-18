'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const chats = require('../chats.js');
const values = {
  home: '/Users/o',
  mirror: '/Users/o/.claude/agent-dashboard',
  cockpit: '/Users/o/falaq-cockpit',
  worktree: '/Users/o/.cockpit-dispatch/wt-t1',
};

test('generated dispatch profile has the exact security-critical deny and scoped allow surface', () => {
  const prof = chats.buildDispatchProfile(values);
  const deny = new Set(prof.permissions.deny);
  for (const rule of chats.evidenceDenyRules(values.mirror)) assert.ok(deny.has(rule));
  ['Bash(git push:*)', 'Bash(gh pr merge:*)', 'Bash(gh api:*)', 'Bash(vercel:*)',
    'Bash(sudo:*)', 'Bash(curl:*)', 'Bash(git diff:*)'].forEach(rule => assert.ok(deny.has(rule), 'must deny ' + rule));
  // Edit(...) only — Write(path)/NotebookEdit(path) are never matched by the file permission checks
  // and just emit startup warnings; Edit(path) covers every file-editing tool.
  assert.ok(prof.permissions.allow.includes('Edit(//Users/o/.cockpit-dispatch/wt-t1/**)'));
  assert.deepStrictEqual(
    [...prof.permissions.deny, ...prof.permissions.allow].filter(r => /^(Write|NotebookEdit|Glob|Grep)\s*\(/.test(r)),
    [], 'dispatch profile must carry no inert rule forms');
  assert.ok(prof.permissions.allow.includes('Bash(gh pr create:*)'));
  assert.ok(!prof.permissions.allow.includes('Write'));
  assert.ok(!prof.permissions.allow.includes('Edit'));
  assert.ok(!prof.permissions.allow.includes('Bash(*)'));
  assert.ok(!prof.permissions.allow.includes('Bash(git:*)'), 'no broad git allow (would let git -C push bypass the git-push deny)');
  assert.ok(prof.permissions.allow.includes('Bash(git commit:*)'), 'specific safe git subcommands are allowed instead');
  assert.strictEqual(prof.permissions.defaultMode, 'default');
  assert.ok(!/__.*__/.test(JSON.stringify(prof)), 'all four placeholders must resolve');
});

test('glob/JSON metacharacters in a substituted worktree path fail closed', () => {
  assert.throws(() => chats.buildDispatchProfile({ ...values, worktree: '/x/wt-{a,b}' }), /unsafe|metacharacter/i);
});

test('template missing a required deny rule fails closed', (t) => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.dispatch-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = fs.readFileSync(path.join(__dirname, '..', 'dispatch-profile.json.template'), 'utf8');
  fs.writeFileSync(path.join(dir, 'dispatch-profile.json.template'), source.replace('"Bash(git push:*)", ', ''));
  const saved = process.env.COCKPIT_DIR;
  process.env.COCKPIT_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.COCKPIT_DIR; else process.env.COCKPIT_DIR = saved; });
  assert.throws(() => chats.buildDispatchProfile(values), /validation|invalid/i);
});

test('unknown permission profile fails closed instead of launching as dev', (t, done) => {
  chats.createChat({ profile: 'bogus' }, (err) => {
    assert.ok(err);
    assert.strictEqual(err.message, 'unknown permission profile');
    done();
  });
});

test('session evidence floor covers Edit/Write and Bash for resolved state roots', () => {
  const rules = chats.evidenceDenyRules('/tmp/cockpit-state');
  assert.ok(rules.includes('Edit(//tmp/cockpit-state/sessions/**)'));
  assert.ok(rules.includes('Bash(*/tmp/cockpit-state/sessions*)'));
  assert.throws(() => chats.evidenceDenyRules('/tmp/unsafe*'), /unsafe/);
});

test('automation first prompts that would enter bash mode are refused before tmux or any file', (t, done) => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.dispatch-bang-'));
  const log = path.join(dir, 'tmux.log'), stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
  const saved = { dir: process.env.COCKPIT_DIR, tmux: process.env.CK_TMUX_BIN };
  process.env.COCKPIT_DIR = dir; process.env.CK_TMUX_BIN = stub;
  t.after(() => {
    for (const [key, value] of [['COCKPIT_DIR', saved.dir], ['CK_TMUX_BIN', saved.tmux]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cases = [
    { profile: 'dispatch', cwd: dir, repo: 'Bumoro/x', branch: 'b', prompt: '!touch /tmp/ck-bang-probe' },
    { profile: 'nondev', createdBy: { scope: 'peer', id: 'p' }, prompt: 'fix the bug\n!rm x' },
    { createdBy: { scope: 'hermes', id: 'h' }, namePrefix: 'ck-h-', prompt: '/compact' },
  ];
  let left = cases.length;
  for (const opts of cases) chats.createChat(opts, err => {
    assert.ok(err && err.status === 400, JSON.stringify(opts));
    if (--left) return;
    assert.ok(!fs.existsSync(log), 'tmux is never invoked');
    assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f !== 'tmux'), [], 'no profile, workspace or registry file');
    done();
  });
});
