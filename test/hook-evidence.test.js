const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { appendEvidence, readEvidence, evidencePath } = require('../hook-evidence');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'sessions', 'one.json') };
}
const pre = (id, input = { command: 'echo hello' }) => ({ hook_event_name: 'PreToolUse', tool_use_id: id, tool_name: 'Bash', tool_input: input });
test('hook evidence is append-only, canonical and one unmatched call is required', t => {
  const { file } = fixture(t);
  assert.equal(readEvidence(file).present, false);
  appendEvidence(file, pre('first', { timeout: 10, command: 'echo hello' }), 1);
  const raw = fs.readFileSync(evidencePath(file), 'utf8');
  const record = JSON.parse(raw);
  assert.deepEqual(record.input, { command: 'echo hello' });
  assert.equal(record.input.timeout, undefined);
  assert.match(record.inputHash, /^[a-f0-9]{64}$/);
  assert.equal(readEvidence(file).pending.id, 'first');
  appendEvidence(file, pre('second'), 2);
  assert.equal(readEvidence(file).pending, null);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'first' }, 3);
  assert.equal(readEvidence(file).pending.id, 'second');
  assert.ok(fs.readFileSync(evidencePath(file), 'utf8').startsWith(raw));
  appendEvidence(file, { hook_event_name: 'PostToolUseFailure', tool_use_id: 'second' }, 4);
  assert.equal(readEvidence(file).pending, null);
  assert.equal(readEvidence(file).present, true);
});
test('matching append is not dropped by PostToolUse activity throttle', t => {
  const { file, dir } = fixture(t);
  const hook = payload => execFileSync(process.execPath, [path.join(__dirname, '../session-hook.js')], {
    input: JSON.stringify({ session_id: 'one', ...payload }), env: { ...process.env, COCKPIT_DIR: dir },
  });
  hook(pre('one'));
  fs.writeFileSync(file, JSON.stringify({ state: 'running', lastTool: 'Bash', lastActivityAt: Date.now() }));
  hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'one' });
  assert.equal(readEvidence(file).pending, null);
  assert.equal(fs.readFileSync(evidencePath(file), 'utf8').trim().split('\n').length, 2);
  hook(pre('two'));
  hook({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_use_id: 'two' });
  assert.equal(readEvidence(file).pending, null);
});
test('corrupt, duplicate and oversized evidence fail closed without falling back', t => {
  const { file } = fixture(t);
  appendEvidence(file, pre('same'));
  appendEvidence(file, pre('same'));
  assert.equal(readEvidence(file).pending, null);
  fs.appendFileSync(evidencePath(file), '{bad\n');
  assert.equal(readEvidence(file).pending, null);
  assert.equal(readEvidence(file).present, true);
  const other = file.replace('one.json', 'two.json');
  appendEvidence(other, pre('large', { command: 'x'.repeat(200000) }));
  assert.equal(readEvidence(other).pending, null);
  assert.equal(readEvidence(other).present, true);
});
test('retained candidates stay bounded without discarding old unmatched ambiguity', t => {
  const { file } = fixture(t);
  appendEvidence(file, pre('old'));
  for (let i = 0; i < 25; i++) {
    appendEvidence(file, pre(String(i)));
    appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: String(i) });
  }
  appendEvidence(file, pre('current'));
  assert.equal(readEvidence(file).pending, null);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'old' });
  assert.equal(readEvidence(file).pending.id, 'current');
});

test('large hook logs bind current calls without hiding older unmatched calls', t => {
  const { file } = fixture(t);
  appendEvidence(file, pre('older'));
  for (let i = 0; i < 50; i++) {
    appendEvidence(file, pre('completed-' + i, { command: 'echo ' + 'x'.repeat(50000) }));
    appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'completed-' + i });
  }
  assert.ok(fs.statSync(evidencePath(file)).size <= 256 * 1024);
  appendEvidence(file, pre('newer'));
  const result = readEvidence(file);
  assert.equal(result.present, true);
  assert.equal(result.pending, null);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'older' });
  assert.equal(readEvidence(file).pending.id, 'newer');
});

for (const event of ['UserPromptSubmit', 'Stop', 'SessionStart']) test(event + ' retires denied or interrupted calls append-only', t => {
  const { file } = fixture(t);
  appendEvidence(file, pre('denied'));
  const before = fs.readFileSync(evidencePath(file), 'utf8');
  appendEvidence(file, { hook_event_name: event });
  assert.ok(fs.readFileSync(evidencePath(file), 'utf8').startsWith(before));
  appendEvidence(file, pre('next'));
  assert.equal(readEvidence(file).pending.id, 'next');
});
test('post-only journal is absent, even after compaction', t => {
  const { file } = fixture(t);
  for (let i = 0; i < 1800; i++) appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'completed-' + i + '-'.repeat(150) });
  assert.equal(readEvidence(file).present, false);
  appendEvidence(file, pre('first'));
  appendEvidence(file, { hook_event_name: 'Stop' });
  assert.equal(readEvidence(file).present, true);
});
test('Write and Edit bodies and unexpected input keys never land on disk', t => {
  const { file } = fixture(t);
  for (const [name, input] of [
    ['Write', { file_path: '/tmp/a', content: 'PRIVATE_WRITE_SECRET' }],
    ['Edit', { file_path: '/tmp/a', old_string: 'PRIVATE_OLD_SECRET', new_string: 'PRIVATE_NEW_SECRET' }],
    ['Bash', { command: 'echo safe', unknown: 'PRIVATE_UNKNOWN_SECRET' }],
  ]) appendEvidence(file, { ...pre(name, input), tool_name: name });
  const raw = fs.readFileSync(evidencePath(file), 'utf8');
  assert.doesNotMatch(raw, /PRIVATE_|old_string|new_string|content|unknown/);
  assert.deepEqual(JSON.parse(raw.split('\n')[0]).input, { file_path: '/tmp/a' });
  assert.equal(fs.statSync(evidencePath(file)).mode & 0o777, 0o600);
});
test('overflow recovers after completions and retires; Agent and Task never count', t => {
  const { file } = fixture(t);
  for (const name of ['Agent', 'Task']) appendEvidence(file, { ...pre(name), tool_name: name });
  appendEvidence(file, pre('current'));
  assert.equal(readEvidence(file).pending.id, 'current');
  for (let i = 0; i < 30; i++) appendEvidence(file, pre('overflow-' + i));
  assert.equal(readEvidence(file).pending, null);
  for (let i = 0; i < 30; i++) appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'overflow-' + i });
  assert.equal(readEvidence(file).pending.id, 'current');
  for (let i = 0; i < 30; i++) appendEvidence(file, pre('again-' + i));
  appendEvidence(file, { hook_event_name: 'Stop' });
  appendEvidence(file, pre('next'));
  assert.equal(readEvidence(file).pending.id, 'next');
});
for (const rejected of [false, true]) test(`transcript ${rejected ? 'rejection' : 'result'} stays matched after tail eviction and compaction`, t => {
  const { file, dir } = fixture(t);
  const prior = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.CK_PROJECTS_DIR; else process.env.CK_PROJECTS_DIR = prior; });
  const transcript = path.join(dir, 'transcript.jsonl');
  appendEvidence(file, pre('rejected'));
  appendEvidence(file, pre('next'));
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'rejected', is_error: rejected, content: rejected ? 'User rejected tool use' : 'done' }] } }) + '\n');
  const before = fs.readFileSync(evidencePath(file), 'utf8');
  assert.equal(readEvidence(file, transcript).pending.id, 'next');
  const after = fs.readFileSync(evidencePath(file), 'utf8');
  assert.ok(after.startsWith(before));
  assert.deepEqual(JSON.parse(after.slice(before.length)).tool_use_id, 'rejected');
  assert.equal(JSON.parse(after.slice(before.length)).matched, true);
  readEvidence(file, transcript);
  assert.equal(fs.readFileSync(evidencePath(file), 'utf8'), after, 'repeated reads do not duplicate match markers');
  // The result really leaves the 4 MB read window, with no lifecycle hook to
  // retire it. A subsequent dialog must still have exactly one pending call.
  fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(4 * 1024 * 1024) } }) + '\n');
  assert.equal(readEvidence(file, transcript).pending.id, 'next');
  for (let i = 0; i < 8; i++) {
    appendEvidence(file, pre('completed-' + i, { command: 'echo ' + 'x'.repeat(50000) }));
    appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'completed-' + i });
  }
  assert.ok(fs.statSync(evidencePath(file)).size <= 256 * 1024);
  const pending = readEvidence(file, transcript).pending;
  assert.equal(pending.id, 'next');
  const { parsePrompt, promptId } = require('../prompt-reader');
  const dialog = parsePrompt(['──────────', 'Bash command', 'echo hello', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '──────────'].join('\n'));
  assert.match(promptId(Object.assign(dialog, { provider: 'claude', toolUse: pending })), /^[a-f0-9]{16}$/);
});
test('PreToolUse writes evidence without session snapshot, config or tmux work', t => {
  const { file, dir } = fixture(t);
  execFileSync(process.execPath, [path.join(__dirname, '../session-hook.js')], {
    input: JSON.stringify({ session_id: 'one', ...pre('fast') }),
    env: { ...process.env, COCKPIT_DIR: dir, TMUX_PANE: '%999', CK_TMUX_BIN: '/does-not-exist' },
  });
  assert.equal(fs.existsSync(file), false);
  assert.equal(readEvidence(file).pending.id, 'fast');
});
test('cleanup removes expired evidence together with session and orphan evidence', t => {
  const { file } = fixture(t);
  appendEvidence(file, pre('expired'));
  fs.writeFileSync(file, '{}');
  const old = new Date(Date.now() - 3 * 86400000);
  fs.utimesSync(file, old, old);
  fs.utimesSync(evidencePath(file), old, old);
  const orphan = file.replace('one.json', 'orphan.json');
  appendEvidence(orphan, pre('orphan'));
  fs.utimesSync(evidencePath(orphan), old, old);
  require('../session-completions').cleanupOld(path.dirname(file));
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(evidencePath(file)), false);
  assert.equal(fs.existsSync(evidencePath(orphan)), false);
});
test('compaction preserves retire semantics and a match appended before PreToolUse', t => {
  const { file } = fixture(t);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'raced' });
  appendEvidence(file, pre('denied'));
  appendEvidence(file, { hook_event_name: 'Stop' });
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'raced' });
  // Push the completion outside the recent tail, without compacting yet.
  for (let i = 0; i < 100; i++) appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'done-' + i });
  appendEvidence(file, pre('raced'));
  appendEvidence(file, pre('current'));
  // Cross the compaction threshold with completed calls while current remains.
  for (let i = 0; i < 8; i++) {
    appendEvidence(file, pre('large-' + i, { command: 'echo ' + 'x'.repeat(50000) }));
    appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'large-' + i });
  }
  assert.equal(readEvidence(file).pending.id, 'current');
  assert.ok(fs.statSync(evidencePath(file)).size <= 256 * 1024);
});

test('transcript matches under read lock contention stay in memory without waiting or uncertainty', t => {
  const { file, dir } = fixture(t);
  const prior = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.CK_PROJECTS_DIR; else process.env.CK_PROJECTS_DIR = prior; });
  appendEvidence(file, pre('completed'));
  appendEvidence(file, pre('pending'));
  const transcript = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'completed', content: 'done' }] } }) + '\n');
  const log = evidencePath(file), before = fs.readFileSync(log, 'utf8');
  const release = require('../session-completions').lockSession(log);
  try {
    const start = performance.now();
    assert.equal(readEvidence(file, transcript).pending.id, 'pending');
    assert.ok(performance.now() - start < 250, 'read must not wait for the two-second writer timeout');
    assert.equal(fs.existsSync(log + '.uncertain'), false);
    assert.equal(fs.readFileSync(log, 'utf8'), before);
  } finally { release(); }
  assert.equal(readEvidence(file, transcript).pending.id, 'pending');
  assert.notEqual(fs.readFileSync(log, 'utf8'), before, 'later read persists the match');
  assert.equal(readEvidence(file).pending.id, 'pending');
});

test('SessionStart retires unmatched evidence from the previous session in the same chat', t => {
  const { file, dir } = fixture(t);
  appendEvidence(file, pre('stale'));
  fs.writeFileSync(file, JSON.stringify({ sessionId: 'one', chatName: 'ck-test', lastActivityAt: 1 }));
  const other = path.join(dir, 'sessions', 'other.json');
  appendEvidence(other, pre('unrelated'));
  fs.writeFileSync(other, JSON.stringify({ sessionId: 'other', chatName: 'ck-other', lastActivityAt: 1 }));
  execFileSync(process.execPath, [path.join(__dirname, '../session-hook.js')], {
    input: JSON.stringify({ session_id: 'two', hook_event_name: 'SessionStart' }),
    env: { ...process.env, COCKPIT_DIR: dir, CK_CHAT: 'ck-test' },
  });
  assert.equal(readEvidence(file).pending, null);
  assert.equal(readEvidence(other).pending.id, 'unrelated');
});

test('timed-out first PreToolUse blocks transcript fallback without a journal', t => {
  const { file, dir } = fixture(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prior = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = dir;
  t.after(() => { if (prior === undefined) delete process.env.CK_PROJECTS_DIR; else process.env.CK_PROJECTS_DIR = prior; });
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'fallback', name: 'Bash', input: { command: 'echo hello' } },
  ] } }) + '\n');
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const context = require('node:vm').createContext({ require, hookEvidence: () => readEvidence(file, transcriptPath), transcriptMod: require('../transcript') });
  require('node:vm').runInContext(source.slice(source.indexOf('function pendingTool('), source.indexOf('function projectPending(')), context);
  const session = { provider: 'claude', transcriptPath };
  assert.equal(context.pendingTool(session).id, 'fallback');
  const before = readEvidence(file).version;
  const release = require('../session-completions').lockSession(evidencePath(file));
  try {
    assert.equal(appendEvidence(file, pre('blocked')), false);
    assert.equal(fs.existsSync(evidencePath(file)), false);
    assert.equal(fs.existsSync(evidencePath(file) + '.uncertain'), true);
    assert.equal(readEvidence(file).present, true);
    assert.equal(readEvidence(file).pending, null);
    assert.notEqual(readEvidence(file).version, before);
    assert.equal(context.pendingTool(session), null);
  } finally { release(); }
  appendEvidence(file, pre('later'));
  const marked = readEvidence(file).version;
  assert.equal(context.pendingTool(session), null);
  fs.unlinkSync(evidencePath(file) + '.uncertain');
  assert.notEqual(readEvidence(file).version, marked);
});

for (const failure of ['locked', 'broken']) test(`SessionStart survives a ${failure} predecessor`, t => {
  const { file, dir } = fixture(t);
  appendEvidence(file, pre('stale'));
  fs.writeFileSync(file, JSON.stringify({ sessionId: 'one', chatName: 'ck-test', lastActivityAt: 1 }));
  let release;
  if (failure === 'locked') release = require('../session-completions').lockSession(evidencePath(file));
  else { fs.unlinkSync(evidencePath(file)); fs.mkdirSync(evidencePath(file)); }
  try {
    execFileSync(process.execPath, [path.join(__dirname, '../session-hook.js')], {
      input: JSON.stringify({ session_id: 'two', hook_event_name: 'SessionStart' }),
      env: { ...process.env, COCKPIT_DIR: dir, CK_CHAT: 'ck-test' }, timeout: 1500,
    });
    const current = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', 'two.json'), 'utf8'));
    assert.equal(current.sessionId, 'two');
    assert.equal(current.state, 'running');
  } finally { release?.(); }
});

test('unsupported hooks retain private screen identity without authorizing tool-bound or Hermes approvals', t => {
  const { file } = fixture(t);
  const event = id => ({ hook_event_name: 'PreToolUse', tool_use_id: id,
    tool_name: 'mcp__example__inspect', tool_input: { secret: 'never-retain-this-input' } });
  appendEvidence(file, event('first'), 1);
  const first = readEvidence(file);
  assert.equal(first.pending, null);
  assert.equal(first.screenPending.id, 'first');
  assert.equal(first.screenPending.name, 'mcp__example__inspect');
  assert.match(first.screenPending.inputHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(first).includes('screenPending'), false);
  assert.equal(fs.readFileSync(evidencePath(file), 'utf8').includes('never-retain-this-input'), false);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'first' }, 2);
  appendEvidence(file, event('second'), 3);
  assert.equal(readEvidence(file).screenPending.id, 'second');
  assert.equal(readEvidence(file).pending, null);
  appendEvidence(file, event('ambiguous'), 4);
  assert.equal(readEvidence(file).screenPending, undefined);
});
