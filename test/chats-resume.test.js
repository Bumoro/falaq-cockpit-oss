// chats-resume.test.js — relaunching a chat whose tmux pane died (Mac restart).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

// The production settle timer is unref'd. Node 20/22 can exit before its callback in isolation.
test.beforeEach(t => {
  const deadline = setTimeout(() => assert.fail('chat did not settle'), 90000);
  t.after(() => clearTimeout(deadline));
});

const SID = '0f2c1a4e-7b3d-4c55-9a10-1234567890ab';

function freshEnv(records, { alive = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckres-'));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"
if [ "$1" = "list-sessions" ]; then ${alive.map(n => `echo ${n}; `).join('')}exit 0; fi
if [ "$1" = "capture-pane" ]; then echo "────────\n❯ \n────────\n? for shortcuts"; fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  const transcript = path.join(dir, SID + '.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  const base = { cwd: os.homedir(), model: 'opus', effort: 'medium', provider: 'claude', profile: 'dev', createdAt: 1 };
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(records.map(r => ({ ...base, ...r,
    transcriptPath: r.transcriptPath === 'SID' ? transcript : r.transcriptPath }))));
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  delete process.env.CK_TEST_CMD;
  delete require.cache[require.resolve('../chats.js')];
  return { chats: require('../chats.js'), dir, log, stub };
}
const newSession = log => fs.readFileSync(log, 'utf8').split('\n').find(l => l.startsWith('new-session'));

test('resume relaunches a dead chat with claude --resume <session-id> under the same name and cwd', (t, done) => {
  const { chats, log, dir } = freshEnv([{ name: 'ck-old-work', transcriptPath: 'SID', promptUndelivered: true }]);
  chats.resumeChat('ck-old-work', (err, chat) => {
    try {
      assert.ifError(err);
      assert.equal(chat.resumed, 'transcript');
      const line = newSession(log);
      assert.match(line, /-s ck-old-work\b/);
      assert.match(line, new RegExp('-c ' + os.homedir() + ' '));
      assert.match(line, /-e CK_CHAT=ck-old-work\b/);
      assert.match(line, new RegExp("claude --resume '" + SID + "' --model 'opus' --effort 'medium'"));
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0];
      assert.ok(rec.resumedAt, 'resumedAt stamped');
      assert.ok(!rec.promptUndelivered, 'stale undelivered badge cleared');
      done();
    } catch (e) { done(e); }
  });
});

test('resume without a transcript relaunches fresh and types the undelivered first prompt', (t, done) => {
  const { chats, log } = freshEnv([{ name: 'ck-lost-prompt', pendingPrompt: 'ultracode\n\ncontinue the work' }]);
  chats.resumeChat('ck-lost-prompt', (err, chat) => {
    try {
      assert.ifError(err);
      assert.equal(chat.resumed, 'prompt');
      assert.doesNotMatch(newSession(log), /--resume/);
      assert.equal(fs.readFileSync(log + '.buffer', 'utf8'), 'ultracode\n\ncontinue the work');
      done();
    } catch (e) { done(e); }
  });
});

test('resume with a transcript AND an undelivered prompt resumes, then types the prompt', (t, done) => {
  const { chats, log } = freshEnv([{ name: 'ck-both', transcriptPath: 'SID', pendingPrompt: 'finish the task' }]);
  chats.resumeChat('ck-both', (err) => {
    try {
      assert.ifError(err);
      assert.match(newSession(log), /--resume/);
      assert.match(fs.readFileSync(log, 'utf8'), /pasted-text finish the task/);
      done();
    } catch (e) { done(e); }
  });
});

test('resume refuses running, closed, safe-mode, non-Claude and empty chats', async () => {
  const cases = [
    [{ name: 'ck-running', transcriptPath: 'SID' }, 409, { alive: ['ck-running'] }],
    [{ name: 'ck-closed', transcriptPath: 'SID', closed: 5 }, 404],
    [{ name: 'ck-safe', transcriptPath: 'SID', profile: 'nondev' }, 400],
    [{ name: 'ck-codex', transcriptPath: 'SID', provider: 'codex' }, 400],
    [{ name: 'ck-empty' }, 400],
    [{ name: 'ck-bad-model', transcriptPath: 'SID', model: 'opus; rm -rf ~' }, 400],
  ];
  for (const [rec, status, opts] of cases) {
    const { chats, log } = freshEnv([rec], opts);
    const err = await new Promise(r => chats.resumeChat(rec.name, e => r(e)));
    assert.ok(err, rec.name + ' must be refused');
    assert.equal(err.status, status, rec.name + ': ' + err.message);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(calls, /new-session/, rec.name + ' must not launch');
  }
});

for (const cursor of ['❯ Yes, I trust this folder', '> No, exit']) {
  test(`resume sends zero keys for quoted dialog text with ${cursor} and a real footer`, { timeout: 7000 }, async t => {
    const { chats, log, dir, stub } = freshEnv([{ name: 'ck-quoted-dialog', transcriptPath: 'SID' }]);
    const frame = path.join(dir, 'frame');
    fs.writeFileSync(frame, `Do you trust the files in this folder?\nYes, proceed\n${cursor}\n\n────────\n❯ \n────────\n · ← for agents\n`);
    fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"\nif [ "$1" = "capture-pane" ]; then cat "${frame}"; fi\nexit 0\n`);
    t.after(() => { chats.killChat('ck-quoted-dialog'); fs.rmSync(dir, { recursive: true, force: true }); });
    const chat = await new Promise((resolve, reject) => chats.resumeChat('ck-quoted-dialog', (err, chat) => err ? reject(err) : resolve(chat)));
    assert.equal(chat.resumed, 'transcript');
    // Cover the first tick and the 3-second trust resend window of the background loop.
    await new Promise(resolve => setTimeout(resolve, 4500));
    const calls = fs.readFileSync(log, 'utf8');
    assert.match(calls, /capture-pane/);
    assert.doesNotMatch(calls, /(?:send-keys|paste-buffer)/, 'a resumed live REPL must receive zero keystrokes');
    assert.equal(calls.split('\n').filter(line => line.startsWith('capture-pane ')).length, 1,
      'readiness ends the settle loop on its first capture');
  });
}

for (const [label, prompt, frame, reason] of [
  ['draft', 'continue', '────────\n❯ my draft\n────────\n? for shortcuts', 'draft present'],
  ['stored control', 'bad\x9btext', '────────\n❯ \n────────\n? for shortcuts', 'control characters are not allowed'],
  ['running', 'continue', '────────\n❯ \n────────\n? for shortcuts\nesc to interrupt', 'chat is not idle'],
]) test('resume settle refuses ' + label, async t => {
  const { chats, dir, log, stub } = freshEnv([{ name: 'ck-h-pending', pendingPrompt: prompt, createdBy: {scope:'hermes',id:'h'} }]);
  const frameFile = path.join(dir, 'frame'); fs.writeFileSync(frameFile, frame);
  fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"
if [ "$1" = "load-buffer" ]; then cp "$4" "${log}.buffer"; fi
if [ "$1" = "paste-buffer" ]; then printf 'pasted-text '; cat "${log}.buffer"; printf '\n'; fi >> "${log}"\nif [ "$1" = "capture-pane" ]; then cat "${frameFile}"; fi\nexit 0\n`);
  await new Promise((resolve, reject) => chats.resumeChat('ck-h-pending', e => e ? reject(e) : resolve()));
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')))[0];
  assert.equal(rec.pendingPrompt, prompt); assert.equal(rec.promptUndelivered, true);
  assert.equal(rec.promptUndeliveredReason, reason);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /(?:send-keys .* -l |paste-buffer )/);
});

test('chat shells drop stale launchd state and bound descendant processes', { skip: !['darwin', 'linux'].includes(process.platform) }, async t => {
  const { chats, dir, stub } = freshEnv([{ name: 'ck-old', transcriptPath: 'SID' }]);
  t.after(() => { delete process.env.CK_TEST_CMD; fs.rmSync(dir, { recursive: true, force: true }); });
  process.env.CK_TEST_CMD = 'printf "%s " "${CK_LAUNCHD-unset}"; /bin/bash -c "ulimit -Su"';
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('echo "$@"', `if [ "$1" = new-session ]; then
    CK_LAUNCHD=1 ${process.platform === 'darwin' ? '/bin/zsh -f' : '/bin/bash'} -c "\${!#}" >> "${dir}/limits"
    CK_LAUNCHD=1 /bin/sh -c "\${!#}" >> "${dir}/limits"
    if [ -x /bin/dash ]; then CK_LAUNCHD=1 /bin/dash -c "\${!#}" >> "${dir}/limits"; fi
    CK_LAUNCHD=1 /bin/bash -c "ulimit -Su 1024; \${!#}" >> "${dir}/limits"
  fi`));
  await new Promise((resolve, reject) => chats.resumeChat('ck-old', e => e ? reject(e) : resolve()));
  await new Promise((resolve, reject) => chats.createChat({ title: 'bounded', cwd: os.homedir(), profile: 'dev', model: 'haiku', effort: 'low' }, e => e ? reject(e) : resolve()));
  const inherited = require('child_process').execFileSync('/bin/bash', ['-c', 'ulimit -Su'], { encoding: 'utf8' }).trim();
  const expected = 'unset ' + (inherited === 'unlimited' ? 1536 : Math.min(Number(inherited), 1536));
  const limits = [expected, expected, ...(fs.existsSync('/bin/dash') ? [expected] : []), 'unset 1024'];
  assert.deepEqual(fs.readFileSync(path.join(dir, 'limits'), 'utf8').trim().split('\n'), [...limits, ...limits]);
});

test('Cockpit create and resume scrub shell environment at launch without granting rg eligibility', async t => {
  const old = Object.fromEntries(['RIPGREP_CONFIG_PATH', 'GREP_OPTIONS', 'BASH_ENV', 'ENV', 'CLAUDE_CODE_SHELL_PREFIX', 'CLAUDE_CODE_SHELL', 'ZDOTDIR', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'SHELL'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { RIPGREP_CONFIG_PATH: '/tmp/hostile-rg-config', GREP_OPTIONS: '--pre=/bin/echo', BASH_ENV: '/tmp/ck-nonexistent-bash-env', ENV: '/tmp/ck-nonexistent-env', CLAUDE_CODE_SHELL_PREFIX: '/tmp/ck-nonexistent-test', CLAUDE_CODE_SHELL: '/tmp/ck-nonexistent-test', ZDOTDIR: '/tmp/ck-nonexistent-test', DYLD_INSERT_LIBRARIES: '/tmp/ck-nonexistent-test', DYLD_LIBRARY_PATH: '/tmp/ck-nonexistent-test', SHELL: '/bin/zsh' });
  t.after(() => { for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const { chats, dir, stub, log } = freshEnv([{ name: 'ck-old-env', transcriptPath: 'SID' }]);
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('echo "$@"', `if [ "$1" = new-session ]; then env > "${dir}/launch-env"; fi\necho "$@"`));
  const resume = await new Promise((resolve, reject) => chats.resumeChat('ck-old-env', (e, c) => e ? reject(e) : resolve(c)));
  assert.equal(resume.envScrubbed, true);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'launch-env'), 'utf8'), /^(RIPGREP_CONFIG_PATH|GREP_OPTIONS|BASH_ENV|ENV|CLAUDE_CODE_SHELL_PREFIX|CLAUDE_CODE_SHELL|ZDOTDIR|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH)=/m);
  const created = await new Promise((resolve, reject) => chats.createChat({ title: 'scrubbed', cwd: os.homedir(), profile: 'dev', model: 'haiku', effort: 'low' }, (e, c) => e ? reject(e) : resolve(c)));
  assert.equal(created.envScrubbed, true);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'launch-env'), 'utf8'), /^(RIPGREP_CONFIG_PATH|GREP_OPTIONS|BASH_ENV|ENV|CLAUDE_CODE_SHELL_PREFIX|CLAUDE_CODE_SHELL|ZDOTDIR|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH)=/m);
  const launches = fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('new-session'));
  assert.equal(launches.length, 2);
  for (const launch of launches) assert.match(launch, /unset RIPGREP_CONFIG_PATH GREP_OPTIONS BASH_ENV ENV CLAUDE_CODE_SHELL_PREFIX CLAUDE_CODE_SHELL ZDOTDIR DYLD_INSERT_LIBRARIES DYLD_LIBRARY_PATH;/);
  assert.match(fs.readFileSync(path.join(dir, 'launch-env'), 'utf8'), /^SHELL=\/bin\/zsh$/m);
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')));
  assert.ok(records.every(row => row.envScrubbed === true));
  const { classifyReadOnly } = require('../readonly-classifier');
  fs.writeFileSync(path.join(dir, 'needle.txt'), 'needle');
  assert.equal(classifyReadOnly({ name: 'Bash', input: { command: 'rg needle needle.txt' } }, { cwd: dir, workspaceRoot: dir, envScrubbed: records[1].envScrubbed }).readonly, false);
});

test('settle capture failure stores only pane unavailable', async () => {
  const { chats, dir, stub } = freshEnv([{ name: 'ck-capture-fail', transcriptPath: 'SID', pendingPrompt: 'hello' }]);
  fs.writeFileSync(stub, fs.readFileSync(stub, 'utf8').replace('echo "$@"', 'case "$*" in *"-S -200"*) exit 1;; esac\necho "$@"'));
  await new Promise((resolve, reject) => chats.resumeChat('ck-capture-fail', (e, c) => e ? reject(e) : resolve(c)));
  const row = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')))[0];
  assert.equal(row.promptUndeliveredReason, 'pane unavailable');
});
