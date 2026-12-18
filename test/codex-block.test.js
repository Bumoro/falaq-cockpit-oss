const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function freshCodex(root) {
  process.env.CK_CODEX_DIR = root;
  delete require.cache[require.resolve('../codex.js')];
  return require('../codex.js');
}

function writeRollout(root, date, name, records) {
  const dir = path.join(root, ...date.split('-'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${name}.jsonl`);
  fs.writeFileSync(file, records.map(record =>
    typeof record === 'string' ? record : JSON.stringify(record)
  ).join('\n') + '\n');
  return file;
}

function count(timestamp, total) {
  return {
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: { total_tokens: 999 },
      },
    },
  };
}

test('blockUsage subtracts the last cumulative value strictly before start from the last at end', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-'));
  const codex = freshCodex(root);
  writeRollout(root, '2026-07-23', 'one', [
    count('2026-07-23T09:59:59.000Z', 100),
    count('2026-07-23T10:00:00.000Z', 125),
    count('2026-07-23T12:00:00.000Z', 400),
    count('2026-07-23T15:00:00.000Z', 650),
    count('2026-07-23T15:00:01.000Z', 900),
  ]);

  assert.deepEqual(await codex.blockUsage(
    '2026-07-23T10:00:00.000Z',
    '2026-07-23T15:00:00.000Z',
  ), {
    totalTokens: 550,
    startTime: '2026-07-23T10:00:00.000Z',
    endTime: '2026-07-23T15:00:00.000Z',
    source: 'codex-rollouts',
  });
});

test('blockUsage sums rollouts across midnight and clamps a reset cumulative counter to zero', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-midnight-'));
  const codex = freshCodex(root);
  writeRollout(root, '2026-07-22', 'yesterday', [
    count('2026-07-22T21:59:00.000Z', 1000),
    count('2026-07-22T23:59:00.000Z', 1400),
    count('2026-07-23T02:00:00.000Z', 1700),
  ]);
  writeRollout(root, '2026-07-23', 'today', [
    count('2026-07-23T00:30:00.000Z', 75),
    count('2026-07-23T01:30:00.000Z', 225),
  ]);
  writeRollout(root, '2026-07-23', 'reset', [
    count('2026-07-22T21:00:00.000Z', 900),
    count('2026-07-23T01:00:00.000Z', 100),
  ]);

  const usage = await codex.blockUsage('2026-07-22T22:00:00.000Z', '2026-07-23T02:00:00.000Z');
  assert.equal(usage.totalTokens, 700 + 225 + 0);
});

test('blockUsage skips malformed telemetry and returns null when no valid totals exist', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-bad-'));
  const codex = freshCodex(root);
  writeRollout(root, '2026-07-23', 'bad', [
    '{broken',
    { timestamp: 'not-a-time', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 10 } } } },
    count('2026-07-23T12:00:00.000Z', '10'),
    { timestamp: '2026-07-23T12:30:00.000Z', type: 'event_msg', payload: { type: 'other' } },
  ]);
  assert.equal(await codex.blockUsage('2026-07-23T10:00:00.000Z', '2026-07-23T15:00:00.000Z'), null);
  assert.equal(await codex.blockUsage('bad', '2026-07-23T15:00:00.000Z'), null);
});

test('usage refresh derives codexBlock from rollouts while preserving Claude ccusage block', (t, done) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-codex-block-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-codex-rollouts-'));
  const stub = path.join(state, 'ccusage.sh');
  fs.writeFileSync(stub, `#!/bin/bash
if [ "$1" = "blocks" ]; then
  echo '{"blocks":[{"isActive":true,"totalTokens":9999,"costUSD":7,"startTime":"2026-07-23T10:00:00.000Z","endTime":"2026-07-23T15:00:00.000Z"}]}'
elif [ "$1" = "claude" ]; then
  echo '{"weekly":[]}'
else
  echo '{"weekly":[]}'
fi
`);
  fs.chmodSync(stub, 0o755);
  writeRollout(root, '2026-07-23', 'refresh', [
    count('2026-07-23T09:00:00.000Z', 200),
    count('2026-07-23T14:00:00.000Z', 725),
  ]);
  process.env.COCKPIT_DIR = state;
  process.env.CK_CODEX_DIR = root;
  process.env.CK_CCUSAGE_CMD = stub;
  process.env.CK_PLAN_USAGE_FILE = path.join(state, 'missing-plan.json');
  delete require.cache[require.resolve('../codex.js')];
  delete require.cache[require.resolve('../usage.js')];
  const usage = require('../usage.js');

  usage.refresh((res) => {
    assert.equal(res.claudeBlock.totalTokens, 9999);
    assert.equal(res.claudeBlock.costUSD, 7);
    assert.deepEqual(res.codexBlock, {
      totalTokens: 525,
      startTime: '2026-07-23T10:00:00.000Z',
      endTime: '2026-07-23T15:00:00.000Z',
      source: 'codex-rollouts',
    });
    assert.equal('costUSD' in res.codexBlock, false, 'rollouts do not invent a dollar cost');
    done();
  });
});

test('a rollout whose telemetry all predates the window yields null, not a zero block', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-'));
  const codex = freshCodex(root);
  writeRollout(root, '2026-07-23', 'stale', [
    count('2026-07-23T06:00:00.000Z', 300),
    count('2026-07-23T08:30:00.000Z', 500),
  ]);
  assert.equal(await codex.blockUsage('2026-07-23T10:00:00.000Z', '2026-07-23T15:00:00.000Z', { root }), null);
});

test('a session started the previous day is found via the one-day lookback dir', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-'));
  const codex = freshCodex(root);
  // Rollout file lives in its session-start date dir (07-22) but emits inside the 07-23 window.
  writeRollout(root, '2026-07-22', 'longlived', [
    count('2026-07-22T20:00:00.000Z', 1000),
    count('2026-07-23T11:00:00.000Z', 1600),
  ]);
  const res = await codex.blockUsage('2026-07-23T10:00:00.000Z', '2026-07-23T15:00:00.000Z', { root });
  assert.equal(res.totalTokens, 600);
});

// The pre-cache implementation: whole-file read, every line parsed. Golden for the cached readers.
function referenceTokens(file, startMs, endMs) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  let before = 0, beforeAt = -Infinity, throughEnd = null, throughEndAt = -Infinity, saw = false;
  for (const line of raw.split('\n')) {
    let o; try { o = JSON.parse(line); } catch (e) { continue; }
    const p = o && o.payload, total = p && p.type === 'token_count' && p.info && p.info.total_token_usage && p.info.total_token_usage.total_tokens;
    const at = Date.parse(o && o.timestamp);
    if (!Number.isFinite(total) || total < 0 || !Number.isFinite(at) || at > endMs) continue;
    if (at >= throughEndAt) { throughEnd = total; throughEndAt = at; }
    if (at < startMs && at >= beforeAt) { before = total; beforeAt = at; } else if (at >= startMs) saw = true;
  }
  return throughEnd === null || !saw ? null : Math.max(0, throughEnd - before);
}

test('cached odometer reads match a whole-file parse through appends, partial lines, shrink and replacement', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-cache-'));
  const codex = freshCodex(root);
  const start = Date.parse('2026-07-23T10:00:00.000Z'), end = Date.parse('2026-07-23T15:00:00.000Z');
  const file = writeRollout(root, '2026-07-23', 'grow', [count('2026-07-23T09:00:00.000Z', 50), 'not json', count('2026-07-23T11:00:00.000Z', 80)]);
  const check = async label => {
    const expected = referenceTokens(file, start, end);
    const usage = await codex.blockUsage(start, end);
    assert.equal(usage === null ? null : usage.totalTokens, expected, label);
  };
  await check('initial');
  fs.appendFileSync(file, JSON.stringify(count('2026-07-23T12:00:00.000Z', 300)));
  await check('unterminated last line');
  fs.appendFileSync(file, '\n' + JSON.stringify(count('2026-07-23T14:00:00.000Z', 420)) + '\n');
  await check('appended');
  fs.writeFileSync(file, JSON.stringify(count('2026-07-23T13:00:00.000Z', 7)) + '\n');
  await check('shrunk');
  const other = path.join(root, 'other.jsonl');
  fs.writeFileSync(other, [count('2026-07-23T11:00:00.000Z', 10), count('2026-07-23T12:00:00.000Z', 1000), count('2026-07-23T13:00:00.000Z', 99999)].map(r => JSON.stringify(r)).join('\n') + '\n');
  fs.renameSync(other, file);
  await check('replaced');
});

test('odometer reads touch only appended bytes, in bounded chunks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-block-incr-'));
  const codex = freshCodex(root);
  const start = Date.parse('2026-07-23T10:00:00.000Z'), end = Date.parse('2026-07-23T15:00:00.000Z');
  const filler = { timestamp: '2026-07-23T11:00:00.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'x'.repeat(4000) } };
  writeRollout(root, '2026-07-23', 'big', [count('2026-07-23T10:30:00.000Z', 10), ...Array(700).fill(filler), count('2026-07-23T14:30:00.000Z', 510)]);
  const reads = [];
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args), original = handle.read.bind(handle);
    handle.read = (buffer, offset, length, position) => { reads.push(length); return original(buffer, offset, length, position); };
    return handle;
  });
  assert.equal((await codex.blockUsage(start, end)).totalTokens, 510);
  assert.ok(reads.length >= 3 && reads.every(length => length <= 1024 * 1024), 'a 2.8 MB rollout is read in 1 MB chunks');
  reads.length = 0;
  assert.equal((await codex.blockUsage(start, end)).totalTokens, 510);
  assert.deepEqual(reads, [], 'an unchanged rollout is not re-read');
});
