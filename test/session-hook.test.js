// ~/.claude/agent-dashboard/test/session-hook.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const HOOK = path.join(__dirname, '..', 'session-hook.js');
const stressMeasurements = [];

test('Hermes prompt cycles persist short running-to-idle turns without counting repeated Stop', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-cycles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = (event, fields = {}) => run({ session_id: 'cycles', hook_event_name: event, ...fields }, dir);
  hook('SessionStart');
  assert.equal(hook('Stop').finishedPromptCount, undefined);
  assert.equal(hook('UserPromptSubmit', { prompt: 'one' }).promptCount, 1);
  let s = hook('Stop', { last_assistant_message: 'done'.repeat(500) });
  assert.equal(s.finishedPromptCount, 1);
  assert.equal(logRecords(dir, 'cycles')[0].lastAssistant.length, 1500);
  assert.equal(hook('Stop').finishedPromptCount, 1);
  hook('UserPromptSubmit', { prompt: 'two' });
  hook('Notification', { notification_type: 'permission_prompt', message: 'permission?' });
  s = hook('Stop');
  assert.equal(s.finishedPromptCount, 2);
  assert.equal(s.lastAssistant, undefined, 'no stale assistant output from the prior cycle');
});

function run(payload, dir) {
  execFileSync('node', [HOOK], {
    input: JSON.stringify(payload),
    env: { ...process.env, COCKPIT_DIR: dir },
  });
  const f = path.join(dir, 'sessions', payload.session_id + '.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

test('path-traversal session id exits 0 without writing outside the sessions directory', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-parent-'));
  const dir = path.join(parent, 'cockpit');
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

  execFileSync('node', [HOOK], {
    input: JSON.stringify({ session_id: '../../evil', hook_event_name: 'SessionStart', cwd: '/x' }),
    env: { ...process.env, COCKPIT_DIR: dir },
  });

  assert.equal(fs.existsSync(path.join(parent, 'evil.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'sessions')), false);
});

test('a missing or non-string session id writes nothing (RegExp.test stringifies its argument)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // test(undefined) matches the literal string "undefined" against [A-Za-z0-9_-]{1,100}, so an
  // id-shape guard alone would happily write an `undefined.json` phantom session card.
  for (const session_id of [undefined, null, 0, false, ['a']]) {
    execFileSync('node', [HOOK], {
      input: JSON.stringify({ session_id, hook_event_name: 'SessionStart', cwd: '/x' }),
      env: { ...process.env, COCKPIT_DIR: dir },
    });
  }

  const written = fs.existsSync(path.join(dir, 'sessions'))
    ? fs.readdirSync(path.join(dir, 'sessions'))
    : [];
  assert.deepEqual(written, [], `no session file may be written, got ${written.join(', ')}`);
});

test('a normal UUID session id still writes correctly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-uuid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '123e4567-e89b-12d3-a456-426614174000';

  const s = run({ session_id: id, hook_event_name: 'SessionStart', cwd: '/x' }, dir);

  assert.equal(s.sessionId, id);
  assert.equal(s.state, 'running');
  assert.ok(fs.existsSync(path.join(dir, 'sessions', id + '.json')));
});

test('SessionStart creates session file with client mapping', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    clientMap: { 'example-app': 'Example-App', 'falaq-pixel': 'Falaq Pixel' }
  }));
  const s = run({ session_id: 'aaa', hook_event_name: 'SessionStart',
    cwd: '/Users/sample/dev/example-app', model: 'claude-fable-5', transcript_path: '/tmp/x/t.jsonl' }, dir);
  assert.equal(s.state, 'running');
  assert.equal(s.client, 'Example-App');
  assert.equal(s.model, 'claude-fable-5');
  assert.ok(s.startedAt > 0);
  assert.equal(s.transcriptPath, '/tmp/x/t.jsonl');
});

test('Notification flips to needs_you, UserPromptSubmit clears it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'bbb', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  let s = run({ session_id: 'bbb', hook_event_name: 'Notification',
    cwd: '/x', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, dir);
  assert.equal(s.state, 'needs_you');
  assert.match(s.needsYou.message, /permission/);
  s = run({ session_id: 'bbb', hook_event_name: 'UserPromptSubmit',
    cwd: '/x', prompt_text: 'yes go ahead' }, dir);
  assert.equal(s.state, 'running');
  assert.equal(s.needsYou, null);
});

test('PostToolUse throttles repeat writes within 5s for same tool', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'ccc', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  const a = run({ session_id: 'ccc', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Bash' }, dir);
  const b = run({ session_id: 'ccc', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Bash' }, dir);
  assert.equal(a.lastActivityAt, b.lastActivityAt); // second write skipped
  const c = run({ session_id: 'ccc', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Edit' }, dir);
  assert.equal(c.lastTool, 'Edit'); // different tool writes through
});

test('Stop -> idle, SessionEnd -> ended, malformed stdin exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'ddd', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  let s = run({ session_id: 'ddd', hook_event_name: 'Stop', cwd: '/x' }, dir);
  assert.equal(s.state, 'idle');
  s = run({ session_id: 'ddd', hook_event_name: 'SessionEnd', cwd: '/x' }, dir);
  assert.equal(s.state, 'ended');
  assert.ok(s.endedAt > 0);
  execFileSync('node', [HOOK], { input: 'not json', env: { ...process.env, COCKPIT_DIR: dir } }); // must not throw
});

test('subagent counter tracks start/stop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'eee', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'eee', hook_event_name: 'SubagentStart', cwd: '/x' }, dir);
  let s = run({ session_id: 'eee', hook_event_name: 'SubagentStart', cwd: '/x' }, dir);
  assert.equal(s.subagents, 2);
  s = run({ session_id: 'eee', hook_event_name: 'SubagentStop', cwd: '/x' }, dir);
  assert.equal(s.subagents, 1);
});

test('SubagentStart records agent id+type; SubagentStop removes by agent_id', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'hhh', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'hhh', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'a1', agent_type: 'code-reviewer' }, dir);
  let s = run({ session_id: 'hhh', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'a2', agent_type: 'general-purpose' }, dir);
  assert.equal(s.subagents, 2);
  assert.equal(s.agents.length, 2);
  assert.deepEqual(s.agents.map(a => a.type), ['code-reviewer', 'general-purpose']);
  assert.ok(s.agents.every(a => a.at > 0));
  s = run({ session_id: 'hhh', hook_event_name: 'SubagentStop', cwd: '/x', agent_id: 'a1' }, dir);
  assert.equal(s.subagents, 1);
  assert.equal(s.agents.length, 1);
  assert.equal(s.agents[0].id, 'a2', 'the still-running agent (a2) remains');
});

test('SubagentStart without agent_id counts but records no phantom agent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'iii', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  let s = run({ session_id: 'iii', hook_event_name: 'SubagentStart', cwd: '/x' }, dir);
  assert.equal(s.subagents, 1);
  assert.ok(!s.agents || s.agents.length === 0, 'no phantom agent with a missing id');
  s = run({ session_id: 'iii', hook_event_name: 'SubagentStop', cwd: '/x' }, dir);
  assert.equal(s.subagents, 0);
});

test('a SubagentStop with a missing id floors the count and clears the phantom agent (no slice(-0) leak)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'kkk', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'kkk', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'a1', agent_type: 'x' }, dir);
  const s = run({ session_id: 'kkk', hook_event_name: 'SubagentStop', cwd: '/x' }, dir); // no agent_id
  assert.equal(s.subagents, 0);
  assert.equal((s.agents || []).length, 0, 'no phantom agent lingers once the count reaches 0');
});

test('a duplicate SubagentStart id is not double-listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'lll', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'lll', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'd1', agent_type: 'x' }, dir);
  const s = run({ session_id: 'lll', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'd1', agent_type: 'x' }, dir);
  assert.equal(s.agents.length, 1, 'same id is not listed twice');
});

test('the agents list is capped at 12', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'mmm', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  let s;
  for (let i = 0; i < 15; i++) s = run({ session_id: 'mmm', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'g' + i, agent_type: 't' }, dir);
  assert.equal(s.agents.length, 12, 'list bounded to the 12 most recent');
});

test('SessionEnd clears running agents and the counter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'jjj', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'jjj', hook_event_name: 'SubagentStart', cwd: '/x', agent_id: 'z1', agent_type: 'gsd-executor' }, dir);
  const s = run({ session_id: 'jjj', hook_event_name: 'SessionEnd', cwd: '/x' }, dir);
  assert.equal(s.state, 'ended');
  assert.ok(!s.agents || s.agents.length === 0, 'an ended session shows no running agents');
  assert.equal(s.subagents, 0);
});

test('Notification then PostToolUse clears needs_you (permission approval path)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'fff', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  run({ session_id: 'fff', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Bash' }, dir);
  let s = run({ session_id: 'fff', hook_event_name: 'Notification',
    cwd: '/x', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }, dir);
  assert.equal(s.state, 'needs_you');
  // Same tool within throttle window — must still clear needs_you (throttle skipped)
  s = run({ session_id: 'fff', hook_event_name: 'PostToolUse', cwd: '/x', tool_name: 'Bash' }, dir);
  assert.equal(s.state, 'running');
  assert.equal(s.needsYou, null);
});

test('UserPromptSubmit with prompt field populates lastPrompt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-'));
  run({ session_id: 'ggg', hook_event_name: 'SessionStart', cwd: '/x' }, dir);
  let s = run({ session_id: 'ggg', hook_event_name: 'UserPromptSubmit',
    cwd: '/x', prompt: 'fix the login bug' }, dir);
  assert.equal(s.lastPrompt, 'fix the login bug');
  // empty prompt must not clobber the existing lastPrompt
  s = run({ session_id: 'ggg', hook_event_name: 'UserPromptSubmit', cwd: '/x' }, dir);
  assert.equal(s.lastPrompt, 'fix the login bug');
});

test('hook append log retains all private outputs and idle notification preserves the completion', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-ring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = (event, fields = {}) => run({ session_id: 'ring', hook_event_name: event, ...fields }, dir);
  const { HermesEvents } = require('../events-hermes');
  const observer = new HermesEvents({ stateDir: dir, policy: { chats: 'all', quietHours: null, maxPerHour: 100 } });
  observer.observe([]);
  for (let n = 1; n <= 12; n++) {
    hook('UserPromptSubmit', { prompt: 'turn ' + n });
    hook('Stop', { last_assistant_message: 'output ' + n });
  }
  const finished = hook('Stop');
  assert.equal(finished.completions, undefined);
  assert.equal(logRecords(dir, 'ring').length, 12);
  assert.equal(logRecords(dir, 'ring')[0].lastAssistant, 'output 1');
  observer.observe([finished]);
  const idle = hook('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
  assert.equal(idle.lastNotification.notification_type, 'idle_prompt');
  observer.observe([idle]);
  const events = observer.read().events;
  assert.equal(events.filter(e => e.type === 'chat.needs_you').length, 0);
  assert.equal(events.filter(e => e.type === 'chat.finished').length, 12);
  assert.ok(events.every(e => e.data.missed === undefined));
  assert.equal(fs.statSync(path.join(dir, 'sessions', 'ring.completions.jsonl')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'sessions', 'ring.json')).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(path.join(dir, 'sessions')).filter(f => f.endsWith('.tmp')).length, 0);
});

test('one hook Stop followed by idle_prompt emits exactly one finish and no needs_you', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-idle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { HermesEvents } = require('../events-hermes');
  const e = new HermesEvents({ stateDir: dir, policy: { chats: 'all', quietHours: null } });
  e.observe([]);
  const hook = (event, fields = {}) => run({ session_id: 'idle', hook_event_name: event, ...fields }, dir);
  hook('UserPromptSubmit');
  hook('Stop', { last_assistant_message: 'Done' }); // Both hooks happen between observations.
  e.observe([hook('Notification', { notification_type: 'idle_prompt' })]);
  assert.deepEqual(e.read().events.map(e => e.type), ['chat.finished']);
});

function logRecords(dir, id = 'shared') {
  const { readCompletions } = require('../session-completions');
  return readCompletions(path.join(dir, 'sessions', id + '.json')).records;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-fixup2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions', 'shared.json');
  const hook = (event, fields = {}) => run({ session_id: 'shared', hook_event_name: event, ...fields }, dir);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { HermesEvents } = require('../events-hermes');
  const observer = new HermesEvents({ stateDir: dir, policy: { chats: 'all', quietHours: null, maxPerHour: 100 } });
  observer.observe([]);
  return { dir, file, hook, read, observer };
}

function asyncHook(dir, event, extraEnv = {}, fields = {}) {
  const start = performance.now();
  const child = spawn(process.execPath, [HOOK], {
    env: { ...process.env, COCKPIT_DIR: dir, ...extraEnv }, stdio: ['pipe', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ session_id: 'shared', hook_event_name: event, ...fields }));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      try {
        assert.equal(code, 0, `hook failed (${signal}): ${stderr}`);
        resolve(performance.now() - start);
      } catch (error) { reject(error); }
    });
  });
}

async function waitForFile(file) {
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(file)) {
    assert.ok(Date.now() < deadline, 'paused hook did not reach barrier');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

for (const notification_type of ['auth_success', 'idle_prompt', 'future_notification', '', 'permission_prompt', 'elicitation_dialog']) {
  test(`Stop records an open prompt after Notification(${notification_type})`, t => {
    const f = fixture(t);
    f.hook('UserPromptSubmit');
    const notice = f.hook('Notification', { notification_type });
    assert.equal(notice.lastNotification.notification_type, notification_type);
    assert.equal(notice.state, ['permission_prompt', 'elicitation_dialog'].includes(notification_type) ? 'needs_you' : 'running');
    const done = f.hook('Stop', { last_assistant_message: 'Done' });
    assert.equal(done.state, 'idle');
    assert.equal(done.needsYou, null);
    assert.equal(logRecords(f.dir).length, 1);
    f.observer.observe([done]);
    f.observer.observe([f.hook('Stop')]);
    assert.deepEqual(f.observer.read().events.map(e => [e.type, e.data.output, e.data.missed]), [['chat.finished', 'Done', undefined]]);
  });
}

test('two submissions and one Stop produce one completion and no missed event', t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  f.observer.observe([f.hook('UserPromptSubmit')]);
  assert.deepEqual(f.observer.read().events, []);
  f.observer.observe([f.hook('Stop')]);
  assert.equal(f.read().finishedPromptCount, 2);
  assert.equal(logRecords(f.dir).length, 1);
  const events = f.observer.read().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'chat.finished');
  assert.equal(events[0].data.missed, undefined);
});

for (const timedOut of [false, true]) {
test(`paused SubagentStop preserves a later Stop (${timedOut ? 'external live lock' : 'no lock'})`, async t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  if (timedOut) fs.writeFileSync(f.file + '.lock', String(process.pid));
  const ready = path.join(f.dir, 'ready'), resume = path.join(f.dir, 'resume');
  const preload = path.join(f.dir, 'pause.cjs');
  // Pause AFTER the final merge read, immediately before the state rename.
  fs.writeFileSync(preload, `const fs = require('fs');
const rename = fs.renameSync;
fs.renameSync = function(from, to, ...args) {
  if (to === ${JSON.stringify(f.file)}) {
    fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const end = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return rename.call(this, from, to, ...args);
};`);
  const paused = asyncHook(f.dir, 'SubagentStop', { NODE_OPTIONS: `--require=${preload}` });
  await waitForFile(ready);
  try {
    const elapsed = await asyncHook(f.dir, 'Stop', {}, { last_assistant_message: 'Survives' });
    assert.ok(elapsed < 3000, `timeout fallback took ${elapsed}ms`);
    assert.equal(logRecords(f.dir).length, 1);
    assert.equal(fs.existsSync(f.file + '.lock'), timedOut, 'only the external lock remains');
  } finally {
    fs.writeFileSync(resume, 'resume');
    await paused;
  }
  const s = f.read();
  assert.equal(s.state, 'running', 'reproduce the stale state replacement');
  assert.equal(logRecords(f.dir)[0].lastAssistant, 'Survives');
  f.observer.observe([s]);
  assert.deepEqual(f.observer.read().events.map(e => e.type), ['chat.finished']);
  assert.equal(fs.existsSync(f.file + '.lock'), timedOut);
});
}

test('twenty parallel hooks retain every completion; benchmark includes process startup', async t => {
  const f = fixture(t);
  for (let n = 1; n <= 9; n++) { f.hook('UserPromptSubmit'); f.hook('Stop', { last_assistant_message: String(n) }); }
  f.hook('UserPromptSubmit');
  const times = await Promise.all(Array.from({ length: 20 }, (_, i) => asyncHook(f.dir, i === 10 ? 'Stop' : 'SubagentStop')));
  const s = f.read();
  assert.equal(logRecords(f.dir).length, 10);
  f.observer.observe([s]);
  assert.equal(f.observer.read().events.length, 10);
  assert.ok(f.observer.read().events.every(e => e.type === 'chat.finished' && e.data.missed === undefined));
  times.sort((a, b) => a - b);
  t.diagnostic(`20 parallel hooks: p50=${times[9].toFixed(1)}ms p95=${times[18].toFixed(1)}ms max=${times[19].toFixed(1)}ms`);
  assert.equal(fs.existsSync(f.file + '.lock'), false);
});

test('twenty parallel submissions retain every marker and repeated Stops finish once', async t => {
  const f = fixture(t);
  await Promise.all(Array.from({ length: 20 }, () => asyncHook(f.dir, 'UserPromptSubmit')));
  const markers = fs.readFileSync(f.file.replace('.json', '.prompts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(new Set(markers.map(p => p.id)).size, 20);
  assert.ok(f.read().promptCount > 0 && f.read().promptCount <= 20);
  await Promise.all(Array.from({ length: 20 }, () => asyncHook(f.dir, 'Stop')));
  assert.equal(logRecords(f.dir)[0].id, 'turn-' + markers.at(-1).id);
  assert.equal(logRecords(f.dir).length, 1);
});

test('a lost submission state write cannot suppress the next completion', async t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit'); f.hook('Stop');
  const before = f.read();
  const preload = path.join(f.dir, 'lose-state.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), write = fs.writeFileSync;
fs.writeFileSync = function(file, ...args) {
  if (String(file).endsWith('.tmp')) throw new Error('lost state write');
  return write.call(this, file, ...args);
};`);
  await asyncHook(f.dir, 'UserPromptSubmit', { NODE_OPTIONS: `--require=${preload}` });
  assert.deepEqual(f.read(), before);
  f.hook('Stop', { last_assistant_message: 'Counter was lost' });
  f.hook('Stop');
  const records = logRecords(f.dir);
  assert.equal(records.length, 2);
  assert.equal(records[1].lastAssistant, 'Counter was lost');
});

test('timeout merge reapplies this submission delta to the final fresh snapshot', async t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  fs.writeFileSync(f.file + '.lock', String(process.pid));
  const preload = path.join(f.dir, 'fresh-counter.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), read = fs.readFileSync;
let reads = 0;
fs.readFileSync = function(file, ...args) {
  if (file === ${JSON.stringify(f.file)} && ++reads === 3) {
    const s = JSON.parse(read.call(this, file, 'utf8'));
    s.promptCount = 19;
    fs.writeFileSync(file, JSON.stringify(s));
  }
  return read.call(this, file, ...args);
};`);
  await asyncHook(f.dir, 'UserPromptSubmit', { NODE_OPTIONS: `--require=${preload}` });
  assert.equal(f.read().promptCount, 20);
  assert.ok(fs.existsSync(f.file + '.lock'));
});

test('unlocked stale activity preserves ended and endedAt; only SessionStart resets them', async t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  const ready = path.join(f.dir, 'ended-ready'), resume = path.join(f.dir, 'ended-resume');
  const preload = path.join(f.dir, 'pause-merge.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), read = fs.readFileSync; let reads = 0;
fs.readFileSync = function(file, ...args) {
  if (file === ${JSON.stringify(f.file)} && ++reads === 3) {
    fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const end = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return read.call(this, file, ...args);
};`);
  const paused = asyncHook(f.dir, 'PostToolUse', { NODE_OPTIONS: `--require=${preload}` }, { tool_name: 'Read' });
  await waitForFile(ready);
  let ended;
  try { ended = f.hook('SessionEnd'); }
  finally { fs.writeFileSync(resume, 'resume'); await paused; }
  assert.equal(f.read().state, 'ended');
  assert.equal(f.read().endedAt, ended.endedAt);
  for (const evt of ['Notification', 'Stop', 'UserPromptSubmit', 'SubagentStart']) {
    assert.equal(f.hook(evt).state, 'ended');
    assert.equal(f.read().endedAt, ended.endedAt);
  }
  assert.equal(f.hook('SessionStart').state, 'running');
  assert.equal(f.read().endedAt, undefined);
  const completions = logRecords(f.dir).length;
  f.hook('Stop');
  assert.equal(logRecords(f.dir).length, completions, 'a new start does not finish an old prompt');
});

test('SessionEnd survives PostToolUse paused after the final merge, immediately before rename', async t => {
  const f = fixture(t);
  f.hook('SessionStart');
  f.observer.observe([f.read()]);
  const ready = path.join(f.dir, 'ready'), resume = path.join(f.dir, 'resume');
  const preload = path.join(f.dir, 'pause-rename.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), rename = fs.renameSync;
fs.renameSync = function(from, to, ...args) {
  if (to === ${JSON.stringify(f.file)}) {
    fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const end = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return rename.call(this, from, to, ...args);
};`);
  const paused = asyncHook(f.dir, 'PostToolUse', { NODE_OPTIONS: `--require=${preload}` }, { tool_name: 'Read' });
  await waitForFile(ready);
  let ended;
  try { ended = f.hook('SessionEnd'); }
  finally { fs.writeFileSync(resume, 'resume'); await paused; }
  assert.equal(ended.state, 'ended');
  assert.equal(f.read().state, 'running', 'reproduce the stale rename');
  assert.equal(f.read().endedAt, undefined);
  f.observer.observe([f.read()]);
  const { HermesEvents } = require('../events-hermes');
  const restarted = new HermesEvents({ stateDir: f.dir, policy: f.observer.policy });
  restarted.observe([f.read()]);
  assert.deepEqual(restarted._records().map(e => e.type), ['chat.ended']);
  assert.equal(restarted.state.episodes.shared.completionCursor.lifecycle.at, ended.endedAt);
  f.hook('SessionStart');
  // Even a stale ended snapshot must not undo a durable resume.
  restarted.observe([ended]);
  assert.equal(restarted.state.episodes.shared.state, 'running');
  restarted.observe([f.hook('SessionEnd')]);
  assert.deepEqual(restarted._records().map(e => e.type), ['chat.ended', 'chat.ended']);
});

test('lifecycle survives compaction and a new start during tail copying', t => {
  const f = fixture(t);
  const { appendCompletion, compactCompletions, readCompletions, logPath } = require('../session-completions');
  f.hook('SessionStart');
  f.hook('SessionEnd');
  for (let i = 0; i < 210; i++) appendCompletion(f.file, { id: 'done-' + i, at: i });
  compactCompletions(f.file);
  const first = readCompletions(f.file);
  assert.equal(first.cursor.lifecycle.type, 'ended');
  for (const retired of first.retire) fs.unlinkSync(retired);
  assert.equal(readCompletions(f.file).cursor.lifecycle.type, 'ended', 'fresh observer reads retained lifecycle');
  for (let i = 210; i < 420; i++) appendCompletion(f.file, { id: 'done-' + i, at: i });
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    const result = rename.call(this, from, to);
    if (from === logPath(f.file)) appendCompletion(f.file, { id: 'resume-during-copy', type: 'started', at: 1 });
    return result;
  };
  try { compactCompletions(f.file); } finally { fs.renameSync = rename; }
  const next = readCompletions(f.file, first.cursor);
  assert.equal(next.cursor.lifecycle.type, 'started', 'append order wins even with an earlier timestamp');
  for (const retired of next.retire) fs.unlinkSync(retired);
  assert.equal(readCompletions(f.file).cursor.lifecycle.type, 'started', 'tail checkpoint cannot undo resume');
  for (let i = 420; i < 630; i++) appendCompletion(f.file, { id: 'done-' + i, at: i });
  compactCompletions(f.file);
  for (const retired of readCompletions(f.file).retire) fs.unlinkSync(retired);
  assert.equal(readCompletions(f.file).cursor.lifecycle.type, 'started', 'later compaction preserves the newer append');
});

test('tool/subagent paths never access lock or append files; throttle only reads stdin and state', async t => {
  const f = fixture(t);
  f.hook('PostToolUse', { tool_name: 'Read' });
  fs.writeFileSync(f.file + '.lock', String(process.pid));
  const trace = path.join(f.dir, 'io.jsonl'), preload = path.join(f.dir, 'trace.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), append = fs.appendFileSync;
for (const op of ['readFileSync', 'openSync', 'mkdirSync', 'writeFileSync', 'statSync', 'renameSync', 'unlinkSync']) {
  const original = fs[op];
  fs[op] = function(file, ...args) {
    if (file === 0 || String(file).startsWith(${JSON.stringify(path.dirname(f.file))})) append(${JSON.stringify(trace)}, JSON.stringify([op, file]) + '\\n');
    return original.call(this, file, ...args);
  };
}`);
  await asyncHook(f.dir, 'PostToolUse', { NODE_OPTIONS: `--require=${preload}` }, { tool_name: 'Read' });
  const reads = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(reads.every(([op, file]) => ['readFileSync', 'openSync'].includes(op) && (file === 0 || file === f.file)), JSON.stringify(reads));
  fs.writeFileSync(trace, '');
  for (const evt of ['PostToolUse', 'SubagentStart', 'SubagentStop']) {
    await asyncHook(f.dir, evt, { NODE_OPTIONS: `--require=${preload}` }, { tool_name: 'Edit' });
  }
  assert.ok(!/\.lock|\.jsonl/.test(fs.readFileSync(trace, 'utf8')));
  assert.ok(fs.existsSync(f.file + '.lock'));
});

test('SessionStart cleans dead 48h locks, temps and pruned append logs, retaining live/fresh files', t => {
  const f = fixture(t);
  f.hook('SessionStart');
  const dead = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']));
  const dir = path.dirname(f.file), old = new Date(Date.now() - 49 * 3600000);
  const stale = ['old.json', 'old.completions.jsonl', 'old.prompts.jsonl', 'old.completions.jsonl.retired-x',
    'dead.json.lock', `old.json.${dead}.tmp`, 'orphan.prompts.jsonl'];
  const kept = ['fresh.json.lock', `fresh.json.${dead}.tmp`, 'live.json.lock', `old.json.${process.pid}.tmp`];
  for (const name of [...stale, ...kept]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name === 'live.json.lock' ? String(process.pid) : String(dead));
    if (!name.startsWith('fresh')) fs.utimesSync(file, old, old);
  }
  f.hook('SessionStart');
  for (const name of stale) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
  for (const name of kept) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
});

test('cleanup retains an append that finishes after its age check, with no lease left', t => {
  const f = fixture(t);
  const { appendCompletion, cleanupOld, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit'); f.hook('Stop');
  fs.unlinkSync(f.file);
  const log = logPath(f.file), old = new Date(Date.now() - 49 * 3600000);
  fs.utimesSync(log, old, old);
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (from === log) appendCompletion(f.file, { id: 'late-cleanup', at: Date.now(), lastAssistant: 'Keep me' });
    return rename.call(this, from, to);
  };
  try { cleanupOld(path.dirname(f.file)); } finally { fs.renameSync = rename; }
  assert.equal(logRecords(f.dir).filter(c => c.id === 'late-cleanup').length, 1);
  cleanupOld(path.dirname(f.file));
  assert.equal(logRecords(f.dir).filter(c => c.id === 'late-cleanup').length, 1);
});

test('Stop can finish a prompt retired by concurrent cleanup after a failed state write', t => {
  const f = fixture(t);
  const { appendPrompt, cleanupOld, promptsPath } = require('../session-completions');
  f.hook('SessionStart');
  fs.unlinkSync(f.file);
  const log = promptsPath(f.file), old = new Date(Date.now() - 49 * 3600000);
  fs.utimesSync(log, old, old);
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (from === log) appendPrompt(f.file, { id: 'late-prompt', at: Date.now() });
    return rename.call(this, from, to);
  };
  try { cleanupOld(path.dirname(f.file)); } finally { fs.renameSync = rename; }
  assert.equal(fs.existsSync(log), false);
  f.hook('Stop', { last_assistant_message: 'Retired prompt' });
  assert.deepEqual(logRecords(f.dir).map(c => [c.id, c.lastAssistant]), [['turn-late-prompt', 'Retired prompt']]);
});

test('stale dead lock is reclaimed; old live lock is preserved with bounded fallback', async t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  const deadPid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }));
  for (const pid of [deadPid, process.pid]) {
    fs.writeFileSync(f.file + '.lock', String(pid));
    const old = new Date(Date.now() - 6000);
    fs.utimesSync(f.file + '.lock', old, old);
    const elapsed = await asyncHook(f.dir, 'Stop');
    assert.ok(elapsed < 3000, `hook took ${elapsed}ms`);
    assert.equal(fs.existsSync(f.file + '.lock'), pid === process.pid);
  }
  assert.equal(logRecords(f.dir).length, 1);
});

test('throttle, unknown event and write error release the session lock', t => {
  const f = fixture(t);
  f.hook('PostToolUse', { tool_name: 'Read' });
  for (const event of ['PostToolUse', 'Unknown']) {
    f.hook(event, { tool_name: 'Read' });
    assert.equal(fs.existsSync(f.file + '.lock'), false);
  }
  const preload = path.join(f.dir, 'fail.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'); const write = fs.writeFileSync;
fs.writeFileSync = function(file, ...args) {
  if (typeof file === 'string' && file.endsWith('.tmp')) throw new Error('simulated disk failure');
  return write.call(this, file, ...args);
};`);
  execFileSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: 'shared', hook_event_name: 'Stop' }),
    env: { ...process.env, COCKPIT_DIR: f.dir, NODE_OPTIONS: `--require=${preload}` } });
  assert.equal(fs.existsSync(f.file + '.lock'), false);
});

test('non-actionable notifications preserve an existing needs_you episode', t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  const waiting = f.hook('Notification', { notification_type: 'permission_prompt', message: 'Allow?' });
  for (const notification_type of ['auth_success', 'idle_prompt', 'unknown']) {
    const s = f.hook('Notification', { notification_type });
    assert.equal(s.state, 'needs_you');
    assert.deepEqual(s.needsYou, waiting.needsYou);
    assert.equal(s.lastNotification.notification_type, notification_type);
    assert.equal(logRecords(f.dir).length, 0);
  }
});

test('20 parallel hook workers × 50 prompt cycles deliver 1000 completions exactly once', async t => {
  const f = fixture(t);
  const times = [];
  const loads = [os.loadavg()[0]];
  const sessions = Array.from({ length: 20 }, (_, i) => 'worker-' + i);
  await Promise.all(sessions.map(async session_id => {
    for (let cycle = 0; cycle < 50; cycle++) {
      times.push(await asyncHook(f.dir, 'UserPromptSubmit', {}, { session_id }));
      times.push(await asyncHook(f.dir, 'Stop', {}, { session_id, last_assistant_message: `${session_id}/${cycle}` }));
      loads.push(os.loadavg()[0]);
    }
  }));
  const snapshots = sessions.map(id => JSON.parse(fs.readFileSync(path.join(f.dir, 'sessions', id + '.json'))));
  // Avoid rate policy buffering: this test verifies completion transport itself.
  f.observer.policy.maxPerHour = 2000;
  f.observer.observe(snapshots);
  f.observer.observe(snapshots);
  const { HermesEvents } = require('../events-hermes');
  const restarted = new HermesEvents({ stateDir: f.dir, policy: f.observer.policy });
  restarted.observe(snapshots);
  const events = restarted._records().filter(e => e.type === 'chat.finished');
  assert.equal(events.length, 1000);
  assert.equal(new Set(events.map(e => e.data.output)).size, 1000);
  assert.ok(events.every(e => !e.data.gap && !e.data.missed));
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(times.length * .95) - 1];
  t.diagnostic(`2000 real hook invocations, concurrency 20: p50=${times[999].toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${times.at(-1).toFixed(1)}ms`);
  stressMeasurements.push({ name: '20 workers', p95, maxLoad: Math.max(...loads) });
});

test('crash during a single append leaves a partial line; the next completion survives', t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  const preload = path.join(f.dir, 'crash.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'); const write = fs.writeSync;
fs.writeSync = function(fd, data, ...args) {
  if (typeof data === 'string' && data.startsWith('{"id":')) {
    write.call(this, fd, data.slice(0, 17)); process.exit(0);
  }
  return write.call(this, fd, data, ...args);
};`);
  execFileSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: 'shared', hook_event_name: 'Stop' }),
    env: { ...process.env, COCKPIT_DIR: f.dir, NODE_OPTIONS: `--require=${preload}` } });
  assert.doesNotThrow(() => f.observer.observe([f.read()]));
  assert.equal(f.observer.read().events.length, 0);
  f.hook('UserPromptSubmit');
  f.observer.observe([f.hook('Stop', { last_assistant_message: 'After crash' })]);
  assert.deepEqual(f.observer.read().events.map(e => e.data.output), ['After crash']);
  fs.appendFileSync(path.join(f.dir, 'sessions', 'shared.completions.jsonl'), '\nnull\n[]\n"junk"\n');
  assert.doesNotThrow(() => f.observer.observe([f.read()]));
});

test('append encoding uses one write, private O_APPEND file and at most 3500 UTF-8 bytes', t => {
  const f = fixture(t);
  f.hook('UserPromptSubmit');
  f.hook('Stop', { last_assistant_message: '😀\u0000"مرحبا'.repeat(1500) });
  const log = path.join(f.dir, 'sessions', 'shared.completions.jsonl');
  const line = fs.readFileSync(log);
  assert.ok(line.length <= 3500);
  assert.equal(line.at(-1), 10);
  assert.ok(JSON.parse(line).lastAssistant.length <= 1500);
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
});

test('compaction drains a writer paused with the retired inode open, without loss or replay', async t => {
  const f = fixture(t);
  const { appendCompletion, compactCompletions, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit');
  f.observer.policy.maxPerHour = 2000;
  for (let i = 0; i < 220; i++) appendCompletion(f.file, { id: 'seed-' + i, at: Date.now(), lastAssistant: String(i) });
  const ready = path.join(f.dir, 'open-ready'), resume = path.join(f.dir, 'open-resume');
  const preload = path.join(f.dir, 'pause-open.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'); const open = fs.openSync;
fs.openSync = function(file, ...args) {
  const fd = open.call(this, file, ...args);
  if (file === ${JSON.stringify(logPath(f.file))}) {
    fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
    const end = Date.now() + 10000;
    while (!fs.existsSync(${JSON.stringify(resume)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return fd;
};`);
  // Force this writer onto the timeout path so compaction can own the state lock.
  fs.writeFileSync(f.file + '.lock', String(process.pid));
  const paused = asyncHook(f.dir, 'Stop', { NODE_OPTIONS: `--require=${preload}` }, { last_assistant_message: 'Late append' });
  await waitForFile(ready);
  fs.unlinkSync(f.file + '.lock');
  try {
    compactCompletions(f.file);
    assert.ok(fs.readFileSync(logPath(f.file), 'utf8').trim().split('\n').length <= 200);
    f.observer.observe([f.read()]);
    assert.equal(f.observer._records().length, 220);
    assert.equal(fs.readdirSync(path.dirname(f.file)).filter(n => n.includes('.retired-')).length, 1);
    // Another hook can create/append the current pathname during rotation.
    appendCompletion(f.file, { id: 'new-inode', at: Date.now(), lastAssistant: 'New inode' });
  } finally {
    fs.writeFileSync(resume, 'resume');
    await paused;
  }
  f.observer.observe([f.read()]);
  const { HermesEvents } = require('../events-hermes');
  const restarted = new HermesEvents({ stateDir: f.dir, policy: f.observer.policy });
  restarted.observe([f.read()]);
  const events = restarted._records();
  assert.equal(events.length, 222);
  assert.equal(new Set(events.map(e => e.data.output)).size, 222);
  assert.ok(events.every(e => !e.data.gap && !e.data.missed));
  assert.equal(fs.readdirSync(path.dirname(f.file)).filter(n => n.includes('.retired-')).length, 0);
});

test('external truncation and replacement signal one gap; compaction and repeated Stops do not', t => {
  const f = fixture(t);
  const { appendCompletion, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit');
  f.observer.observe([f.hook('Stop')]);
  const log = logPath(f.file);
  fs.truncateSync(log, 0);
  f.observer.observe([f.read()]);
  f.observer.observe([f.read()]);
  fs.renameSync(log, log + '.external');
  appendCompletion(f.file, { id: 'replacement', at: Date.now(), lastAssistant: 'Replacement' });
  f.observer.observe([f.read()]);
  f.observer.observe([f.read()]);
  assert.equal(f.observer.read().events.filter(e => e.data.gap).length, 2);
  assert.equal(f.observer.read().events.filter(e => e.data.output === 'Replacement').length, 1);
});

test('legacy ring migrates once logically, preserves observer cursor and is removed by hooks', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.file));
  const old = { sessionId: 'shared', state: 'idle', promptCount: 5, finishedPromptCount: 5, completionSeq: 2,
    completions: [{ n: 2, completionSeq: 1, at: 1, lastAssistant: 'Already seen' }, { n: 5, completionSeq: 2, at: 2, lastAssistant: 'Unseen' }] };
  fs.writeFileSync(f.file, JSON.stringify(old));
  f.observer.state.episodes.shared = { finished: 2, finishedSeq: 1 };
  f.observer.observe([old]);
  f.observer.observe([old]);
  // Tool/subagent hooks must not touch append files, including for migration.
  assert.deepEqual(f.hook('SubagentStop').completions, old.completions);
  const updated = f.hook('Notification', { notification_type: 'idle_prompt' });
  assert.equal(updated.completions, undefined);
  assert.equal(updated.completionSeq, undefined);
  f.observer.observe([updated]);
  assert.deepEqual(f.observer.read().events.map(e => e.data.output), ['Unseen']);
});

test('completion files and abandoned writer leases expire with their session after 48 hours', t => {
  const f = fixture(t);
  const { logPath, pruneCompletions } = require('../session-completions');
  f.hook('UserPromptSubmit');
  f.hook('Stop');
  const old = new Date(Date.now() - 49 * 3600000);
  for (const file of [f.file, logPath(f.file)]) fs.utimesSync(file, old, old);
  pruneCompletions(path.dirname(f.file));
  assert.equal(fs.existsSync(logPath(f.file)), false);
  assert.equal(fs.existsSync(logPath(f.file) + '.writers'), false);
});

test('50 same-session cycles with 20 simultaneous hooks preserve every finish', async t => {
  const f = fixture(t), times = [];
  const loads = [os.loadavg()[0]];
  for (let cycle = 0; cycle < 50; cycle++) {
    await asyncHook(f.dir, 'UserPromptSubmit');
    times.push(...await Promise.all(Array.from({ length: 20 }, (_, i) =>
      asyncHook(f.dir, i % 4 === 0 ? 'Stop' : 'SubagentStop', {}, { last_assistant_message: String(cycle) }))));
    if (cycle % 5 === 4) f.observer.observe([f.read()]);
    loads.push(os.loadavg()[0]);
  }
  f.observer.observe([f.read()]);
  const events = f.observer._records();
  assert.deepEqual(events.map(e => e.data.output), Array.from({ length: 50 }, (_, i) => String(i)));
  assert.ok(events.every(e => !e.data.missed && !e.data.gap));
  times.sort((a, b) => a - b);
  t.diagnostic(`1000 same-session hooks, concurrency 20: p50=${times[499].toFixed(1)}ms p95=${times[949].toFixed(1)}ms max=${times.at(-1).toFixed(1)}ms`);
  stressMeasurements.push({ name: 'same session', p95: times[949], maxLoad: Math.max(...loads) });
});

test('hook latency thresholds under low host load, including Node startup baseline', async t => {
  const f = fixture(t), loads = [os.loadavg()], samples = { node: [], throttled: [], prompt: [], stop: [] };
  f.hook('PostToolUse', { tool_name: 'Read' });
  for (let i = 0; i < 30; i++) {
    const began = performance.now();
    execFileSync(process.execPath, ['-e', '']);
    samples.node.push(performance.now() - began);
    fs.writeFileSync(f.file, JSON.stringify({ ...f.read(), state: 'running', lastTool: 'Read', lastActivityAt: Date.now() }));
    samples.throttled.push(await asyncHook(f.dir, 'PostToolUse', {}, { tool_name: 'Read' }));
    samples.prompt.push(await asyncHook(f.dir, 'UserPromptSubmit'));
    samples.stop.push(await asyncHook(f.dir, 'Stop'));
    loads.push(os.loadavg());
  }
  const p95 = Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, times.sort((a, b) => a - b)[Math.ceil(times.length * .95) - 1]]));
  const maxLoad = Math.max(...loads.map(l => l[0]), ...stressMeasurements.map(m => m.maxLoad));
  t.diagnostic(JSON.stringify({ loadavgStart: loads[0], loadavgEnd: loads.at(-1), maxOneMinuteLoad: maxLoad, p95Ms: p95, stressMeasurements }));
  if (maxLoad >= 20) { t.skip(`performance thresholds require 1-min load < 20; observed ${maxLoad.toFixed(2)}; measurements logged, correctness tests remain unconditional`); return; }
  assert.ok(p95.throttled < 50, `throttled p95 ${p95.throttled.toFixed(1)}ms exceeds 50ms`);
  for (const event of ['prompt', 'stop']) assert.ok(p95[event] < 150, `${event} p95 ${p95[event].toFixed(1)}ms exceeds 150ms`);
  for (const m of stressMeasurements) assert.ok(m.p95 < 1000, `${m.name} p95 ${m.p95.toFixed(1)}ms exceeds 1s`);
});

test('compaction never overwrites a timeout writer that creates the new pathname', t => {
  const f = fixture(t);
  const { appendCompletion, compactCompletions, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit');
  f.observer.policy.maxPerHour = 1000;
  for (let i = 0; i < 201; i++) appendCompletion(f.file, { id: 'seed-' + i, at: Date.now(), lastAssistant: String(i) });
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    const result = rename.call(this, from, to);
    if (from === logPath(f.file)) appendCompletion(f.file, { id: 'between-rename-and-create', at: Date.now(), lastAssistant: 'Survives creation' });
    return result;
  };
  try { compactCompletions(f.file); } finally { fs.renameSync = rename; }
  f.observer.observe([f.read()]);
  f.observer.observe([f.read()]);
  assert.equal(f.observer._records().length, 202);
  assert.equal(f.observer._records().filter(e => e.data.output === 'Survives creation').length, 1);
  assert.ok(f.observer._records().every(e => !e.data.gap));
});

test('restart after compactor crashes between rename and tail creation preserves all records', t => {
  const f = fixture(t);
  const { appendCompletion, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit');
  appendCompletion(f.file, { id: 'before-crash', at: Date.now(), lastAssistant: 'Before crash' });
  f.observer.observe([f.read()]);
  fs.renameSync(logPath(f.file), logPath(f.file) + '.retired-crash');
  f.observer.observe([f.read()]);
  appendCompletion(f.file, { id: 'after-crash', at: Date.now(), lastAssistant: 'After crash' });
  f.observer.observe([f.read()]);
  assert.deepEqual(f.observer._records().map(e => e.data.output), ['Before crash', 'After crash']);
});

test('a replaced completion file is still detected when its inode number is reused', t => {
  const f = fixture(t);
  const { appendCompletion, readCompletions, logPath } = require('../session-completions');
  f.hook('UserPromptSubmit');
  appendCompletion(f.file, { id: 'before', at: 1, lastAssistant: 'same length' });
  const fstat = fs.fstatSync;
  let birthtimeMs = 1;
  // Model the filesystem reusing the same device/inode for an equal-size replacement.
  fs.fstatSync = fd => ({ ...fstat(fd), ino: 7, birthtimeMs });
  try {
    const first = readCompletions(f.file);
    fs.unlinkSync(logPath(f.file));
    birthtimeMs = 2;
    appendCompletion(f.file, { id: 'after!', at: 2, lastAssistant: 'same length' });
    const second = readCompletions(f.file, first.cursor);
    assert.equal(second.gap, true);
    assert.deepEqual(second.records.map(c => c.id), ['after!']);
  } finally { fs.fstatSync = fstat; }
});

test('expiry retires rather than unlinks an inode opened just after its age check', t => {
  const f = fixture(t);
  const { logPath, pruneCompletions } = require('../session-completions');
  f.hook('UserPromptSubmit');
  f.hook('Stop', { last_assistant_message: 'Old' });
  f.observer.observe([f.read()]);
  const log = logPath(f.file), old = new Date(Date.now() - 49 * 3600000);
  for (const file of [f.file, log]) fs.utimesSync(file, old, old);
  const rename = fs.renameSync;
  let fd;
  const lease = log + '.writer-' + process.pid + '-expiry-test';
  fs.renameSync = function(from, to) {
    if (from === log) {
      fs.writeFileSync(lease, '', { mode: 0o600 });
      fd = fs.openSync(log, fs.constants.O_APPEND | fs.constants.O_WRONLY);
    }
    return rename.call(this, from, to);
  };
  try { pruneCompletions(path.dirname(f.file)); } finally { fs.renameSync = rename; }
  try { fs.writeSync(fd, JSON.stringify({ id: 'late-expiry', at: Date.now(), lastAssistant: 'Late' }) + '\n'); }
  finally { fs.closeSync(fd); fs.unlinkSync(lease); }
  f.observer.observe([f.read()]);
  assert.deepEqual(f.observer._records().map(e => e.data.output), ['Old', 'Late']);
});

test('a typed /compact leaves an idle chat idle; /clear starts idle; a fresh start still runs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-slash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = (id, event, fields = {}) => run({ session_id: id, hook_event_name: event, ...fields }, dir);
  assert.equal(hook('a', 'SessionStart', { source: 'startup' }).state, 'running');
  hook('a', 'UserPromptSubmit', { prompt: 'hi' });
  assert.equal(hook('a', 'Stop').state, 'idle');
  assert.equal(hook('a', 'SessionStart', { source: 'compact' }).state, 'idle');
  hook('a', 'UserPromptSubmit', { prompt: 'long task' });
  assert.equal(hook('a', 'SessionStart', { source: 'compact' }).state, 'running', 'an automatic compaction inside a turn keeps it running');
  assert.equal(hook('b', 'SessionStart', { source: 'clear' }).state, 'idle');
  assert.equal(hook('c', 'SessionStart', { source: 'resume' }).state, 'running');
});
