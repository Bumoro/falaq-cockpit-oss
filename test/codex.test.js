const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckcodex-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ckstate-'));
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ clientMap: { 'feature-a': 'Example-App' } }));
  process.env.CK_CODEX_DIR = root;
  process.env.COCKPIT_DIR = state;
  delete require.cache[require.resolve('../codex.js')];
  return { codex: require('../codex.js'), root, state };
}
function writeRollout(root, y, m, d, name, meta, mtimeMs, records = [{ type: 'event' }]) {
  const dir = path.join(root, y, m, d);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  const lines = [{ timestamp: 't', type: 'session_meta', payload: meta }, ...records];
  fs.writeFileSync(f, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
  if (mtimeMs) fs.utimesSync(f, new Date(mtimeMs), new Date(mtimeMs));
  return f;
}

test('activeTasks lists a fresh rollout with meta + resolved client, sorted newest first', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-fresh-1.jsonl',
    { id: 'cx-1', cwd: '/Users/o/example-app-wt/feature-a', originator: 'Claude Code' }, now - 30 * 1000);
  writeRollout(root, '2026', '07', '08', 'rollout-fresh-2.jsonl',
    { id: 'cx-2', cwd: '/Users/o/other', originator: 'Claude Code' }, now - 90 * 1000);
  const tasks = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, 'cx-1', 'newest (most recently written) first');
  assert.equal(tasks[0].client, 'Example-App', 'cwd mapped to client via config.json');
  assert.equal(tasks[1].id, 'cx-2');
});

test('activeTasks exposes Codex prompts and files from completed apply_patch calls', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-insights.jsonl',
    { id: 'cx-insights', cwd: '/Users/o/repo', originator: 'Codex' }, now - 1000, [
      { type: 'event_msg', payload: { type: 'user_message', message: 'Fix duplicate cockpit sessions' } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'apply_patch', arguments: JSON.stringify({ patch: '*** Update File: /Users/o/repo/src/a.js\n' }) } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'Done!' } },
    ]);
  const [task] = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.deepEqual(task.prompts, ['Fix duplicate cockpit sessions']);
  assert.equal(task.lastPrompt, 'Fix duplicate cockpit sessions');
  assert.deepEqual(task.touchedFiles, ['/Users/o/repo/src/a.js']);
  assert.match(task.rolloutPath, /rollout-insights\.jsonl$/);
});

test('activeTasks ignores stale rollouts (past the freshness window)', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-stale.jsonl',
    { id: 'old', cwd: '/x', originator: 'Claude Code' }, now - 40 * 60 * 1000); // 40 min old
  const tasks = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.equal(tasks.length, 0, 'a 40-min-old rollout is not an active task');
});

test('activeTasks skips a fresh rollout with no session_meta, and falls back to cwd basename for client', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  const dir = path.join(root, '2026', '07', '08'); fs.mkdirSync(dir, { recursive: true });
  const bad = path.join(dir, 'rollout-bad.jsonl');
  fs.writeFileSync(bad, '{"type":"event","payload":{}}\n'); fs.utimesSync(bad, new Date(now - 1000), new Date(now - 1000));
  writeRollout(root, '2026', '07', '08', 'rollout-good.jsonl',
    { id: 'g', cwd: '/Users/o/some-repo', originator: 'Claude Code' }, now - 2000); // unmapped cwd
  const tasks = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.equal(tasks.length, 1, 'the malformed (no session_meta) rollout is skipped');
  assert.equal(tasks[0].id, 'g');
  assert.equal(tasks[0].client, 'some-repo', 'an unmapped cwd resolves to its basename');
});

test('activeTasks parses a real-shaped meta line whose base_instructions overflows the read buffer', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  const dir = path.join(root, '2026', '07', '08'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'rollout-big.jsonl');
  // a REAL rollout embeds the whole system prompt here — bigger than the read buffer
  const huge = 'system prompt '.repeat(4000); // ~56 KB
  const line = JSON.stringify({ timestamp: 't', type: 'session_meta', payload: {
    id: 'cx-big', cwd: '/Users/o/feature-a', originator: 'Codex Desktop',
    cli_version: '0.140.0', base_instructions: { text: huge },
  } });
  fs.writeFileSync(f, line + '\n{"type":"event"}\n');
  fs.utimesSync(f, new Date(now - 1000), new Date(now - 1000));
  const tasks = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.equal(tasks.length, 1, 'the oversized meta line is still parsed, not dropped');
  assert.equal(tasks[0].id, 'cx-big');
  assert.equal(tasks[0].client, 'Example-App', 'cwd still resolves despite the overflow');
  assert.equal(tasks[0].originator, 'Codex Desktop');
});

test('readMeta ignores session_meta on a LATER line — only the first record defines a task', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  const dir = path.join(root, '2026', '07', '08'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'rollout-weird.jsonl');
  // first line is NOT session_meta (an event with its own id/cwd); a LATER line IS session_meta —
  // the fallback must anchor to line 1 and not mine ids from anywhere in the buffer.
  fs.writeFileSync(f,
    '{"type":"event","payload":{"id":"evt-1","cwd":"/x"}}\n' +
    '{"type":"session_meta","payload":{"id":"cx-late","cwd":"/Users/o/feature-a","originator":"x"}}\n');
  fs.utimesSync(f, new Date(now - 1000), new Date(now - 1000));
  const tasks = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.equal(tasks.length, 0, 'a non-meta first line is not a task, even if a later line is session_meta');
});

test('activeTasks tolerates a missing/empty codex dir', () => {
  const { codex } = setup();
  process.env.CK_CODEX_DIR = path.join(os.tmpdir(), 'does-not-exist-' + Math.round(1e6 * 0.5));
  assert.deepEqual(codex.activeTasks({ now: 1783520000000 }), []);
});

test('activeTasks gets context from the last token_count current occupancy, never the lifetime sum', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-context.jsonl',
    { id: 'cx-context', cwd: '/Users/o/other', originator: 'Codex CLI' }, now - 1000, [
      { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { total_tokens: 900000 },
        last_token_usage: { total_tokens: 12920 },
        model_context_window: 258400,
      } } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { total_tokens: 1200000 },
        last_token_usage: { total_tokens: 64600 },
        model_context_window: 258400,
      } } },
    ]);

  const [task] = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.deepEqual(task.context, {
    tokens: 64600,
    limit: 258400,
    pct: 0.25,
    model: 'gpt-5.6-sol',
  });
  assert.ok(task.context.pct < 1, 'the lifetime total would incorrectly exceed 100%');
});

test('activeTasks returns null context for missing or malformed token_count telemetry', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-no-count.jsonl',
    { id: 'cx-none', cwd: '/x', originator: 'Codex CLI' }, now - 1000);
  writeRollout(root, '2026', '07', '08', 'rollout-bad-count.jsonl',
    { id: 'cx-bad', cwd: '/y', originator: 'Codex CLI' }, now - 2000, [
      { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { total_tokens: 800000 },
        last_token_usage: { total_tokens: 'not-a-number' },
        model_context_window: 258400,
      } } },
    ]);

  const byId = Object.fromEntries(codex.activeTasks({ now, freshMs: 3 * 60 * 1000 }).map(x => [x.id, x]));
  assert.equal(byId['cx-none'].context, null);
  assert.equal(byId['cx-bad'].context, null);
});

test('activeTasks skips a malformed newest token_count and uses the most recent valid event', () => {
  const { codex, root } = setup();
  const now = 1783520000000;
  writeRollout(root, '2026', '07', '08', 'rollout-malformed-newest.jsonl',
    { id: 'cx-fallback', cwd: '/x', originator: 'Codex CLI' }, now - 1000, [
      { type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { total_tokens: 25840 },
        model_context_window: 258400,
      } } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: null,
        model_context_window: 258400,
      } } },
    ]);

  const [task] = codex.activeTasks({ now, freshMs: 3 * 60 * 1000 });
  assert.deepEqual(task.context, {
    tokens: 25840,
    limit: 258400,
    pct: 0.1,
    model: 'gpt-5.6-sol',
  });
});

test('the correlation scan re-reads a rollout header only when its size or mtime changes', t => {
  const { codex, root } = setup();
  const now = 1783520000000;
  const files = [1, 2, 3].map(n => writeRollout(root, '2026', '07', '08', `rollout-meta-${n}.jsonl`,
    { id: 'cx-' + n, cwd: '/Users/o/run-' + n, originator: 'codex_cli_rs' }, now - n * 3600e3));
  const opened = [], openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => { opened.push(file); return openSync(file, ...rest); });
  const scan = () => codex.activeTasks({ now, freshMs: Infinity, lightweight: true }).map(task => [task.id, task.cwd]);
  const first = scan();
  assert.deepEqual(first.sort(), [['cx-1', '/Users/o/run-1'], ['cx-2', '/Users/o/run-2'], ['cx-3', '/Users/o/run-3']]);
  assert.equal(opened.length, 3);
  opened.length = 0;
  assert.deepEqual(scan().sort(), first, 'unchanged rollouts give the same result');
  assert.deepEqual(opened, [], 'and are not re-read');
  fs.appendFileSync(files[1], JSON.stringify({ type: 'event' }) + '\n');
  scan();
  assert.deepEqual(opened, [files[1]], 'a grown rollout is re-read');
  opened.length = 0;
  fs.writeFileSync(files[2], fs.readFileSync(files[2], 'utf8').replace('run-3', 'run-9'));
  fs.utimesSync(files[2], new Date(now), new Date(now));
  assert.deepEqual(scan().find(task => task[0] === 'cx-3'), ['cx-3', '/Users/o/run-9'], 'a rewritten header with a new mtime is re-read');
  assert.deepEqual(opened, [files[2]]);
});

test('worker insights and context are re-read only when a rollout changes', t => {
  const { codex, root } = setup();
  const now = 1783520000000;
  const file = writeRollout(root, '2026', '07', '08', 'rollout-insights.jsonl', { id: 'cx-i', cwd: '/Users/o/run-i', originator: 'codex_cli_rs' }, now - 1000, [
    { type: 'event_msg', payload: { type: 'user_message', message: 'first prompt' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 100 }, model_context_window: 1000 } } },
  ]);
  const view = () => codex.activeTasks({ now, freshMs: 60000 }).map(task => ({ prompts: task.prompts, context: task.context }));
  const first = view();
  const reads = [], readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (target, ...rest) => { reads.push(target); return readFileSync(target, ...rest); });
  assert.deepEqual(view(), first, 'an unchanged rollout gives the same insights and context');
  assert.deepEqual(reads.filter(target => target === file), [], 'without re-reading it');
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'second prompt' } }) + '\n');
  fs.utimesSync(file, new Date(now - 500), new Date(now - 500));
  assert.deepEqual(view()[0].prompts, ['first prompt', 'second prompt'], 'a grown rollout is re-read');
});
