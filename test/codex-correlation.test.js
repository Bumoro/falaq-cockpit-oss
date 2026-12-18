'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const rollout = require('../codex-rollout');
const codex = require('../codex');

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-correlation-'));
  const previous = process.env.CK_CODEX_DIR;
  process.env.CK_CODEX_DIR = base;
  rollout.clearCache();
  t.after(() => {
    rollout.clearCache();
    if (previous === undefined) delete process.env.CK_CODEX_DIR;
    else process.env.CK_CODEX_DIR = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const cwd = path.join(base, 'managed-run');
  const chat = { provider: 'codex', cwd };
  const write = (id, extra = {}, root = base) => {
    const dir = path.join(root, 'sessions/2026/10/11');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'rollout-' + id + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd, ...extra } }) + '\n');
    return file;
  };
  return { base, chat, write };
}
const spawn = { subagent: { thread_spawn: { parent_thread_id: 'parent' } } };

test('correlation excludes spawned threads before root uniqueness, including large metadata', t => {
  const f = setup(t);
  const parent = f.write('parent', { source: 'cli' });
  f.write('child', { source: spawn });
  const largeChild = f.write('large-child', { source: spawn, base_instructions: { text: 'x'.repeat(50000) } });
  assert.deepEqual(codex.readMeta(largeChild).source, spawn);
  assert.equal(rollout.correlatedRollout(f.chat), parent);
  f.write('second-root', { source: 'cli' });
  rollout.clearCache();
  assert.equal(rollout.correlatedRollout(f.chat), null);
});

test('a spawned rollout alone never becomes the chat transcript', t => {
  const f = setup(t);
  f.write('child', { source: spawn });
  assert.equal(rollout.correlatedRollout(f.chat), null);
});

test('truncated metadata fails closed when source follows large instructions', t => {
  const f = setup(t);
  f.write('parent', { source: 'cli' });
  f.write('unknown', { base_instructions: { text: 'x'.repeat(50000) }, source: spawn });
  assert.equal(rollout.correlatedRollout(f.chat), null);
});

test('source-looking instruction text cannot impersonate metadata', t => {
  const f = setup(t);
  const parent = f.write('parent', { source: 'cli', base_instructions: { text: JSON.stringify({ source: spawn }) + 'x'.repeat(50000) } });
  assert.equal(rollout.correlatedRollout(f.chat), parent);
});

test('correlation shares scans for two seconds, refreshes ambiguity, and isolates roots', t => {
  const f = setup(t);
  const parent = f.write('parent', { source: 'cli' });
  const realScan = codex.activeTasks, realNow = Date.now;
  let scans = 0, now = realNow();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(codex, 'activeTasks', opts => {
    scans++;
    assert.equal(opts.freshMs, Infinity);
    assert.equal(opts.lightweight, true);
    return realScan(opts);
  });
  assert.equal(rollout.correlatedRollout(f.chat), parent);
  assert.equal(rollout.correlatedRollout({ ...f.chat, cwd: '/other-run' }), null);
  assert.equal(rollout.correlatedRollout(f.chat), parent);
  assert.equal(scans, 1);
  f.write('second-root', { source: 'cli' });
  now += 1999;
  assert.equal(rollout.correlatedRollout(f.chat), parent);
  assert.equal(scans, 1);
  now++;
  assert.equal(rollout.correlatedRollout(f.chat), null);
  assert.equal(scans, 2);
  const otherRoot = path.join(f.base, 'other');
  const other = f.write('other', { source: 'cli' }, otherRoot);
  process.env.CK_CODEX_DIR = otherRoot;
  assert.equal(rollout.correlatedRollout(f.chat), other);
  assert.equal(scans, 3);
  process.env.CK_CODEX_DIR = f.base;
  assert.equal(rollout.correlatedRollout(f.chat), null);
  assert.equal(scans, 3);
  rollout.clearCache();
  assert.equal(rollout.correlatedRollout(f.chat), null);
  assert.equal(scans, 4);
});
