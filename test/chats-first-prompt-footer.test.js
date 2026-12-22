const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { stripVTControlCharacters } = require('node:util');
const { parsePrompt } = require('../prompt-reader');
const { idleFooter, codexIdleFooter } = require('../input-policy');

// Unmodified capture from the failed real-TUI create on Claude Code 2.1.291.
const captured = fs.readFileSync(path.join(__dirname, 'fixtures/blocked-create-after-paste.txt'), 'utf8');
const plain = stripVTControlCharacters(captured).trimEnd();
const dialog = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/railed-bash-v2.1.291.txt'), 'utf8');
const prompt = 'Reply only READY. Do not use tools.';
const logSecret = 'sk-ant-api03-' + 'diagnostic-secret-'.repeat(4);
const largeRefusal = ('historical output '.repeat(20) + '\n').repeat(30) +
  plain + '\n\x1b[31mAPI_TOKEN=' + logSecret + '\x1b[0m\n✻ Working…\n';
const cases = [
  ['mode-only footer', captured, true],
  ...['1. Review', '2) Review', 'Do you want to proceed?\n  ❯ 1. Yes\n  2. No\n  Esc to cancel'].map(text => [
    'numbered or menu-shaped composer ' + JSON.stringify(text), captured.replace(prompt, text), true, false, text,
  ]),
  ['approval dialog', dialog, false],
  ['spinner beneath input', plain + '\n✻ Working…', false],
  ['interrupt beneath input', plain + '\nesc to interrupt', false],
  ['missing footer', plain.replace(/\n[^\n]*⏸[^\n]*$/, ''), false],
  ['large secret-bearing refusal', largeRefusal, false],
];

const codexFixture = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
const codexIdle = codexFixture('real-codex-idle.txt');
const codex162Idle = fs.readFileSync(path.join(__dirname, 'fixtures/codex-0.162.1-idle-yolo.txt'), 'utf8');
const codex162WarningOnly = fs.readFileSync(path.join(__dirname, 'fixtures/codex-0.162.1-prompt-pasted-warning-only.txt'), 'utf8');
const warningOnlyPrompt = 'Reply with exactly CODEX-LIVE-OK. Do not run any commands or edit any files.';
// Mini capture, 2026-10-11: Codex 0.159.3 with YOLO and
// --config check_for_update_on_startup=false. Source:
// ~/Falaq/codex-captures/codex-mini-idle-yolo.txt. ANSI bytes retained;
// only the final `codex-cli 0.159.3` version-command output line is removed.
const codex159Trust = fs.readFileSync(path.join(__dirname, 'fixtures/codex-mini-idle-yolo.txt'), 'utf8');
const codexCases = [
  ...['draft\n  ›', 'draft\n  • done\n  ›', '›\n› '].map(draft => {
    const rows = codexFixture('real-codex-ready.txt').split('\n');
    rows[rows.findLastIndex(row => /^›/.test(stripVTControlCharacters(row)))] = '› ' + draft;
    return ['ambiguous or indented continuation ' + JSON.stringify(draft), rows.join('\n'), false, true, prompt, !draft.startsWith('›')];
  }),
  ...['1. Review the repository.', '2) Review the repository.', 'Explain what esc to interrupt means.', 'Review these steps:\n  3. Explain esc to interrupt.'].map(text => [
    'composer ' + JSON.stringify(text), codexFixture('real-codex-post-paste.txt').replace(prompt, text), true, false, text,
  ]),
  ['real post-paste footer', codexFixture('real-codex-post-paste.txt'), true],
  ['trust dialog', codexFixture('real-codex-trust.txt'), false],
  ['running turn', codexFixture('real-codex-running.txt'), false],
  ['trust dialog before paste', codexFixture('real-codex-trust.txt'), false, true],
  ['running turn before paste', codexFixture('real-codex-running.txt'), false, true],
];

test('Codex readiness accepts both unmodified idle captures', () => {
  for (const frame of [codexIdle, codexFixture('real-codex-ready.txt')]) {
    assert.equal(codexIdleFooter(frame), true);
    assert.equal(idleFooter(frame), false);
    assert.equal(codexIdleFooter(frame.replace(' default · ', ' none · ')), true);
  }
});

for (const provider of ['claude', 'codex']) {
  for (const [label, frame, allowed, beforePaste = false, deliveredPrompt = prompt, frameIdle = allowed] of provider === 'codex' ? codexCases : cases) {
    test(`first prompt ${provider}: ${label} ${allowed ? 'submits' : 'refuses'} ${beforePaste ? 'before' : 'after'} paste`, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-first-footer-'));
      const envKeys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_CODEX_LAUNCH_ROOT'];
      const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
      const log = path.join(dir, 'tmux.log');
      const stub = path.join(dir, 'tmux');
      const post = path.join(dir, 'post-paste');
      fs.writeFileSync(post, frame);
      fs.writeFileSync(path.join(dir, 'idle'), provider === 'codex' ? codexFixture('real-codex-ready.txt') : '────────\n❯ \n────────\n? for shortcuts\n');
      fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = load-buffer ]; then cp "$4" '${dir}/buffer'; fi
if [ "$1" = paste-buffer ]; then touch '${dir}/pasted'; fi
if [ "$1" = send-keys ] && [ "$4" = Enter ]; then touch '${dir}/submitted'; fi
if [ "$1" = capture-pane ]; then
  if [ -f '${dir}/submitted' ]; then cat '${dir}/idle'; printf '\\n✻ Working… (esc to interrupt)\\n';
  elif [ -f '${dir}/pasted' ]; then cat '${post}';
  elif [ -f '${dir}/captured' ] && [ '${beforePaste}' = true ]; then cat '${post}';
  else touch '${dir}/captured'; cat '${dir}/idle'; fi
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
      process.env.CK_CODEX_LAUNCH_ROOT = path.join(dir, 'codex-launches');
      delete require.cache[require.resolve('../chats')];
      const chats = require('../chats');
      t.after(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        for (const key of envKeys) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
      });
      if (provider === 'claude' && label === 'approval dialog') assert.notEqual(parsePrompt(frame).kind, 'none');
      else if (label.startsWith('numbered or menu-shaped')) assert.equal(require('../pane-segments').segment(frame, provider).dialog, null);
      else if (provider === 'claude') assert.equal(parsePrompt(frame).kind, 'none', 'exercise the idle guard independently of approval parsing');
      if (provider === 'codex' && allowed) assert.equal(parsePrompt(frame).kind, 'none');
      assert.equal((provider === 'codex' ? codexIdleFooter : idleFooter)(frame), frameIdle);
      const chat = await new Promise((resolve, reject) => chats.createChat({
        title: 'first footer', cwd: os.homedir(), provider,
        model: provider === 'claude' ? 'haiku' : 'gpt-6-astra', effort: 'low', prompt: deliveredPrompt,
        createdBy: { scope: 'hermes' },
      }, (error, result) => error ? reject(error) : resolve(result)));
      assert.equal(chat.promptPending, undefined);
      if (!beforePaste) assert.equal(fs.readFileSync(path.join(dir, 'buffer'), 'utf8'), deliveredPrompt, 'our exact expected draft was pasted');
      const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
      assert.equal(calls.filter(line => /^paste-buffer /.test(line)).length, beforePaste ? 0 : 1);
      assert.equal(calls.filter(line => /^send-keys /.test(line)).length, allowed ? 1 : 0, 'refused guard must send zero keys');
      const record = chats.loadChatsStrict().find(row => row.name === chat.name);
      if (allowed) {
        assert.equal(record.pendingPrompt, undefined);
        assert.equal(record.promptUndelivered, undefined);
        assert.ok(record.firstPromptSentAt);
      } else {
        assert.equal(record.pendingPrompt, deliveredPrompt);
        assert.equal(record.promptUndelivered, true);
        assert.equal(record.firstPromptSentAt, undefined);
        const refusal = record.firstPromptRefusals.at(-1);
        assert.equal(refusal.pane, frame, 'internal evidence preserves the exact ANSI capture');
        assert.equal(refusal.stage, beforePaste ? 'before-paste' : 'before-enter');
        const parts = require('../pane-segments').segment(frame, provider);
        assert.equal(refusal.reason, beforePaste && (parts.composer || parts.dialog) && chats.inputDraft(frame, provider) ? 'draft present' : parsePrompt(frame).kind !== 'none' ? 'approval pending' : 'chat is not idle');
        // Refused right before Enter, the pasted text may still be in the box: the card sends you there.
        assert.equal(record.promptUndeliveredReason, beforePaste ? refusal.reason : 'Enter not sent; prompt may be left in input box', 'do not replace the guard refusal with a generic send failure');
        assert.ok(Number.isSafeInteger(refusal.capturedAt) && refusal.capturedAt > 0);
        const rawBefore = JSON.stringify(record);
        assert.equal(Object.hasOwn(chats.serializeChat(record), 'firstPromptRefusals'), false);
        assert.equal(JSON.stringify(record), rawBefore, 'serialization does not alter diagnostic evidence');
        const serverLog = fs.readFileSync(path.join(dir, 'error.log'), 'utf8');
        const diagnosticLines = serverLog.split('\n').filter(line => line.includes(' firstPromptRefusal '));
        if (provider === 'codex' && beforePaste && refusal.reason === 'chat is not idle') {
          assert.ok(diagnosticLines.length > 1, 'bounded readiness recheck records each failed capture');
          assert.equal(record.firstPromptRefusals.length, 3);
        } else assert.equal(diagnosticLines.length, 1, 'one JSON-encoded log record even for multiline panes');
        const logged = JSON.parse(diagnosticLines[0].slice(diagnosticLines[0].indexOf('{')));
        assert.equal(logged.reason, refusal.reason);
        assert.equal(logged.stage, refusal.stage);
        assert.equal(logged.pane.includes('\x1b'), false, 'logs contain no raw terminal escapes');
        if (label === 'large secret-bearing refusal') {
          assert.ok(frame.length > 10000);
          assert.ok(logged.pane.length <= 4096 + 32, 'logged pane stays capped with truncation marker');
          assert.match(logged.pane, /truncated/);
          assert.match(logged.pane, /\[redacted\]/);
          assert.equal(serverLog.includes(logSecret), false, 'secret stays only in internal raw evidence');
        }
      }
    });
  }
}

// Real ANSI startup captures; post-paste frames are synthetic unless supplied
// explicitly, and running transitions are synthetic. The update frame deliberately
// includes the old generic Enter cue.
for (const [label, startup, trust, delivers, capturedPostPaste, deliveredPrompt = prompt] of [
  ['0.162.1 idle', codex162Idle, false, true],
  ['0.162.1 warning-only after paste', codex162Idle, false, true, codex162WarningOnly, warningOnlyPrompt],
  ['0.159.3 trust then 0.162.1 idle', codex159Trust, true, true],
  ['update offer', 'Update available\n› 1. Update now\n  2. Skip\nnpm install -g @openai/codex\nPress enter to continue\n', false, false],
]) test(`Codex captured startup settle: ${label}`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-codex-startup-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_CODEX_LAUNCH_ROOT', 'CK_SETTLE_MAX_TICKS', 'CK_SETTLE_HARD_MAX_TICKS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const postPaste = capturedPostPaste || codex162Idle.replace(/^.*›.*Ask Codex to do anything.*$/m, '› ' + deliveredPrompt);
  assert.notEqual(postPaste, codex162Idle, 'post-paste frame differs from the idle composer');
  fs.writeFileSync(path.join(dir, 'startup'), startup);
  fs.writeFileSync(path.join(dir, 'idle'), codex162Idle);
  fs.writeFileSync(path.join(dir, 'post'), postPaste);
  // Working row directly above the composer, where Codex draws it, so submission is observed at once.
  fs.writeFileSync(path.join(dir, 'running'), codex162Idle.replace(/^(.*›.*Ask Codex to do anything.*)$/m, '• Working (0s • esc to interrupt)\n$1'));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = load-buffer ]; then cp "$4" '${dir}/buffer'; fi
if [ "$1" = paste-buffer ]; then touch '${dir}/pasted'; fi
if [ "$1" = send-keys ] && [ "$4" = Enter ]; then
  if [ -f '${dir}/pasted' ]; then touch '${dir}/submitted';
  elif [ '${trust}' = true ]; then touch '${dir}/trusted'; fi
fi
if [ "$1" = capture-pane ]; then
  if [ -f '${dir}/submitted' ]; then cat '${dir}/running';
  elif [ -f '${dir}/pasted' ]; then cat '${dir}/post';
  elif [ -f '${dir}/trusted' ]; then cat '${dir}/idle';
  else cat '${dir}/startup'; fi
fi
`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_CODEX_LAUNCH_ROOT: path.join(dir, 'launches'), CK_SETTLE_MAX_TICKS: '4', CK_SETTLE_HARD_MAX_TICKS: '5' });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  if (trust) assert.equal(chats.startupDialogAction(startup, 'dev'), 'trust-enter');
  if (!delivers) assert.equal(chats.startupDialogAction(startup, 'dev'), null);
  chat = await new Promise((resolve, reject) => chats.createChat({ title: 'captured Codex startup', cwd: os.homedir(), provider: 'codex', model: 'gpt-6-astra', effort: 'low', prompt: deliveredPrompt }, (error, result) => error ? reject(error) : resolve(result)));
  const deadline = Date.now() + 5000;
  while (chats.isSettling(chat.name) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(chats.isSettling(chat.name), false);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  const sends = calls.filter(row => /^send-keys /.test(row));
  assert.equal(calls.filter(row => /^paste-buffer /.test(row)).length, delivers ? 1 : 0);
  assert.equal(sends.length, delivers ? (trust ? 2 : 1) : 0);
  assert.ok(sends.every(row => / Enter$/.test(row)), 'never navigate onto Quit');
  const record = chats.loadChatsStrict().find(row => row.name === chat.name);
  if (delivers) {
    assert.equal(fs.readFileSync(path.join(dir, 'buffer'), 'utf8'), deliveredPrompt);
    const pasteIndex = calls.findIndex(row => /^paste-buffer /.test(row));
    const enterIndex = calls.findIndex((row, index) => index > pasteIndex && /^send-keys .* Enter$/.test(row));
    assert.ok(calls.slice(pasteIndex + 1, enterIndex).some(row => /^capture-pane /.test(row)), 'guard recaptures the footer after paste and before Enter');
    assert.equal(calls.slice(0, pasteIndex).filter(row => /^send-keys /.test(row)).length, trust ? 1 : 0);
    assert.ok(record.firstPromptSentAt);
    assert.equal(record.pendingPrompt, undefined);
    assert.equal(record.promptUndelivered, undefined);
  } else {
    assert.equal(calls.filter(row => /^load-buffer /.test(row)).length, 0);
    assert.equal(record.firstPromptSentAt, undefined);
    assert.equal(record.pendingPrompt, deliveredPrompt);
    assert.equal(record.promptUndelivered, true);
  }
});

for (const draft of ['', 'Alex unsent draft']) test(`stale Codex trust above composer sends no settle key (${draft || 'ghost'})`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-stale-trust-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_CODEX_LAUNCH_ROOT'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const rows = codexIdle.split('\n');
  if (draft) rows[rows.findLastIndex(row => /^›/.test(stripVTControlCharacters(row)))] = '› ' + draft;
  const pane = rows.join('\n');
  const parts = require('../pane-segments').segment(pane, 'codex');
  assert.ok(parts.composer);
  assert.equal(parts.dialog, null);
  fs.writeFileSync(path.join(dir, 'pane'), pane);
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = capture-pane ]; then cat '${dir}/pane'; fi
`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_CODEX_LAUNCH_ROOT: path.join(dir, 'launches') });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  chat = await new Promise((resolve, reject) => chats.createChat({ title: 'stale trust', cwd: os.homedir(), provider: 'codex', model: 'gpt-6-astra', effort: 'low' }, (err, result) => err ? reject(err) : resolve(result)));
  const deadline = Date.now() + 3000;
  while (chats.isSettling(chat.name) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(chats.isSettling(chat.name), false);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^capture-pane /m);
  assert.doesNotMatch(calls, /^(?:send-keys|load-buffer|paste-buffer) /m);
});

for (const variant of ['adjacent cursors', 'unknown composer', 'live trust', 'Claude box', 'Claude footer']) test(`startup actions require a pre-REPL frame: ${variant}`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-stale-trust-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_CODEX_LAUNCH_ROOT', 'CK_SETTLE_MAX_TICKS', 'CK_SETTLE_HARD_MAX_TICKS'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const rows = codexIdle.split('\n');
  rows[rows.findLastIndex(row => /^›/.test(stripVTControlCharacters(row)))] = variant === 'adjacent cursors' ? '› Alex draft\n› ' : 'unrecognized composer';
  const provider = variant.startsWith('Claude') ? 'claude' : 'codex';
  const trust = variant === 'live trust';
  const pane = provider === 'claude'
    ? fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-claude-trust-v2.1.291.txt'), 'utf8') +
      (variant === 'Claude box' ? '\n────────\n❯ unknown redraw' : '\n? for shortcuts')
    : trust ? codexFixture('real-codex-trust.txt') : rows.join('\n');
  const parts = require('../pane-segments').segment(pane, provider);
  assert.equal(parts.composer, null);
  assert.equal(parts.replLive, !trust);
  assert.equal(require('../chats').startupDialogAction(parts.dialog?.rows.join('\n') || '', 'dev'), trust ? 'trust-enter' : null);
  fs.writeFileSync(path.join(dir, 'pane'), pane);
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = capture-pane ]; then cat '${dir}/pane'; fi
`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_SETTLE_MAX_TICKS: '2', CK_SETTLE_HARD_MAX_TICKS: '3', CK_CODEX_LAUNCH_ROOT: path.join(dir, 'launches') });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  chat = await new Promise((resolve, reject) => chats.createChat({ title: 'stale trust', cwd: os.homedir(), provider, model: provider === 'codex' ? 'gpt-6-astra' : 'haiku', effort: 'low' }, (err, result) => err ? reject(err) : resolve(result)));
  const deadline = Date.now() + 3000;
  while (chats.isSettling(chat.name) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(chats.isSettling(chat.name), false);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^capture-pane /m);
  if (trust) {
    assert.equal(calls.split('\n').filter(row => /^send-keys .* Enter$/.test(row)).length, 1);
    assert.doesNotMatch(calls, /^(?:load-buffer|paste-buffer) /m);
  } else assert.doesNotMatch(calls, /^(?:send-keys|load-buffer|paste-buffer) /m);
});

// A startup dialog Cockpit has no answer for must surface as a question, and clear once it is gone.
test('an unanswerable startup dialog marks the chat as waiting at a question', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-question-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'pane'), '─'.repeat(40) + '\n Pick a theme\n ❯ 1. Dark\n   2. Light\n enter to confirm · esc to cancel\n');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = capture-pane ]; then cat '${dir}/pane'; fi\n`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 30' });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  chat = await new Promise((resolve, reject) => chats.createChat({ title: 'startup question', cwd: os.homedir(), provider: 'claude', model: 'haiku', effort: 'low' }, (err, result) => err ? reject(err) : resolve(result)));
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
  const until = async (ok) => { const end = Date.now() + 5000; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 100)); return ok(); };
  assert.ok(await until(() => Number.isFinite(record()?.startupQuestion)), 'startup question recorded');
  fs.writeFileSync(path.join(dir, 'pane'), fs.readFileSync(path.join(__dirname, 'fixtures/first-prompt-startup-manual-v2.1.291.txt'), 'utf8'));
  assert.ok(await until(() => record() && record().startupQuestion === undefined), 'cleared once the REPL is up');
});
