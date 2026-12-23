const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { idleFooter } = require('../input-policy');
const { segment } = require('../pane-segments');

const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const auto = fixture('first-prompt-startup-auto-v2.1.291.txt');
const manual = fixture('first-prompt-startup-manual-v2.1.291.txt');
const dialog = fixture('dialogs/railed-bash-v2.1.291.txt');
const postPaste = fixture('blocked-create-after-paste.txt');
const idle = '────────\n❯ \n────────\n? for shortcuts\n';
// Deliberately synthetic incomplete render: real captured footer variants above
// remain distinct from these adversarial frame sequences.
const partial = '────────\n❯ \n────────\n';
const unknown = idle + 'unrecognized startup status\n';
const running = idle + '✻ Working… (esc to interrupt)\n';
const draft = fixture('dialogs/typed-draft-v2.1.29x.txt');
const dialogWithInput = partial + 'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel\n';
const prompt = 'Reply only READY. Do not use tools.';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(t, frames, provider = 'claude', initialPrompt = prompt, afterPaste = postPaste, afterEnter = [[running]], options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-first-recheck-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_CODEX_LAUNCH_ROOT'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(path.join(dir, 'settle'), provider === 'codex' ? fixture('dialogs/real-codex-ready.txt') : idle);
  fs.writeFileSync(path.join(dir, 'post'), provider === 'codex' ? fixture('dialogs/real-codex-post-paste.txt') : afterPaste);
  frames.forEach((frame, i) => fs.writeFileSync(path.join(dir, `frame-${i}`), frame));
  // Each Enter starts its own capture sequence; the final frame repeats. This
  // models swallowed Enter independently from the paste/pre-Enter guards.
  afterEnter.forEach((sequence, i) => sequence.forEach((frame, j) =>
    fs.writeFileSync(path.join(dir, `entered-${i + 1}-${j}`), frame)));

  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(stub, `#!/bin/sh
write_hook() {
  target=$(cat '${dir}/target'); name=\${target#=}; name=\${name%:0}
  printf '{"chatName":"%s","promptCount":1,"lastPromptAt":%s}' \"$name\" \"$(date +%s)000\" > '${dir}/sessions/submitted.json'
}
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = load-buffer ]; then cp "$4" '${dir}/buffer'; fi
if [ "$1" = paste-buffer ]; then touch '${dir}/pasted'; fi
if [ "$1" = send-keys ] && [ "$4" = Enter ]; then
  n=0; if [ -f '${dir}/enters' ]; then n=$(cat '${dir}/enters'); fi
  printf '%s' "$((n + 1))" > '${dir}/enters'
  printf '0' > '${dir}/entered-count'
  printf '%s' \"$3\" > '${dir}/target'
  if [ \"$((n + 1))\" -eq ${options.hookAtEnter || 0} ]; then write_hook; fi
fi
if [ "$1" = capture-pane ]; then
  if [ -f '${dir}/enters' ]; then
    e=$(cat '${dir}/enters'); n=$(cat '${dir}/entered-count')
    ${options.slowCapture ? 'sleep 0.4' : ''}
    if [ "$e" -gt ${afterEnter.length} ]; then e=${afterEnter.length}; fi
    if [ -f '${dir}/entered-'"$e-$((n + 1))" ]; then printf '%s' "$((n + 1))" > '${dir}/entered-count'; fi
    if grep -qx '__CAPTURE_FAIL__' '${dir}/entered-'"$e-$n"; then exit 1; fi
    if grep -qx '__HOOK__' '${dir}/entered-'"$e-$n"; then write_hook; sed '/__HOOK__/d' '${dir}/entered-'"$e-$n"; else cat '${dir}/entered-'"$e-$n"; fi
    exit
  fi
  if [ -f '${dir}/pasted' ]; then cat '${dir}/post'; exit; fi
  if [ ! -f '${dir}/count' ]; then printf '0' > '${dir}/count'; cat '${dir}/settle'; exit; fi
  n=$(cat '${dir}/count')
  cat '${dir}/frame-'"$n"
  if [ "$n" -lt ${frames.length - 1} ]; then printf '%s' "$((n + 1))" > '${dir}/count'; fi
fi
`, { mode: 0o755 });
  if (provider === 'codex') fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify({
    workspaces: { test: { host: 'mini', path: dir } }, defaults: { model: 'haiku', codexModel: 'gpt-6-astra', effort: 'low', profile: 'nondev' },
    allowModels: ['haiku'], allowCodexModels: ['gpt-6-astra'], codex: { access: 'full' },
    caps: { createsPerDay: 10, liveHermesChats: 4, weeklyUsageStopPct: 85, callsPerMinute: 60 }, readMaxChars: 8000,
  }), { mode: 0o600 });
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  process.env.CK_CODEX_LAUNCH_ROOT = path.join(dir, 'launches');
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  // The production settle timer is unref'd, so an isolated Node test can exit mid-chat.
  const deadline = setTimeout(() => assert.fail('chat did not settle'), 90000);
  t.after(async () => {
    clearTimeout(deadline);
    for (const row of chats.loadChatsStrict()) chats.clearPromptState(row.name);
    // A cancelled recheck must finish its already scheduled sleep before another
    // test changes the environment or removes its state directory.
    await delay(300);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const result = new Promise((resolve, reject) => chats.createChat({
    title: 'first recheck', cwd: os.homedir(), provider,
    profile: 'dev', model: provider === 'codex' ? 'gpt-6-astra' : 'haiku', effort: 'low', prompt: initialPrompt,
    createdBy: { scope: 'hermes' },
  }, (error, chat) => error ? reject(error) : resolve(chat)));
  return { chats, result, dir, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n') };
}

const novemberFooters = [
  ['laptop agent count', '  Opus 5.5 │ falaq-cockpit\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent'],
  ['mini context status', '  Sonnet 5.5  |  ctx: no data yet\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'],
].map(([name, footer]) => [name, partial + footer + '\n']);
for (const [name, frame] of [['real auto startup footer', auto], ['real manual startup footer', manual], ...novemberFooters]) {
  test(`first prompt recheck: ${name} is immediately safe`, async t => {
    assert.equal(idleFooter(frame), true);
    const h = harness(t, [frame]);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.ok(record.firstPromptSentAt);
    assert.equal(record.firstPromptRefusals, undefined);
    assert.equal(h.calls().filter(line => /^paste-buffer /.test(line)).length, 1);
    assert.equal(h.calls().filter(line => /^send-keys /.test(line)).length, 1);
  });
}

for (const [name, frame] of novemberFooters) {
  test(`first prompt recheck: ${name} never overwrites an existing draft`, async t => {
    const h = harness(t, [frame.replace('❯ ', '❯ operator draft')]);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.equal(record.promptUndeliveredReason, 'draft present');
    assert.equal(record.pendingPrompt, prompt);
    assert.equal(h.calls().filter(line => /^(?:paste-buffer|send-keys) /.test(line)).length, 0);
  });
}

for (const [name, frame] of [['partial redraw', partial], ['unknown footer', unknown]]) {
  test(`first prompt recheck: ${name} recaptured idle submits once`, async t => {
    const h = harness(t, [frame, auto]);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.ok(record.firstPromptSentAt);
    assert.equal(record.pendingPrompt, undefined);
    assert.equal(record.promptUndelivered, undefined);
    assert.equal(record.firstPromptRefusals, undefined, 'successful delivery clears refusal captures');
    assert.equal(h.calls().filter(line => /^paste-buffer /.test(line)).length, 1);
    assert.equal(h.calls().filter(line => /^send-keys /.test(line)).length, 1);
    assert.equal(fs.readFileSync(path.join(h.dir, 'buffer'), 'utf8'), prompt);
    const calls = h.calls();
    const enter = calls.findIndex(line => /^send-keys /.test(line));
    assert.match(calls[enter - 1], /^capture-pane -p -e -t /, 'fresh current-screen capture immediately precedes Enter');
    assert.equal(calls[enter - 1].includes(' -S '), false);
  });
}

for (const [name, frames, reason] of [
  ['real draft after partial render', [partial, draft, auto], 'draft present'],
  ['real approval dialog after partial render', [partial, dialog, auto], 'draft present'],
  ['approval menu below parseable input', [partial, dialogWithInput, auto], 'approval pending'],
  ['real running turn with queued input', [partial, fixture('running-after.txt')], 'draft present'],
  ['running turn after partial render', [partial, running], 'chat is not idle'],
  ['persistent running turn', [running], 'chat is not idle'],
]) {
  test(`first prompt recheck: ${name} refuses with zero keys and pastes`, async t => {
    const start = Date.now();
    const h = harness(t, frames);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.equal(record.promptUndeliveredReason, reason);
    assert.equal(record.pendingPrompt, prompt);
    assert.equal(record.firstPromptSentAt, undefined);
    assert.equal(record.firstPromptRefusals.at(-1).pane, frames[reason === 'chat is not idle' ? frames.length - 1 : 1]);
    assert.equal(h.calls().filter(line => /^(?:send-keys|paste-buffer|load-buffer) /.test(line)).length, 0);
    assert.equal(h.chats.isSettling(chat.name), false);
    if (reason === 'chat is not idle') {
      assert.ok(Date.now() - start >= 5000, 'persistent refusal uses the bounded recheck window');
      assert.equal(record.firstPromptRefusals.length, 3, 'retain only the last three captures');
      assert.ok(record.firstPromptRefusals.every(refusal => refusal.pane === frames.at(-1)), 'oldest partial frame was pruned');
    }
  });
}

test('first prompt recheck: cancellation while waiting sends zero keys and pastes', async t => {
  const h = harness(t, [partial, auto]);
  let record;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    record = h.chats.loadChatsStrict()[0];
    if (record?.firstPromptRefusals?.length) break;
    await delay(20);
  }
  assert.ok(record?.firstPromptRefusals?.length, 'caught the first refusal during its retry wait');
  assert.equal(h.chats.isSettling(record.name), true, 'settling remains active throughout recheck');
  h.chats.clearPromptState(record.name);
  await h.result;
  await delay(350);
  assert.equal(h.chats.isSettling(record.name), false);
  assert.equal(h.calls().filter(line => /^(?:send-keys|paste-buffer|load-buffer) /.test(line)).length, 0);
  const after = h.chats.loadChatsStrict()[0];
  assert.equal(after.pendingPrompt, undefined);
  assert.equal(after.promptUndelivered, undefined);
  assert.equal(after.firstPromptSentAt, undefined);
});

for (const next of ['ready', 'draft', 'trust']) {
  test(`Codex recheck reruns all guards after redraw: ${next}`, async t => {
    const ready = fixture('dialogs/real-codex-ready.txt');
    const frame = fixture(`dialogs/real-codex-${next === 'draft' ? 'post-paste' : next}.txt`);
    const h = harness(t, [ready.replace(/  gpt-6-astra[^\n]*/, ''), frame], 'codex');
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.equal(h.calls().filter(line => /^paste-buffer /.test(line)).length, next === 'ready' ? 1 : 0);
    assert.equal(h.calls().filter(line => /^send-keys /.test(line)).length, next === 'ready' ? 1 : 0);
    if (next === 'ready') assert.ok(record.firstPromptSentAt);
    else assert.equal(record.promptUndeliveredReason, 'draft present');
  });
}

for (const value of ['first\nsecond', 'x'.repeat(1001), 'x'.repeat(4096)]) {
  test(`peer first prompt preserves exact paste buffer: ${value.length} characters`, async t => {
    const h = harness(t, [auto], 'claude', value);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.ok(record.firstPromptSentAt);
    assert.equal(fs.readFileSync(path.join(h.dir, 'buffer'), 'utf8'), value);
    assert.match(h.calls().find(line => /^paste-buffer /.test(line)), / -p /);
    assert.equal(h.calls().filter(line => /^send-keys /.test(line)).length, 1);
  });
}
test('peer first prompt accepts real pasted-text expansion footer and submits once', async t => {
  const h = harness(t, [auto], 'claude', 'x'.repeat(1001), fixture('first-prompt-paste-expand-v2.1.292.txt'));
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(h.calls().filter(line => /^paste-buffer /.test(line)).length, 1);
  assert.equal(h.calls().filter(line => /^send-keys /.test(line)).length, 1);
});

for (const value of ['first\nsecond', 'x'.repeat(1001)]) {
  test(`paste first prompt records a draft appearing at the buffer guard: ${value.length}`, async t => {
    const h = harness(t, [auto, draft], 'claude', value);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.equal(record.promptUndeliveredReason, 'draft present');
    assert.equal(record.firstPromptRefusals.at(-1).pane, draft);
    assert.equal(record.firstPromptRefusals.at(-1).stage, 'buffer-before-paste');
    assert.equal(record.firstPromptSentAt, undefined);
    assert.equal(record.pendingPrompt, value);
    assert.equal(h.calls().filter(line => /^(?:send-keys|paste-buffer|load-buffer) /.test(line)).length, 0);
  });
}
test('paste first prompt over byte limit reports too long without inserting text', async t => {
  // Below the automation character cap, above the UTF-8 paste byte cap.
  const value = 'é'.repeat(17000);
  const h = harness(t, [auto], 'claude', value);
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(record.promptUndeliveredReason, 'too long');
  assert.equal(record.pendingPrompt, value);
  assert.equal(record.firstPromptSentAt, undefined);
  assert.equal(h.calls().filter(line => /^(?:send-keys|paste-buffer|load-buffer) /.test(line)).length, 0);
});

// Real 2.1.294 capture (error.log 2026-10-08): the GSD statusLine row sits between
// the composer and the mode footer. Before PR #19 every such idle chat was refused.
const statusLine = fixture('first-prompt-statusline-v2.1.294.txt');

test('first prompt recheck: real statusLine footer delivers the first prompt', async t => {
  assert.equal(idleFooter(statusLine), true);
  const h = harness(t, [statusLine], 'claude', prompt, statusLine);
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.firstPromptRefusals, undefined);
  assert.equal(record.promptUndelivered, undefined);
});

test('first prompt recheck: a typed draft above a statusLine footer still refuses with zero keys', async t => {
  const typed = statusLine.replace(/❯ \x1b\[2mTry "write a test for <filepath>"\x1b\[0m/, '❯ half typed message');
  assert.notEqual(typed, statusLine);
  const h = harness(t, [typed]);
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(record.promptUndeliveredReason, 'draft present');
  assert.equal(record.firstPromptSentAt, undefined);
  assert.equal(h.calls().filter(line => /^(?:send-keys|paste-buffer|load-buffer) /.test(line)).length, 0);
});

// Real 2.1.294 captures from PR #9 E2E-3: right-aligned chrome on the mode row.
for (const name of ['first-prompt-effort-indicator-v2.1.294.txt', 'first-prompt-fast-mode-promo-v2.1.294.txt']) {
  test(`first prompt recheck: real right-aligned chrome (${name}) delivers the first prompt`, async t => {
    const frame = fixture(name);
    assert.equal(idleFooter(frame), true);
    const h = harness(t, [frame], 'claude', prompt, frame);
    const chat = await h.result;
    const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
    assert.ok(record.firstPromptSentAt);
    assert.equal(record.firstPromptRefusals, undefined);
  });
}

// The stuck pane is an unmodified E2E-4 capture. Subsequent frames are explicit
// synthetic transitions so the fixture never claims a recovery was captured.
const stuck = fixture('first-prompt-stuck-v2.1.294.txt');
const stuckPrompt = 'Run the Bash command pwd once, then reply done. This is a disposable permission E2E check.';
const extraDraft = stuck.replace(stuckPrompt, stuckPrompt + ' My unsent draft');
const spinnerWithPrompt = stuck.replace(/^([─━]{3,})/m, '✻ Working… (esc to interrupt)\n\n$1');
const transcriptWithPrompt = '❯ ' + stuckPrompt + '\n\n' + stuck;

function assertConfirmation(h, chat, enters, outcome, expected = stuckPrompt) {
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(h.calls().filter(line => /^send-keys .* Enter$/.test(line)).length, enters);
  assert.equal(h.calls().filter(line => /^paste-buffer /.test(line)).length, 1, 'never resend prompt text');
  assert.equal(h.chats.isSettling(chat.name), false);
  const errors = fs.existsSync(path.join(h.dir, 'error.log')) ? fs.readFileSync(path.join(h.dir, 'error.log'), 'utf8') : '';
  if (outcome === 'undelivered') {
    assert.equal(record.promptUndelivered, true);
    assert.equal(record.firstPromptSentAt, undefined);
    assert.equal(record.lastSubmitAt, undefined);
    assert.equal(record.pendingPrompt, expected);
    assert.equal(record.promptUndeliveredReason, 'Enter not accepted; prompt left in input box');
  } else {
    assert.ok(record.firstPromptSentAt);
    assert.equal(record.lastSubmitAt, record.firstPromptSentAt);
    assert.equal(record.pendingPrompt, undefined);
    assert.equal(record.promptUndelivered, undefined);
    if (outcome === 'unconfirmed') assert.ok(errors.includes('firstPromptUnconfirmed ' + chat.name), errors);
    else assert.equal(errors.includes('firstPromptUnconfirmed ' + chat.name), false, errors);
  }
}

for (const [label, afterEnter, enters, outcome, options] of [
  ['real E2E-4 stuck pane retries once then hook confirms', [[stuck], [stuck]], 2, 'success', { hookAtEnter: 2 }],
  ['real stuck pane forever retains pending prompt', [[stuck], [stuck]], 2, 'undelivered'],
  ['immediate hook confirms without retry', [[stuck]], 1, 'success', { hookAtEnter: 1 }],
  ['empty composer alone is unconfirmed without retry', [[idle]], 1, 'unconfirmed'],
  ['transient missing composer then empty is unconfirmed', [['redrawing…\n', idle]], 1, 'unconfirmed'],
  ['spinner despite stale composer never retries', [[spinnerWithPrompt]], 1, 'success'],
  ['new transcript prompt despite stale composer never retries', [[transcriptWithPrompt]], 1, 'success'],
  ['colored new transcript prompt never retries', [['\x1b[32m❯ ' + stuckPrompt + '\x1b[0m\n\n' + stuck]], 1, 'success'],
  ['different transcript sharing a long prefix is not evidence', [['❯ ' + stuckPrompt.slice(0, 50) + ' a different request\n\n' + idle]], 1, 'unconfirmed'],
  ['extra user draft never receives another Enter', [[extraDraft]], 1, 'unconfirmed'],
  ['new user draft never receives another Enter', [[stuck.replace(stuckPrompt, 'My entirely different unsent draft')]], 1, 'unconfirmed'],
  ['approval dialog prevents retry while exact prompt remains', [[stuck + 'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel\n']], 1, 'undelivered'],
  ['final captures failing discard an earlier stuck observation', [[stuck], ['__CAPTURE_FAIL__']], 2, 'unconfirmed'],
  ['all captures failing is unconfirmed', [['__CAPTURE_FAIL__']], 1, 'unconfirmed'],
  ['capture failures followed by activity confirm', [['__CAPTURE_FAIL__', '__CAPTURE_FAIL__', running]], 1, 'success'],
]) {
  test(`first prompt confirmation: ${label}`, async t => {
    if (label.startsWith('spinner')) assert.ok(segment(afterEnter[0][0]).status.some(row => row.includes('Working…')));
    const h = harness(t, [auto], 'claude', stuckPrompt, stuck, afterEnter, options);
    assertConfirmation(h, await h.result, enters, outcome);
  });
}

const placeholder = '────────\n❯ [Pasted text #1 +2 lines]\n────────\n⏸ manual mode on\n';
for (const [label, frame, enters, outcome] of [
  ['pasted #1 retries once', placeholder, 2, 'success'],
  ['pasted #2 is not ours and never retries', placeholder.replace('#1', '#2'), 1, 'unconfirmed'],
  ['pasted placeholder plus draft never retries', placeholder.replace('+2 lines]', '+2 lines] my draft'), 1, 'unconfirmed'],
]) {
  test(`first prompt confirmation: ${label}`, async t => {
    const h = harness(t, [auto], 'claude', 'first\nsecond', placeholder, [[frame], [running]]);
    assertConfirmation(h, await h.result, enters, outcome, 'first\nsecond');
  });
}

test('first prompt confirmation: cancellation during confirmation never retries or resurrects state', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[stuck], [idle]]);
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !h.calls().some(line => /^send-keys .* Enter$/.test(line))) await delay(20);
  assert.ok(h.calls().some(line => /^send-keys .* Enter$/.test(line)), 'initial Enter was sent');
  const record = h.chats.loadChatsStrict()[0];
  assert.equal(record.firstPromptSentAt, undefined, 'success waits for confirmation');
  assert.equal(record.lastSubmitAt, undefined);
  h.chats.clearPromptState(record.name);
  await h.result;
  const after = h.chats.loadChatsStrict()[0];
  assert.equal(h.calls().filter(line => /^send-keys .* Enter$/.test(line)).length, 1);
  assert.equal(after.pendingPrompt, undefined);
  assert.equal(after.firstPromptSentAt, undefined);
  assert.equal(after.lastSubmitAt, undefined);
  assert.equal(after.promptUndelivered, undefined);
  assert.equal(h.chats.isSettling(record.name), false);
});

test('first prompt confirmation: banner prose matching a short prompt is not submission evidence', async t => {
  const frame = 'Welcome to Claude Code\n────────\n❯ Claude\n────────\n⏸ manual mode on\n';
  const h = harness(t, [auto], 'claude', 'Claude', frame, [[frame], [frame]]);
  const chat = await h.result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(h.calls().filter(line => /^send-keys .* Enter$/.test(line)).length, 2);
  assert.equal(record.firstPromptSentAt, undefined);
  assert.equal(record.lastSubmitAt, undefined);
  assert.equal(record.pendingPrompt, 'Claude');
  assert.equal(record.promptUndeliveredReason, 'Enter not accepted; prompt left in input box');
});

// Accelerate only the clock; capture order remains real, including the separate
// fresh beforeEnter capture. Two polling captures reach the retry threshold.
for (const [label, guardFrame, outcome] of [
  ['draft', extraDraft, 'unconfirmed'],
  ['activity', running, 'success'],
  ['hook', '__HOOK__\n' + stuck, 'success'],
]) {
  test(`first prompt confirmation: retry guard sees ${label} and suppresses Enter`, async t => {
    const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[stuck, stuck, guardFrame]]);
    const realNow = Date.now.bind(Date);
    const mock = t.mock.method(Date, 'now', () => {
      const count = path.join(h.dir, 'entered-count');
      return realNow() + (fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) * 2000 : 0);
    });
    let chat;
    try { chat = await h.result; } finally { mock.mock.restore(); }
    assertConfirmation(h, chat, 1, outcome);
    const calls = h.calls();
    const enter = calls.findIndex(line => /^send-keys .* Enter$/.test(line));
    assert.ok(calls.slice(enter + 1).filter(line => /^capture-pane /.test(line)).length >= 3);
  });
}

test('first prompt confirmation: historical matching transcript is not new submission evidence', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, transcriptWithPrompt, [[transcriptWithPrompt]]);
  assertConfirmation(h, await h.result, 1, 'undelivered');
});

test('first prompt confirmation: late #1 placeholder gets exactly one retry', async t => {
  const h = harness(t, [auto], 'claude', 'first\nsecond', idle, [[placeholder], [running]]);
  assertConfirmation(h, await h.result, 2, 'success', 'first\nsecond');
});

test('first prompt confirmation: hook lagging six seconds confirms a cleared composer without retry', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[idle]]);
  while (!fs.existsSync(path.join(h.dir, 'enters'))) await delay(20);
  const enteredAt = Date.now();
  const name = h.chats.loadChatsStrict()[0].name;
  await delay(6000);
  fs.writeFileSync(path.join(h.dir, 'sessions', 'delayed.json'), JSON.stringify({ chatName: name, promptCount: 1, lastPromptAt: enteredAt }));
  assertConfirmation(h, await h.result, 1, 'success');
});

test('first prompt confirmation: malformed, wrong-chat, stale and zero-count hooks cannot confirm', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[idle]]);
  while (!fs.existsSync(path.join(h.dir, 'enters'))) await delay(20);
  const name = h.chats.loadChatsStrict()[0].name;
  for (const [file, value] of [
    ['malformed.json', '{'],
    ['wrong-chat.json', JSON.stringify({ chatName: name + '-other', promptCount: 1, lastPromptAt: Date.now() })],
    ['stale.json', JSON.stringify({ chatName: name, promptCount: 1, lastPromptAt: Date.now() - 60000 })],
    ['zero-count.json', JSON.stringify({ chatName: name, promptCount: 0, lastPromptAt: Date.now() })],
  ]) fs.writeFileSync(path.join(h.dir, 'sessions', file), value);
  assertConfirmation(h, await h.result, 1, 'unconfirmed');
});

test('first prompt confirmation: a slow final capture can still prove the exact draft is stuck', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[stuck]], { slowCapture: true });
  const now = Date.now.bind(Date);
  let beforeEnter, sampled = false;
  const clock = t.mock.method(Date, 'now', () => {
    if (!fs.existsSync(path.join(h.dir, 'entered-count'))) return beforeEnter = now();
    const elapsed = sampled ? 12001 : 11725;
    sampled = true;
    return beforeEnter + elapsed;
  });
  let chat;
  try { chat = await h.result; } finally { clock.mock.restore(); }
  assertConfirmation(h, chat, 1, 'undelivered');
});

test('first prompt confirmation: one millisecond remaining preserves the latest capture', async t => {
  const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[idle, idle]]);
  const realNow = Date.now.bind(Date);
  let beforeEnter;
  const mock = t.mock.method(Date, 'now', () => {
    const count = path.join(h.dir, 'entered-count');
    if (!fs.existsSync(count)) return beforeEnter = realNow();
    return beforeEnter + (Number(fs.readFileSync(count, 'utf8')) > 0 ? 11999 : 0);
  });
  let chat;
  try { chat = await h.result; } finally { mock.mock.restore(); }
  assertConfirmation(h, chat, 1, 'unconfirmed');
  const calls = h.calls();
  const enter = calls.findIndex(line => /^send-keys .* Enter$/.test(line));
  assert.equal(calls.slice(enter + 1).filter(line => /^capture-pane /.test(line)).length, 1,
    'no replacement capture with a one-millisecond timeout');
});

for (const [label, guardFrame] of [['draft', extraDraft], ['capture failure', '__CAPTURE_FAIL__']]) {
  test(`first prompt confirmation: final retry guard ${label} replaces the earlier stuck observation`, async t => {
    const h = harness(t, [auto], 'claude', stuckPrompt, stuck, [[stuck, guardFrame, guardFrame]]);
    const realNow = Date.now.bind(Date);
    let beforeEnter;
    const mock = t.mock.method(Date, 'now', () => {
      const count = path.join(h.dir, 'entered-count');
      if (!fs.existsSync(count)) return beforeEnter = realNow();
      const captured = Number(fs.readFileSync(count, 'utf8'));
      return beforeEnter + (captured >= 2 ? 11999 : captured === 1 ? 4000 : 0);
    });
    let chat;
    try { chat = await h.result; } finally { mock.mock.restore(); }
    assertConfirmation(h, chat, 1, 'unconfirmed');
  });
}
