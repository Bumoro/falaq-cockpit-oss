const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// The production settle timer is unref'd. Node 20/22 can exit before its callback in isolation.
test.beforeEach(t => {
  const deadline = setTimeout(() => assert.fail('chat did not settle'), 90000);
  t.after(() => clearTimeout(deadline));
});

const prompt = 'Reply with exactly OK';
const ready = '  >_ OpenAI Codex (v0.162.1)\n\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  gpt-6-astra medium · /tmp/codex-test\n';
const pasted = ready.replace('\x1b[2mAsk Codex to do anything\x1b[0m', prompt);
// Explicitly synthetic transitions: the composer can remain painted briefly
// after submission, so activity must prevent another Enter despite exact text.
const working = pasted.replace('\n\n› ', '\n\n• Working (esc to interrupt)\n\n› ');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(t, { acceptAfterMs, activityOnCapture = 0, firstCapture, queued = false, message = prompt, rendered = message } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-codex-first-enter-'));
  const env = {
    COCKPIT_DIR: dir,
    CK_TMUX_BIN: path.join(dir, 'tmux'),
    CK_TEST_CMD: 'sleep 5',
    CK_CODEX_LAUNCH_ROOT: path.join(dir, 'launches'),
    CK_CODEX_DIR: path.join(dir, 'codex'),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  fs.mkdirSync(env.CK_CODEX_DIR);
  fs.writeFileSync(path.join(dir, 'options.json'), JSON.stringify({ acceptAfterMs, activityOnCapture, firstCapture, ready, pasted: pasted.replace(prompt, rendered), working, queued }));
  fs.writeFileSync(env.CK_TMUX_BIN, `#!${process.execPath}
const fs = require('node:fs');
const dir = __dirname;
const options = JSON.parse(fs.readFileSync(dir + '/options.json', 'utf8'));
const file = dir + '/state.json';
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { calls: [], enters: [], submissions: 0, capturesAfterEnter: 0 };
const args = process.argv.slice(2);
state.calls.push(args);
if (args[0] === 'load-buffer') state.buffer = fs.readFileSync(args[3], 'utf8');
if (args[0] === 'paste-buffer') state.pastedAt = Date.now();
if (args[0] === 'send-keys' && args.at(-1) === 'Enter') {
  const elapsed = Date.now() - state.pastedAt;
  state.enters.push(elapsed);
  if (elapsed >= options.acceptAfterMs) state.submissions++;
}
let output = '';
if (args[0] === 'capture-pane') {
  if (state.enters.length) state.capturesAfterEnter++;
  if (options.firstCapture && state.capturesAfterEnter === 1) {
    output = options.firstCapture;
  } else if (options.activityOnCapture && state.capturesAfterEnter === options.activityOnCapture) {
    state.activityObservedAtEnterCount = state.enters.length;
    output = options.working;
  } else output = state.submissions ? options.working : state.pastedAt ? options.pasted +
    (options.queued ? '  tab to queue message' : '') : options.ready;
}
fs.writeFileSync(file, JSON.stringify(state));
process.stdout.write(output);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify({
    workspaces: { test: { host: 'mini', path: dir } },
    defaults: { model: 'haiku', codexModel: 'gpt-6-astra', effort: 'medium', profile: 'nondev' },
    allowModels: ['haiku'], allowCodexModels: ['gpt-6-astra'], codex: { access: 'full' },
    caps: { createsPerDay: 10, liveHermesChats: 4, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000,
  }), { mode: 0o600 });
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  t.after(async () => {
    for (const row of chats.loadChatsStrict()) chats.clearPromptState(row.name);
    await delay(300);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const result = new Promise((resolve, reject) => chats.createChat({
    title: 'Codex first Enter', cwd: os.homedir(), provider: 'codex', profile: 'dev',
    model: 'gpt-6-astra', effort: 'medium', prompt: message, createdBy: { scope: 'hermes' },
  }, (error, chat) => error ? reject(error) : resolve(chat)));
  return { result, chats, state: () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) };
}

test('Codex first prompt: stale ghost suggestion then ignored Enter until 5500ms delivers exactly once', async t => {
  // The real reproduction captured the old dim suggestion just after paste.
  // That unrendered paste is not an operator draft and must not poison retries.
  const h = harness(t, { acceptAfterMs: 5500, firstCapture: ready });
  const chat = await h.result;
  const state = h.state();
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.ok(state.enters.some(ms => ms < 5500), 'fake Codex actually ignored an early Enter');
  assert.ok(state.enters.at(-1) >= 5500, 'a later bounded retry reaches the accepting composer');
  assert.equal(state.submissions, 1, 'only one Enter is accepted');
  assert.equal(state.buffer, prompt);
  assert.equal(state.calls.filter(args => args[0] === 'paste-buffer').length, 1, 'never paste prompt again');
  for (const [index, args] of state.calls.entries()) {
    if (args[0] === 'send-keys' && args.at(-1) === 'Enter') {
      assert.deepEqual(state.calls[index - 1].slice(0, 3), ['capture-pane', '-p', '-e'], 'every Enter has a fresh guard');
      assert.equal(state.calls[index - 1].includes('-S'), false, 'guard examines current screen');
    }
  }
  assert.ok(state.calls.find(args => args[0] === 'paste-buffer').includes('-p'));
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.lastSubmitAt, record.firstPromptSentAt);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(record.promptUndelivered, undefined);
  assert.equal(h.chats.isSettling(chat.name), false);
});

for (const [label, firstCapture] of [
  ['foreign draft', pasted.replace(prompt, 'My unsent operator draft')],
  ['approval dialog', fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-codex-trust.txt'), 'utf8')],
  ['update prompt', 'Update available\n› 1. Update now\n  2. Skip\nnpm install -g @openai/codex\nPress enter to continue\n'],
]) {
  test(`Codex first prompt: transient ${label} forbids every retry even after owned text returns`, async t => {
    const h = harness(t, { acceptAfterMs: 20000, firstCapture });
    const chat = await h.result;
    const state = h.state();
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.ok(state.capturesAfterEnter > 2, 'later captures return the exact idle prompt');
    assert.equal(state.enters.length, 1, 'unsafe state permanently revokes retry ownership');
    assert.equal(state.submissions, 0);
    assert.equal(state.calls.filter(args => args[0] === 'paste-buffer').length, 1);
    assert.equal(record.firstPromptSentAt, undefined);
    assert.equal(record.pendingPrompt, prompt);
    assert.equal(record.promptUndelivered, true);
    assert.equal(record.promptUndeliveredReason, 'Enter not accepted; prompt left in input box');
    assert.equal(h.chats.isSettling(chat.name), false);
  });
}

test('Codex first prompt: observed activity with stale exact composer prevents every later retry', async t => {
  const h = harness(t, { acceptAfterMs: 0, activityOnCapture: 1 });
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(h.state().activityObservedAtEnterCount, 1);
  await delay(4500); // Cross the original retry boundary after observed activity.
  assert.equal(h.state().enters.length, 1);
  assert.equal(h.state().submissions, 1);
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(h.chats.isSettling(chat.name), false);
});

test('Codex first prompt: permanently ignored Enter has five bounded retries, one late, and retains recovery text', async t => {
  const h = harness(t, { acceptAfterMs: 60000 });
  const chat = await h.result;
  const state = h.state();
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(state.enters.length, 6, 'one initial Enter, four early retries and one late one');
  assert.equal(state.submissions, 0);
  for (let index = 1; index < state.enters.length; index++) {
    assert.ok(state.enters[index] - state.enters[index - 1] >= 2000, 'retries never burst together');
    assert.ok(state.enters[index] - state.enters[0] < (index < 5 ? 12000 : 30000), 'every retry stays within confirmation window');
  }
  assert.ok(state.enters[5] - state.enters[0] >= 19000, 'the last retry waits for late in the window');
  assert.equal(state.calls.filter(args => args[0] === 'paste-buffer').length, 1);
  assert.equal(record.firstPromptSentAt, undefined);
  assert.equal(record.lastSubmitAt, undefined);
  assert.equal(record.pendingPrompt, prompt);
  assert.equal(record.promptUndelivered, true);
  assert.equal(record.promptUndeliveredReason, 'Enter not accepted; prompt left in input box');
  assert.equal(h.chats.isSettling(chat.name), false);
  await delay(2100);
  assert.equal(h.state().enters.length, 6, 'finished confirmation schedules no further retry');
});

test('Codex first prompt: an Enter ignored for about 20 s is still delivered by the late retry', async t => {
  const h = harness(t, { acceptAfterMs: 19500 });
  const chat = await h.result;
  const state = h.state();
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(state.submissions, 1, 'exactly one Enter is accepted');
  assert.ok(state.enters.at(-1) >= 19500, 'by the late, guarded retry');
  assert.equal(state.calls.filter(args => args[0] === 'paste-buffer').length, 1);
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.promptUndelivered, undefined);
});

test('Codex startup queue hint with the untouched first draft retries Enter without pasting twice', async t => {
  const h = harness(t, { acceptAfterMs: 2500, queued: true });
  const chat = await h.result;
  for (let i = 0; i < 80 && h.chats.isSettling(chat.name); i++) await delay(200);
  assert.equal(h.state().submissions, 1);
  assert.equal(h.state().calls.filter(args => args[0] === 'paste-buffer').length, 1);
  assert.ok(h.chats.loadChatsStrict().find(c => c.name === chat.name).firstPromptSentAt);
});

for (const [label, message, rendered] of [
  ['multiline', 'first\nsecond', 'first\n  second'],
  ['large', 'x'.repeat(1596), '[Pasted Content 1596 chars]'],
  ['tabbed', 'fix\tbug', 'fix bug'],
]) {
  test('Codex submits a ' + label + ' first prompt during startup once', async t => {
    const h = harness(t, { acceptAfterMs: 0, message, rendered, queued: true });
    const chat = await h.result;
    for (let i = 0; i < 60 && h.chats.isSettling(chat.name); i++) await delay(200);
    assert.equal(h.state().buffer, message.replace(/\t/g, ' '));
    assert.equal(h.state().submissions, 1);
    assert.equal(h.state().calls.filter(args => args[0] === 'paste-buffer').length, 1);
  });
}
