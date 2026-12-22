// ~/.claude/agent-dashboard/test/chats.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

function freshEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckchat-'));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then echo "────────\n❯ \n────────\n? for shortcuts"; fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  process.env.CK_CODEX_LAUNCH_ROOT = path.join(dir, 'codex-launches');
  process.env.CK_CODEX_CONFIG = path.join(dir, 'codex-config.toml');
  delete require.cache[require.resolve('../chats.js')];
  return { chats: require('../chats.js'), dir, log, stub };
}

test('successful submits update only internal latest timing while preserving first delivery', t => {
  const { chats, dir, stub, log } = freshEnv();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = 'ck-manual-timing', file = path.join(dir, 'chats.json');
  fs.writeFileSync(file, JSON.stringify([{ name, provider: 'claude' }]));
  const read = () => JSON.parse(fs.readFileSync(file))[0];
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  chats.sendInput(name, 'PRIVATE FIRST SUBMIT');
  assert.equal(read().firstPromptSentAt, 100);
  assert.equal(read().lastSubmitAt, 100);
  now = 300;
  chats.pasteInput(name, 'PRIVATE MANUAL RECOVERY\nSECOND LINE');
  assert.equal(read().firstPromptSentAt, 100);
  assert.equal(read().lastSubmitAt, 300);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE|SECOND LINE/);
  assert.equal(Object.hasOwn(chats.serializeChat(read()), 'lastSubmitAt'), false);
  now = 350;
  chats.sendInput(name, 'GUARDED SUBMIT', { beforeEnter: () => false });
  assert.equal(read().lastSubmitAt, 350, 'public guard callback return values do not suppress submission');
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(line => /^send-keys .* Enter$/.test(line)).length, 3);
  assert.equal(read().firstPromptSentAt, 100);
  fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  now = 400;
  assert.throws(() => chats.sendInput(name, 'FAILED SUBMIT'));
  assert.equal(read().lastSubmitAt, 350, 'failed sends never advance recovery timing');
  assert.equal(read().firstPromptSentAt, 100);
});

test('validate rejects bad model, effort, cwd', () => {
  const { chats } = freshEnv();
  assert.match(chats.validate({ cwd: os.homedir(), model: 'gpt-5', effort: 'high' }), /model/);
  assert.match(chats.validate({ cwd: os.homedir(), model: 'sonnet', effort: 'ultra' }), /effort/);
  assert.match(chats.validate({ cwd: '/etc', model: 'sonnet', effort: 'high' }), /home/);
  assert.match(chats.validate({ cwd: '/nope-nope', model: 'sonnet', effort: 'high' }), /exist/);
  assert.equal(chats.validate({ cwd: os.homedir(), model: 'sonnet', effort: 'high' }), null);
  assert.equal(chats.validate({ cwd: os.homedir(), model: 'gpt-6-astra', effort: 'high', provider: 'codex' }), null);
  assert.match(chats.validate({ cwd: os.homedir(), model: 'gpt-6-astra', effort: 'minimal', provider: 'codex' }), /effort/);
  assert.equal(chats.validate({ cwd: os.homedir(), model: 'gpt-6-astra', effort: 'xhigh', provider: 'codex' }), null);
  assert.equal(chats.validate({ cwd: os.homedir(), model: 'gpt-6-astra', effort: 'max', provider: 'codex' }), null);
  assert.match(chats.validate({ cwd: os.homedir(), model: 'sonnet', effort: 'high', provider: 'codex' }), /model/);
  assert.match(chats.validate({ cwd: os.homedir(), model: 'gpt-6-astra', effort: 'high', provider: 'other' }), /provider/);
});

test('createChat registers chat and passes cwd + command to tmux', (t, done) => {
  const { chats, dir, log } = freshEnv();
  chats.createChat({ title: 'My Test Task!', cwd: os.homedir(), model: 'haiku', effort: 'low', prompt: 'hello world' }, (err, chat) => {
    assert.ifError(err);
    assert.match(chat.name, /^ck-my-test-task/);
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
    assert.equal(reg.length, 1);
    assert.equal(reg[0].model, 'haiku');
    assert.equal(reg[0].provider, 'claude');
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /new-session -d -s ck-my-test-task/);
    assert.match(calls, new RegExp('-c ' + os.homedir()));
    assert.match(calls, /sleep 5/);            // CK_TEST_CMD used
    assert.match(calls, /pasted-text hello world/); // prompt typed literally
    done();
  });
});

for (const [label, coloredFooter] of [
  ...['? for shortcuts', '← for agents'].map(footer => [
    `word-colored ${footer}`, footer.split(' ').map(word => `\x1b[38;5;246m${word}\x1b[39m`).join(' '),
  ]),
  ['laptop single-run footer', '\x1b[38;5;246m · ← for agents\x1b[39m'],
  ['auto-update failure status', '? for shortcuts      ✗ Auto-update failed · Try claude doctor'],
  ['IDE disconnected status', '⏸ manual mode on · ← for agents      ◯ IDE disconnected'],
  ...['❯ Yes, I trust this folder', '> No, exit'].map(cursor => [
    `quoted dialog with ${cursor}`, `Do you trust the files in this folder?\nYes, proceed\n${cursor}\n · ← for agents`,
  ]),
  ['colon CSI parameters', '\x1b[38:5:246m · ← for agents\x1b[4:3m\x1b[0m'],
]) {
test(`createChat recognizes ${label} on the current screen`, { timeout: 5000 }, (t, done) => {
  const { chats, dir, log, stub } = freshEnv();
  const frame = path.join(dir, 'frame');
  const footerRows = coloredFooter.split('\n');
  fs.writeFileSync(frame, `Welcome to Claude\n${footerRows.slice(0, -1).join('\n')}\n────────\n❯ \n────────\n${footerRows.at(-1)}\n`);
  // These variants exercise empty-box startup readiness. Once text is pasted,
  // model the mode-only footer checked by the separate pre-Enter idle guard.
  fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"
if [ "$1" = "send-keys" ] && [ "$4" = "Enter" ]; then touch "${log}.submitted"; fi
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"\nif [ "$1" = "capture-pane" ]; then if [ -f "${log}.submitted" ]; then cat "${frame}"; printf '\\n✻ Working… (esc to interrupt)\\n'; elif [ -f "${log}.buffer" ]; then printf '────────\\n❯ MINI-OK\\n────────\\n⏸ manual mode on\\n'; else cat "${frame}"; fi; fi\nexit 0\n`, { mode: 0o755 });
  t.after(() => { chats.killChat('ck-colored-footer'); fs.rmSync(dir, { recursive: true, force: true }); });
  chats.createChat({ title: 'colored footer', cwd: os.homedir(), model: 'haiku', effort: 'low', prompt: 'MINI-OK' }, (err, chat) => {
    assert.ifError(err);
    assert.equal(chat.promptPending, undefined);
    const sends = fs.readFileSync(log, 'utf8').trim().split('\n').filter(line => line.startsWith('send-keys ') || line.startsWith('pasted-text '));
    assert.deepEqual(sends, [
      'pasted-text MINI-OK',
      'send-keys -t =ck-colored-footer:0 Enter',
    ], 'only prompt delivery is allowed');
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0];
    assert.equal(record.pendingPrompt, undefined);
    done();
  });
});
}

for (const [label, screen] of [
  ['word-colored path on trust screen', 'Quick safety check\n/Users/test/\x1b[38;5;246mfor\x1b[39m \x1b[38;5;246magents\x1b[39m/project\n❯ No, exit'],
  ['stale footer above dialog', '? for shortcuts\nDo you trust the files in this folder?\n❯ No, exit\nYes, I trust this folder'],
  ['body phrase with padded spaces', 'The instructions mention ← for agents      in the middle of a sentence\n❯'],
  ['banner words', 'Welcome: tooling for agents\n❯'],
  ['tip containing footer phrase', 'Tip: press ? for shortcuts to learn more\n❯'],
  ['footer outside bottom rows', ' · ← for agents\nLoading config\nLoading tools\nStarting up'],
  ...['Do you trust this folder?', 'Yes, proceed', 'allow external imports', '1. Yes, allow external imports\n  2. No, disable external imports'].map(text => ['partial composer ' + text, '────────\n❯ ' + text]),
  ['external imports dialog', 'Allow external imports?\n1. Yes\n2. Disable external imports'],
]) {
  test(`createChat keeps pendingPrompt for ${label}`, { timeout: 5000 }, (t, done) => {
    process.env.CK_SETTLE_MAX_TICKS = '1';
    const { chats, dir, log, stub } = freshEnv();
    delete process.env.CK_SETTLE_MAX_TICKS;
    const frame = path.join(dir, 'frame');
    fs.writeFileSync(frame, screen);
    fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"\nif [ "$1" = "capture-pane" ]; then cat "${frame}"; fi\nexit 0\n`, { mode: 0o755 });
    t.after(() => { chats.killChat('ck-not-ready'); fs.rmSync(dir, { recursive: true, force: true }); });
    chats.createChat({ title: 'not ready', cwd: os.homedir(), model: 'haiku', prompt: 'MINI-OK' }, (err, chat) => {
      assert.ifError(err);
      assert.equal(chat.promptPending, true);
      const calls = fs.readFileSync(log, 'utf8');
      assert.doesNotMatch(calls, /(?:send-keys .*MINI-OK|paste-buffer )/);
      if (label.startsWith('partial composer')) assert.doesNotMatch(calls, /send-keys /, 'ambiguous composer never triggers startup keys');
      assert.doesNotMatch(calls, /capture-pane .* -S /, 'capture only the current screen, never scrollback');
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0].pendingPrompt, 'MINI-OK');
      done();
    });
  });
}

test('legacy chats default to the claude provider when loaded', () => {
  const { chats, dir } = freshEnv();
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-old', title: 'old' }]));
  assert.equal(chats.listChats()[0].provider, 'claude');
});

test('N chats use one cached tmux list-sessions liveness snapshot', async () => {
  const { chats, dir, log, stub } = freshEnv();
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "list-sessions" ]; then
  printf 'ck-one\\nck-three\\n'
fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    { name: 'ck-one' },
    { name: 'ck-two' },
    { name: 'ck-three' },
  ]));

  // Polls never wait for tmux: a cold list answers from the registry while one async probe runs.
  assert.deepEqual(chats.listChats().map(c => c.alive), [true, true, true]);
  await chats.refreshLiveSessions();
  const listed = chats.listChats();

  assert.deepEqual(listed.map(c => c.alive), [true, false, true]);
  assert.equal(chats.isAlive('ck-one'), true, 'isAlive keeps its signature and shares the cache');
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.filter(line => line.startsWith('list-sessions ')).length, 1);
});

test('tmux no-server failure means no live sessions', async () => {
  const { chats, dir, log, stub } = freshEnv();
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
echo "no server running on /tmp/test-tmux/default" >&2
exit 1
`);
  fs.chmodSync(stub, 0o755);
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    { name: 'ck-one' },
    { name: 'ck-two' },
  ]));

  chats.listChats();
  await chats.refreshLiveSessions();
  assert.deepEqual(chats.listChats().map(c => c.alive), [false, false]);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
});

test('isAlive fresh bypasses the cached liveness snapshot', () => {
  const { chats, dir, stub } = freshEnv();
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-one' }]));
  fs.writeFileSync(stub, '#!/bin/bash\nif [ "$1" = "list-sessions" ]; then echo ck-one; fi\n');
  assert.equal(chats.isAlive('ck-one'), true);
  fs.writeFileSync(stub, '#!/bin/bash\necho "no server running on /tmp/test-tmux/default" >&2\nexit 1\n');
  assert.equal(chats.isAlive('ck-one'), true);
  assert.equal(chats.isAlive('ck-one', { fresh: true }), false);
});

// The user's own sandbox_mode wins; Cockpit names workspace-write only when none is configured.
for (const [label, config, sandbox, addDir] of [
  ['no sandbox configured', null, ' --sandbox workspace-write', true],
  ['read-only configured', 'sandbox_mode = "read-only"\n', '', false],
  ['read-only in the active profile', 'profile = "safe"\nsandbox_mode = "workspace-write"\n[profiles.safe]\nsandbox_mode = "read-only"\n', '', false],
  ['workspace-write configured', '# comment\nsandbox_mode = "workspace-write"\n[profiles.other]\nsandbox_mode = "read-only"\n', '', true],
  ['quoted key fails closed', '"sandbox_mode" = "workspace-write"\n', '', false],
  ['[[array]] header fails closed', 'sandbox_mode = "workspace-write"\n[[mcp]]\nsandbox_mode = "workspace-write"\n', '', false],
  ['the token inside a multiline string fails closed', 'notes = """\nsandbox_mode = "workspace-write"\n"""\n', '', false],
  ['"bypass" as a value never bypasses', 'sandbox_mode = "bypass"\n', '', false],
  ['comments never count', '# sandbox_mode = "read-only" (old)\nsandbox_mode = "workspace-write"  # sandbox_mode notes\n', '', true],
  ['an empty value fails closed', 'sandbox_mode = ""\n', '', false],
  ['an unreadable config fails closed', 'EACCES', '', false],
  ['a multiline string does not hide a permission profile', 'developer_instructions = """\nBe careful.\n"""\ndefault_permissions = "safe"\n', '', false],
  ['a permission profile leaves the sandbox to Codex', 'default_permissions = "safe"\n[permissions.safe]\nsandbox_mode = "workspace-write"\n', '', false],
  ['a permissions table alone leaves the sandbox to Codex', '[permissions.team]\nnetwork = false\n', '', false],
  ['a quoted profile key fails closed', '"profile" = "safe"\nsandbox_mode = "workspace-write"\n[profiles.safe]\nsandbox_mode = "read-only"\n', '', false],
]) test(`Codex launch sandbox: ${label}`, (t, done) => {
  const { chats, dir, log } = freshEnv();
  delete process.env.CK_TEST_CMD;
  if (config) fs.writeFileSync(process.env.CK_CODEX_CONFIG, config === 'EACCES' ? 'sandbox_mode = "workspace-write"\n' : config);
  if (config === 'EACCES') fs.chmodSync(process.env.CK_CODEX_CONFIG, 0o000);
  chats.createChat({ provider: 'codex', title: 'codex sandbox', cwd: process.env.CK_REPO_ROOT, model: 'gpt-6-astra', effort: 'high' }, (err, chat) => {
    assert.ifError(err);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, new RegExp("codex --config check_for_update_on_startup=false" + sandbox + " --model 'gpt-6-astra'"));
    assert.equal(/--add-dir /.test(calls), addDir);
    assert.doesNotMatch(calls, /--dangerously-bypass/);
    assert.match(calls, new RegExp('-e CODEX_HOME=' + path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' '), 'the pane gets the Codex home that was checked');
    chats.killChat(chat.name);
    fs.rmSync(dir, { recursive: true, force: true });
    done();
  });
});

test('createChat launches Codex in a unique correlation cwd and persists its provider', (t, done) => {
  const { chats, dir, log } = freshEnv();
  delete process.env.CK_TEST_CMD;
  const requested = process.env.CK_REPO_ROOT;
  chats.createChat({ provider: 'codex', title: 'codex task', cwd: requested, model: 'gpt-6-astra', effort: 'high' }, (err, chat) => {
    assert.ifError(err);
    assert.equal(chat.provider, 'codex');
    assert.equal(chat.requestedCwd, requested);
    assert.match(chat.cwd, new RegExp('^' + path.join(dir, 'codex-launches', 'run-').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.notEqual(chat.cwd, requested);
    assert.equal(fs.realpathSync(path.join(chat.cwd, 'workspace')), requested);
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
    assert.equal(reg[0].provider, 'codex');
    assert.equal(reg[0].cwd, chat.cwd);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, new RegExp('-c ' + chat.cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(calls, /codex --config check_for_update_on_startup=false --sandbox workspace-write --model 'gpt-6-astra' --config model_reasoning_effort='high' --add-dir /);
    assert.match(calls, new RegExp(requested.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    chats.killChat(chat.name);
    assert.equal(fs.existsSync(chat.cwd), false);
    done();
  });
});

test('Codex defaults its model and rejects unknown providers or Claude-only profiles', (t, done) => {
  const { chats } = freshEnv();
  chats.createChat({ provider: 'wat' }, err => {
    assert.match(err.message, /invalid provider/);
    chats.createChat({ provider: 'codex', profile: 'nondev' }, err2 => {
      assert.match(err2.message, /only the dev/);
      chats.createChat({ provider: 'codex', cwd: os.homedir(), effort: 'medium' }, (err3, chat) => {
        assert.ifError(err3);
        assert.equal(chat.model, 'gpt-6-astra');
        assert.equal(chat.provider, 'codex');
        chats.killChat(chat.name);
        done();
      });
    });
  });
});

test('slugify dedupes against registry', (t, done) => {
  const { chats } = freshEnv();
  chats.createChat({ title: 'same', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, (e1) => {
    assert.ifError(e1);
    assert.notEqual(chats.slugify('same'), 'ck-same');
    done();
  });
});

test('default names cannot spoof the ck-h- namespace through their title', () => {
  const { chats, dir } = freshEnv();
  assert.equal(chats.slugify('H - Spoof'), 'ck-c-h-spoof');
  assert.equal(chats.slugify('h-spoof', 'ck-'), 'ck-c-h-spoof');
  assert.equal(chats.slugify('spoof', 'ck-h-'), 'ck-h-spoof');
  assert.equal(chats.slugify('h-spoof', 'ck-h-'), 'ck-h-h-spoof');
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-c-h-spoof' }]));
  assert.equal(chats.slugify('h-spoof'), 'ck-c-h-spoof-2');
  assert.equal(chats.slugify('h'), 'ck-c-h');
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-h' }, { name: 'ck-c-h-x' }]));
  assert.equal(chats.slugify('h'), 'ck-c-h');
  assert.equal(chats.slugify('h-x'), 'ck-c-h-x-2');
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-h' }, { name: 'ck-c-h' }]));
  assert.equal(chats.slugify('h'), 'ck-c-h-2');
});

test('sendKey allows only the allowlist; sendInput strips newlines', () => {
  const { chats, log } = freshEnv();
  chats.createChat({ title: 'k', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, () => {});
  chats.sendKey('ck-k', 'esc');
  chats.sendKey('ck-k', 'y');
  assert.throws(() => chats.sendKey('ck-k', 'q'), /not allowed/);
  assert.throws(() => chats.sendKey('bad name', 'enter'), /bad name/);
  chats.sendInput('ck-k', 'line1\nline2');
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /send-keys -t =ck-k:0 Escape/);
  assert.match(calls, /send-keys -t =ck-k:0 -l line1 line2/);
  // session-level command (new-session) must stay window-unqualified (bare name, no =)
  assert.match(calls, /new-session -d -s ck-k /);
});

test('createChat accepts the trust dialog with Enter and only sends the prompt once the real REPL is ready', (t, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckchat-trust-'));
  const log = path.join(dir, 'tmux.log');
  const counter = path.join(dir, 'capture-count');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(counter, '0');
  // Stateful stub: the first 2 capture-pane calls render Claude Code's first-run
  // trust dialog (which also happens to contain a "❯"); only from the 3rd call on
  // does it render the real REPL footer marker.
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then
  n=$(cat "${counter}")
  n=$((n+1))
  echo "$n" > "${counter}"
  if [ "$n" -le 2 ]; then
    echo "Is this a project you created or one you trust?"
    echo "❯ 1. Yes, I trust this folder"
    echo "  2. No, exit"
  else
    echo "────────\n❯ \n────────\nmanual mode on · ← for agents"
  fi
fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  delete require.cache[require.resolve('../chats.js')];
  const chats = require('../chats.js');

  chats.createChat({ title: 'trust dialog', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'COCKPIT-E2E-OK' }, (err) => {
    assert.ifError(err);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    const enterIdx = calls.findIndex(l => /send-keys -t =ck-trust-dialog:0 Enter$/.test(l));
    const promptIdx = calls.findIndex(l => /pasted-text COCKPIT-E2E-OK/.test(l));
    assert.ok(enterIdx >= 0, 'Enter should have been sent to accept the trust dialog');
    assert.ok(promptIdx >= 0, 'the prompt should eventually be sent');
    assert.ok(enterIdx < promptIdx, 'Enter (accepting the trust dialog) must be sent before the real prompt');
    done();
  });
});

// Stub factory for the 2.1.259 trust layout: capture-pane calls 1..noFrames render the dialog with
// the cursor on "No, exit", calls noFrames+1..noFrames+yesFrames render it with the cursor on "Yes"
// (as it looks after our Down landed), and from then on the real REPL footer.
function trustNoFirstEnv(noFrames, yesFrames) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckchat-trust259-'));
  const log = path.join(dir, 'tmux.log');
  const counter = path.join(dir, 'capture-count');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(counter, '0');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then
  n=$(cat "${counter}")
  n=$((n+1))
  echo "$n" > "${counter}"
  if [ "$n" -le ${noFrames} ]; then
    echo "────────────────────────"
    echo " Accessing workspace:"
    echo " Quick safety check: Is this a project you created or one you trust?"
    echo " ❯ No, exit"
    echo "   Yes, I trust this folder"
    echo " Enter to confirm · Esc to cancel"
  elif [ "$n" -le ${noFrames + yesFrames} ]; then
    echo "────────────────────────"
    echo " Accessing workspace:"
    echo " Quick safety check: Is this a project you created or one you trust?"
    echo "   No, exit"
    echo " ❯ Yes, I trust this folder"
    echo " Enter to confirm · Esc to cancel"
  else
    echo "────────\n❯ \n────────\nmanual mode on · ← for agents"
  fi
fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  delete require.cache[require.resolve('../chats.js')];
  return { chats: require('../chats.js'), log };
}

test('createChat steps the 2.1.259 trust dialog down to Yes before Enter, never a bare Enter on "No, exit"', (t, done) => {
  const { chats, log } = trustNoFirstEnv(2, 2);
  chats.createChat({ title: 'trust no first', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'COCKPIT-E2E-OK' }, (err) => {
    assert.ifError(err);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    const downIdx = calls.findIndex(l => /send-keys -t =ck-trust-no-first:0 Down$/.test(l));
    const enterIdx = calls.findIndex(l => /send-keys -t =ck-trust-no-first:0 Enter$/.test(l));
    const promptIdx = calls.findIndex(l => /pasted-text COCKPIT-E2E-OK/.test(l));
    assert.ok(downIdx >= 0, 'Down must be sent to move the cursor off "No, exit"');
    assert.ok(enterIdx > downIdx, 'the first Enter must come AFTER Down — a bare Enter on "No, exit" kills the chat');
    // Down and Enter written back-to-back arrive in one stdin read and the TUI swallows the Enter:
    // a capture-pane (= a later tick) must sit between them.
    assert.ok(calls.slice(downIdx + 1, enterIdx).some(l => /^capture-pane /.test(l)), 'Enter must be sent on a later tick than Down, never in the same tick');
    assert.ok(promptIdx > enterIdx, 'the prompt is only typed once the dialog was accepted and the REPL footer appeared');
    done();
  });
});

test('createChat re-sends the trust answer while the dialog stays on screen', (t, done) => {
  // 9 "No" frames then 9 "Yes" frames (≈4.5s each): a keystroke that landed before the dialog was
  // interactive is dropped by the TUI, so both Down and Enter must be re-sent (TRUST_RESEND_TICKS = 6).
  const { chats, log } = trustNoFirstEnv(9, 9);
  chats.createChat({ title: 'trust resend', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'COCKPIT-E2E-OK' }, (err) => {
    assert.ifError(err);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    const promptIdx = calls.findIndex(l => /pasted-text COCKPIT-E2E-OK/.test(l));
    const downs = calls.filter(l => /send-keys -t =ck-trust-resend:0 Down$/.test(l)).length;
    const trustEnters = calls.slice(0, promptIdx).filter(l => /send-keys -t =ck-trust-resend:0 Enter$/.test(l)).length;
    const lastDown = calls.map((l, i) => /send-keys -t =ck-trust-resend:0 Down$/.test(l) ? i : -1).filter(i => i >= 0).pop();
    const firstEnter = calls.findIndex(l => /send-keys -t =ck-trust-resend:0 Enter$/.test(l));
    assert.ok(downs >= 2, 'expected Down to be re-sent while the frame still shows "No", got ' + downs);
    assert.ok(trustEnters >= 2, 'expected Enter to be re-sent while the frame still shows "Yes", got ' + trustEnters);
    assert.ok(firstEnter > lastDown, 'no Enter may be sent while the cursor is still on "No, exit"');
    done();
  });
});

test('createChat with ultracode:true prepends the keyword to the first prompt sent', (t, done) => {
  const { chats, dir, log } = freshEnv();
  chats.createChat({ title: 'ultra task', cwd: os.homedir(), model: 'sonnet', effort: 'medium', ultracode: true, prompt: 'do X' }, (err, chat) => {
    assert.ifError(err);
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
    assert.equal(reg[0].ultracode, true);
    assert.equal(fs.readFileSync(log + '.buffer', 'utf8'), 'ultracode\n\ndo X',
      'ultracode precedes the full prompt without flattening its lines');
    done();
  });
});

test('createChat with ultracode:true and empty prompt still sends "ultracode" as the first message', (t, done) => {
  const { chats, log } = freshEnv();
  chats.createChat({ title: 'ultra empty', cwd: os.homedir(), model: 'sonnet', effort: 'medium', ultracode: true, prompt: '' }, (err) => {
    assert.ifError(err);
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /pasted-text ultracode$/m);
    done();
  });
});

test('promptless ultracode creation retains metadata without sending an initial keyword', async () => {
  const { chats, dir, log } = freshEnv();
  const chat = await new Promise((resolve, reject) => chats.createChat({ title: 'ultra file', cwd: os.homedir(),
    model: 'sonnet', effort: 'medium', ultracode: true }, (error, value) => error ? reject(error) : resolve(value)));
  assert.equal(chat.ultracode, true);
  assert.equal(chats.isSettling(chat.name), true);
  // Observe the startup settle loop through the ready footer before checking input.
  const deadline = Date.now() + 10000;
  // The capture is async: the stub logs it before the loop has read the footer and finished.
  while (!fs.readFileSync(log, 'utf8').includes('capture-pane') || chats.isSettling(chat.name)) {
    assert.ok(Date.now() < deadline, 'startup settle loop did not run');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0];
  assert.equal(record.ultracode, true);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(record.firstPromptSentAt, undefined);
  assert.equal(chats.isSettling(chat.name), false);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /(?:send-keys .* -l |paste-buffer )/);
});

test('sendTermKeyAsync: literal text uses -l; named keys pass the allowlist; junk is rejected', async () => {
  const { chats, log } = freshEnv();
  chats.createChat({ title: 't', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, () => {});
  for (const spec of [{ t: 'text', v: 'x' }, { t: 'key', v: 'C-c' }, { t: 'key', v: 'Up' }, { t: 'key', v: 'BSpace' }, { t: 'key', v: 'M-b' }, { t: 'key', v: 'F5' }]) {
    await chats.sendTermKeyAsync('ck-t', spec);
  }
  await assert.rejects(chats.sendTermKeyAsync('ck-t', { t: 'key', v: 'Enter; rm -rf ~' }), /not allowed/);
  await assert.rejects(chats.sendTermKeyAsync('ck-t', { t: 'key', v: 'DoesNotExist' }), /not allowed/);
  await assert.rejects(chats.sendTermKeyAsync('bad name', { t: 'text', v: 'x' }), /bad name/);
  await assert.rejects(chats.sendTermKeyAsync('ck-t', { t: 'bogus', v: 'x' }), /bad key spec/);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /send-keys -t =ck-t:0 -l -- x/);
  assert.match(calls, /send-keys -t =ck-t:0 -- C-c$/m);
  assert.match(calls, /send-keys -t =ck-t:0 -- Up$/m);
  assert.match(calls, /send-keys -t =ck-t:0 -- BSpace$/m);
  assert.match(calls, /send-keys -t =ck-t:0 -- M-b$/m);
  assert.match(calls, /send-keys -t =ck-t:0 -- F5$/m);
  assert.doesNotMatch(calls, /rm -rf|DoesNotExist|bogus/);
});

test('sendTermKeyAsync: text is length-capped, empty text is a no-op', async () => {
  const { chats, log } = freshEnv();
  chats.createChat({ title: 'cap', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, () => {});
  await chats.sendTermKeyAsync('ck-cap', { t: 'text', v: 'A'.repeat(20000) });
  await chats.sendTermKeyAsync('ck-cap', { t: 'text', v: '' }); // no-op, no throw
  const line = fs.readFileSync(log, 'utf8').split('\n').find(l => / -l -- A+/.test(l));
  assert.ok(line, 'literal send present');
  const sent = line.split(' -l -- ')[1];
  assert.ok(sent.length <= 8192, 'text capped to 8192, got ' + sent.length);
});

test('killChat removes from registry', (t, done) => {
  const { chats, dir, log } = freshEnv();
  chats.createChat({ title: 'dead', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, () => {
    chats.listChats(); // exercises the shared list-sessions liveness snapshot
    chats.killChat('ck-dead');
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
    // kill ARCHIVES the record for the Closed-chats history instead of erasing it
    assert.equal(reg.length, 1);
    assert.ok(reg[0].closed > 0, 'killed chat carries a closed timestamp');
    const calls = fs.readFileSync(log, 'utf8');
    // list-sessions takes one global snapshot; kill-session remains window-unqualified.
    assert.match(calls, /list-sessions -F #\{session_name\}$/m);
    assert.match(calls, /kill-session -t =ck-dead$/m);
    assert.doesNotMatch(calls, /-session -t =ck-dead:0/);
    done();
  });
});

// Stub factory for a slow launch (e.g. Claude auto-updating itself on start, live 2026-09-06: the REPL
// footer appeared 90.3s after tmux new-session). capture-pane renders nothing for the first
// `blankFrames` calls, then the real REPL footer forever. readyAt = Infinity never renders it.
function slowLaunchEnv(blankFrames) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckchat-slow-'));
  const log = path.join(dir, 'tmux.log');
  const counter = path.join(dir, 'capture-count');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(counter, '0');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then
  n=$(cat "${counter}")
  n=$((n+1))
  echo "$n" > "${counter}"
  if [ "$n" -gt ${blankFrames} ]; then echo "────────\n❯ \n────────\nmanual mode on · ← for agents"; fi
fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  delete require.cache[require.resolve('../chats.js')];
  return { chats: require('../chats.js'), dir, log };
}

test('createChat never types the prompt blind: past the soft window it releases the caller as promptPending and delivers once the REPL footer appears', (t, done) => {
  process.env.CK_SETTLE_MAX_TICKS = '3';
  process.env.CK_SETTLE_HARD_MAX_TICKS = '40';
  t.after(() => { delete process.env.CK_SETTLE_MAX_TICKS; delete process.env.CK_SETTLE_HARD_MAX_TICKS; });
  const { chats, dir, log } = slowLaunchEnv(8);
  let cbs = 0;
  chats.createChat({ title: 'slow launch', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'COCKPIT-SLOW-OK' }, (err, chat) => {
    cbs++;
    assert.ifError(err);
    assert.equal(chat.promptPending, true, 'caller is released with promptPending once the soft window expires');
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /pasted-text COCKPIT-SLOW-OK/, 'the prompt must NOT be typed blind at the soft window');
    const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
    assert.equal(reg[0].pendingPrompt, 'COCKPIT-SLOW-OK', 'the prompt text is persisted while delivery is pending');
    assert.equal(reg[0].firstPromptSentAt, undefined);
    assert.equal(chats.isSettling(chat.name), true);
    const deadline = Date.now() + 25000;
    const poll = setInterval(() => {
      const calls = fs.readFileSync(log, 'utf8');
      // Delivery completes after asynchronous submission confirmation, not at paste time.
      if (!/pasted-text COCKPIT-SLOW-OK/.test(calls) || chats.isSettling(chat.name)) { if (Date.now() > deadline) { clearInterval(poll); done(new Error('prompt never delivered')); } return; }
      clearInterval(poll);
      const lines = calls.trim().split('\n');
      assert.ok(lines.filter(l => /^capture-pane/.test(l)).length > 8, 'the prompt is typed only after the footer frame was observed');
      assert.equal(lines.filter(l => /pasted-text COCKPIT-SLOW-OK/.test(l)).length, 1, 'typed exactly once');
      assert.equal(cbs, 1, 'callback fires exactly once');
      const after = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
      assert.equal(after[0].pendingPrompt, undefined, 'pendingPrompt is cleared on delivery');
      assert.ok(after[0].firstPromptSentAt >= after[0].createdAt, 'send is recorded before delayed hooks can arrive');
      assert.equal(chats.isSettling(chat.name), false);
      assert.equal(after[0].promptPending, undefined, 'promptPending never leaks into the registry');
      done();
    }, 50);
  });
});

test('createChat gives up at the hard cap without typing, and records promptUndelivered on the chat', (t, done) => {
  process.env.CK_SETTLE_MAX_TICKS = '2';
  process.env.CK_SETTLE_HARD_MAX_TICKS = '6';
  t.after(() => { delete process.env.CK_SETTLE_MAX_TICKS; delete process.env.CK_SETTLE_HARD_MAX_TICKS; });
  const { chats, dir, log } = slowLaunchEnv(Infinity);
  chats.createChat({ title: 'never ready', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'COCKPIT-NEVER' }, (err, chat) => {
    assert.ifError(err);
    assert.equal(chat.promptPending, true);
    const deadline = Date.now() + 15000;
    const poll = setInterval(() => {
      let reg;
      try { reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')); } catch (e) { return; }
      const rec = reg.find(c => c.name === chat.name);
      if (!rec || !rec.promptUndelivered) { if (Date.now() > deadline) { clearInterval(poll); done(new Error('hard cap never recorded')); } return; }
      clearInterval(poll);
      assert.equal(rec.pendingPrompt, 'COCKPIT-NEVER', 'the lost prompt text stays readable for manual recovery');
      assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /(?:-l COCKPIT-NEVER|paste-buffer )/, 'a prompt the REPL never became ready for is never typed');
      assert.match(fs.readFileSync(path.join(dir, 'error.log'), 'utf8'), /promptUndelivered ck-never-ready/);
      assert.equal(chats.clearPromptState('ck-never-ready'), true, 'manual input clears the markers');
      const after = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
      assert.equal(after.promptUndelivered, undefined);
      assert.equal(after.pendingPrompt, undefined);
      done();
    }, 50);
  });
});

test('createChat records promptUndelivered when send-keys fails after the footer appeared', (t, done) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckchat-sendfail-'));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then echo "────────\n❯ \n────────\n? for shortcuts"; fi
if [ "$1" = "send-keys" ] && [ "$3" = "=ck-vanish:0" ]; then exit 1; fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  process.env.COCKPIT_DIR = dir; process.env.CK_TMUX_BIN = stub; process.env.CK_TEST_CMD = 'sleep 5';
  delete require.cache[require.resolve('../chats.js')];
  const chats = require('../chats.js');
  chats.createChat({ title: 'vanish', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'GONE' }, (err, chat) => {
    assert.ifError(err);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
    assert.equal(rec.promptUndelivered, true, 'a failed send is never reported as delivered');
    assert.equal(rec.pendingPrompt, 'GONE');
    assert.match(fs.readFileSync(path.join(dir, 'error.log'), 'utf8'), /send-keys failed/);
    done();
  });
});

test('killChat cancels a settle loop still waiting to type the first prompt', (t, done) => {
  process.env.CK_SETTLE_MAX_TICKS = '2';
  process.env.CK_SETTLE_HARD_MAX_TICKS = '400';
  t.after(() => { delete process.env.CK_SETTLE_MAX_TICKS; delete process.env.CK_SETTLE_HARD_MAX_TICKS; });
  const { chats, dir, log } = slowLaunchEnv(6);
  chats.createChat({ title: 'killed early', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'TOO-LATE' }, (err, chat) => {
    assert.ifError(err);
    assert.equal(chat.promptPending, true);
    chats.killChat(chat.name);
    setTimeout(() => {
      const calls = fs.readFileSync(log, 'utf8');
      assert.doesNotMatch(calls, /(?:-l TOO-LATE|paste-buffer )/, 'no prompt may be typed into a chat the operator closed');
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
      assert.ok(rec.closed > 0);
      assert.equal(rec.promptUndelivered, undefined, 'a cancelled launch is not an undelivered one');
      done();
    }, 1500);
  });
});

test('tick overrides reject malformed or non-positive values', () => {
  process.env.CK_SETTLE_MAX_TICKS = '-5';
  process.env.CK_SETTLE_HARD_MAX_TICKS = '3abc';
  delete require.cache[require.resolve('../chats.js')];
  require('../chats.js');
  delete process.env.CK_SETTLE_MAX_TICKS; delete process.env.CK_SETTLE_HARD_MAX_TICKS;
  // loads without throwing and, with both overrides rejected, keeps the soft window strictly below the cap
  const { chats } = freshEnv();
  assert.ok(chats.createChat, 'module reloads with defaults');
});

test('killChat terminates the pane process and its children, not just the tmux session (Claude ignores tmux SIGHUP)', (t, done) => {
  // Live 2026-09-07: six chats killed via tmux kill-session left six `claude` processes running
  // for 4–7 days (~1.2 GB). The stub reports a real process-group leader (with a child, like the MCP
  // servers claude spawns) as the pane pid; killChat must reap the whole group.
  const { spawn } = require('child_process');
  const victim = spawn('sh', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true });
  victim.unref();
  t.after(() => { try { process.kill(-victim.pid, 'SIGKILL'); } catch (e) {} });
  const { chats, log, stub } = freshEnv();
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "capture-pane" ]; then echo "────────\n❯ \n────────\n? for shortcuts"; fi
if [ "$1" = "list-panes" ]; then echo "${victim.pid}"; fi
exit 0
`);
  const exited = new Promise(resolve => victim.on('exit', resolve));
  chats.createChat({ title: 'orphan', cwd: os.homedir(), model: 'sonnet', effort: 'medium' }, () => {
    setTimeout(() => {
      chats.killChat('ck-orphan');
      const calls = fs.readFileSync(log, 'utf8');
      assert.match(calls, /list-panes -t =ck-orphan -F #\{pane_pid\}/, 'pane pid is read before the session is killed');
      assert.match(calls, /kill-session -t =ck-orphan$/m);
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('pane process still alive after 3s')), 3000));
      Promise.race([exited, timeout]).then(() => {
        // the child `sleep` must be gone too — it shares the group
        const { execSync } = require('child_process');
        const kids = execSync('pgrep -P ' + victim.pid + ' || true', { encoding: 'utf8' }).trim();
        assert.equal(kids, '', 'children of the pane process are terminated with it');
        done();
      }).catch(done);
    }, 200);
  });
});

test('reconcilePendingPrompts flags restart-orphaned pending prompts as undelivered, keeps the text, skips closed/active ones', () => {
  const { chats, dir } = freshEnv();
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    { name: 'ck-orphaned', title: 'o', cwd: os.homedir(), model: 'sonnet', effort: 'medium', createdAt: 1, pendingPrompt: 'lost on restart' },
    { name: 'ck-closed', title: 'c', cwd: os.homedir(), model: 'sonnet', effort: 'medium', createdAt: 1, pendingPrompt: 'x', closed: 5 },
    { name: 'ck-done', title: 'd', cwd: os.homedir(), model: 'sonnet', effort: 'medium', createdAt: 1, startupQuestion: 2 },
  ]));
  assert.deepEqual(chats.reconcilePendingPrompts(), ['ck-orphaned']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[2].startupQuestion, undefined, 'no loop is left to clear a startup question');
  const reg = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'));
  assert.equal(reg[0].promptUndelivered, true);
  assert.equal(reg[0].pendingPrompt, 'lost on restart', 'text retained for manual recovery');
  assert.equal(reg[1].promptUndelivered, undefined, 'closed records are left alone');
  assert.equal(reg[2].promptUndelivered, undefined);
  assert.match(fs.readFileSync(path.join(dir, 'error.log'), 'utf8'), /promptUndelivered ck-orphaned \(delivery interrupted by a cockpit restart\)/);
  assert.deepEqual(chats.reconcilePendingPrompts(), [], 'idempotent');
});

test('clearPromptState cancels a settle loop still waiting, so manual recovery is never followed by an automatic second send', (t, done) => {
  process.env.CK_SETTLE_MAX_TICKS = '2';
  process.env.CK_SETTLE_HARD_MAX_TICKS = '400';
  t.after(() => { delete process.env.CK_SETTLE_MAX_TICKS; delete process.env.CK_SETTLE_HARD_MAX_TICKS; });
  const { chats, dir, log } = slowLaunchEnv(6);
  chats.createChat({ title: 'recovered', cwd: os.homedir(), model: 'sonnet', effort: 'medium', prompt: 'AUTO-COPY' }, (err, chat) => {
    assert.ifError(err);
    assert.equal(chat.promptPending, true);
    assert.equal(chats.clearPromptState(chat.name), true);
    setTimeout(() => {
      assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /(?:-l AUTO-COPY|paste-buffer )/, 'the automatic delivery must not fire after manual recovery');
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
      assert.equal(rec.pendingPrompt, undefined);
      assert.equal(rec.promptUndelivered, undefined, 'the cancelled loop must not re-mark the chat undelivered later');
      done();
    }, 1500);
  });
});

test('loadChatsStrict: missing file is an empty registry, unreadable/corrupt registry throws (loadChats swallows both)', () => {
  const { chats, dir } = freshEnv();
  assert.deepEqual(chats.loadChatsStrict(), []);
  fs.writeFileSync(path.join(dir, 'chats.json'), '{not json');
  assert.throws(() => chats.loadChatsStrict(), /JSON|Unexpected/);
  assert.deepEqual(chats.listChats(), [], 'the lenient reader still degrades to []');
  fs.writeFileSync(path.join(dir, 'chats.json'), '{"a":1}');
  assert.throws(() => chats.loadChatsStrict(), /not an array/);
});

test('screen joined option adds -J only for opting-in MCP callers', () => {
  const { chats, dir, log } = freshEnv();
  try {
    chats.screen('ck-test', 300);
    chats.screen('ck-test', 300, { joined: true });
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(!calls[0].includes('-J'));
    assert.match(calls[1], /capture-pane -p -e -J -t =ck-test:0 -S -300/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('short Hermes create refuses a draft that appears before settle delivery', async t => {
  const { chats, dir, log, stub } = freshEnv();
  const frame = path.join(dir, 'draft-frame');
  fs.writeFileSync(frame, '────────\n❯ Alex draft\n────────\n? for shortcuts');
  fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"\nif [ "$1" = "capture-pane" ]; then cat "${frame}"; fi\nexit 0\n`);
  await new Promise((resolve, reject) => chats.createChat({title:'draft test', cwd:os.homedir(), model:'haiku',
    prompt:'hello', createdBy:{scope:'hermes',id:'h'}, namePrefix:'ck-h-'}, e => e ? reject(e) : resolve()));
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')))[0];
  assert.equal(rec.pendingPrompt, 'hello'); assert.equal(rec.promptUndeliveredReason, 'draft present');
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /(?:send-keys .* -l |paste-buffer )/);
});

for (const scope of ['ui', 'hermes']) {
  test(`short ${scope} initial prompt refuses Enter when a permission dialog replaces the input after typing`, { timeout: 5000 }, async t => {
    const { chats, dir, log, stub } = freshEnv();
    const pasted = path.join(dir, 'pasted');
    fs.writeFileSync(stub, `#!/bin/bash
 echo "$@" >> "${log}"
 if [ "$1" = "load-buffer" ]; then cp "$4" "${pasted}.buffer"; fi
 if [ "$1" = "paste-buffer" ]; then mv "${pasted}.buffer" "${pasted}"; fi
 if [ "$1" = "capture-pane" ]; then
   if [ -f "${pasted}" ]; then
     echo "Do you want to proceed?"
     echo "❯ 1. Yes"
     echo "  2. No"
     echo "Enter to confirm · Esc to cancel"
   else
     echo "────────\n❯ \n────────\n? for shortcuts"
   fi
 fi
 exit 0
`, { mode: 0o755 });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chat = await new Promise((resolve, reject) => chats.createChat({ title: 'late dialog', cwd: os.homedir(), model: 'haiku', prompt: 'hello', createdBy: { scope, id: 'test' } }, (error, row) => error ? reject(error) : resolve(row)));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(fs.readFileSync(pasted, 'utf8'), 'hello', 'the short prompt reached the input buffer');
    const typed = calls.findIndex(line => line.startsWith('paste-buffer '));
    assert.ok(typed >= 0);
    assert.ok(calls.slice(typed + 1).some(line => line.startsWith('capture-pane ')), 'the guard recaptures after typing');
    assert.ok(!calls.some(line => /^send-keys .* Enter$/.test(line)), 'no Enter may accept the late dialog');
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(row => row.name === chat.name);
    assert.equal(record.promptUndelivered, true);
    assert.equal(record.pendingPrompt, 'hello');
    assert.equal(record.firstPromptSentAt, undefined);
  });
}

test('agy create delivers its first prompt once through the original literal-key path', async t => {
  const { chats, dir, log, stub } = freshEnv();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Only Antigravity's real prompt screen is readiness: the stub draws it.
  const ready = path.join(__dirname, 'fixtures/agy-1.5.28-repl.txt');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = capture-pane ]; then cat '${ready}'; fi\nexit 0\n`, { mode: 0o755 });
  const chat = await new Promise((resolve, reject) => chats.createChat({
    title: 'agy first prompt', cwd: os.homedir(), provider: 'agy', prompt: 'hello agy',
  }, (error, result) => error ? reject(error) : resolve(result)));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter(line => line.startsWith('send-keys ')), [
    `send-keys -t =${chat.name}:0 -l hello agy`, `send-keys -t =${chat.name}:0 Enter`,
  ]);
  assert.equal(calls.some(line => /^(load-buffer|paste-buffer) /.test(line)), false);
  const record = chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.ok(record.firstPromptSentAt);
  assert.equal(record.pendingPrompt, undefined);
  assert.equal(record.promptUndelivered, undefined);
});
