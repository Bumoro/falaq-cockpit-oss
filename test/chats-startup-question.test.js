const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DIALOG = '─'.repeat(40) + '\n Pick a theme\n ❯ 1. Dark\n   2. Light\n enter to confirm · esc to cancel\n';
const REPL = fs.readFileSync(path.join(__dirname, 'fixtures/first-prompt-startup-manual-v2.1.291.txt'), 'utf8');
const AGY_REPL = fs.readFileSync(path.join(__dirname, 'fixtures/agy-1.5.28-repl.txt'), 'utf8');
const AGY_TRUST = fs.readFileSync(path.join(__dirname, 'fixtures/agy-1.5.28-trust.txt'), 'utf8');
const PARTIAL = DIALOG.split('\n').slice(0, 2).join('\n') + '\n';

// A settle loop over a stub tmux whose pane is a file the test rewrites; every tmux call is logged.
async function settle(t, { env = {}, provider = 'claude', firstPrompt, initialPane = DIALOG, firstFrame } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-startup-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD', 'CK_SETTLE_MAX_TICKS', 'CK_SETTLE_HARD_MAX_TICKS', ...Object.keys(env)];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pane = text => fs.writeFileSync(path.join(dir, 'pane'), text);
  pane(initialPane);
  if (firstFrame) fs.writeFileSync(path.join(dir, 'once'), firstFrame);
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/tmux.log'\nif [ "$1" = capture-pane ]; then if [ -f '${dir}/once' ]; then cat '${dir}/once'; rm '${dir}/once'; else cat '${dir}/pane'; fi; fi\n`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 30', ...env });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  const started = Date.now();
  const created = new Promise((resolve, reject) => chats.createChat({ title: 'startup', cwd: os.homedir(), provider, model: provider === 'agy' ? 'antigravity' : 'haiku', effort: 'low', prompt: firstPrompt },
    (err, result) => err ? reject(err) : resolve({ ...result, answeredAfter: Date.now() - started })));
  chat = firstPrompt ? { name: JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0].name } : await created;
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
  const until = async (ok, ms = 5000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 100)); return ok(); };
  const log = () => { try { return fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8'); } catch (_) { return ''; } };
  return { chats, chat, created, pane, record, until, log };
}

test('reaching the REPL clears the startup question at once', async t => {
  const s = await settle(t);
  // The stub tmux lists no sessions: a settling chat is still alive, never "ended".
  assert.equal(s.chats.listChats().find(c => c.name === s.chat.name).alive, true);
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
  s.pane(REPL);
  assert.ok(await s.until(() => s.record().startupQuestion === undefined));
  assert.equal(s.chats.isSettling(s.chat.name), false);
});

test('a loop that gives up while the dialog is still up keeps the chat at its question', async t => {
  const s = await settle(t, { env: { CK_SETTLE_MAX_TICKS: '1', CK_SETTLE_HARD_MAX_TICKS: '4' } });
  assert.ok(await s.until(() => !s.chats.isSettling(s.chat.name)));
  assert.ok(Number.isFinite(s.record().startupQuestion));
});

test('Antigravity never gets its first prompt typed into a startup dialog', async t => {
  const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report' });
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
  await new Promise(r => setTimeout(r, 1500));
  assert.doesNotMatch(s.log(), /Make the report|^send-keys .*-l /m);
  assert.equal(s.record().pendingPrompt, 'Make the report');
});

test('the create request is released at the soft window even while delivery is still being confirmed', async t => {
  // A ready REPL whose Enter never lands: confirmation runs for 12s, the caller is answered at ~1s.
  const s = await settle(t, { env: { CK_SETTLE_MAX_TICKS: '2', CK_SETTLE_HARD_MAX_TICKS: '400' }, firstPrompt: 'Make the report' });
  s.pane(REPL);
  const answered = await s.created;
  assert.equal(answered.promptPending, true);
  assert.ok(answered.answeredAfter < 4000, `answered after ${answered.answeredAfter}ms`);
  assert.equal(s.chats.isSettling(s.chat.name), true, 'delivery is still settling');
  // Ending the chat wins over the running confirmation: the loop stops and sends nothing more.
  s.chats.killChat(s.chat.name);
  assert.equal(s.chats.isSettling(s.chat.name), false);
  const sent = s.log().split('\n').filter(row => /^send-keys /.test(row)).length;
  await new Promise(r => setTimeout(r, 5000));
  assert.equal(s.log().split('\n').filter(row => /^send-keys /.test(row)).length, sent, 'no Enter retry after the kill');
});

test('an ANSI-coloured unknown startup dialog is still a question', async t => {
  const s = await settle(t);
  s.pane('\x1b[2m' + '─'.repeat(40) + '\x1b[0m\n \x1b[1mPick a theme\x1b[0m\n \x1b[36m❯ 1. Dark\x1b[0m\n   2. Light\n \x1b[2menter\x1b[0m to confirm · \x1b[2mesc\x1b[0m to cancel\n');
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
});

// What a settle loop leaves behind is cleared by the first evidence the chat moved on.
function registry(t, records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-reconcile-'));
  const saved = process.env.COCKPIT_DIR;
  process.env.COCKPIT_DIR = dir;
  t.after(() => { if (saved === undefined) delete process.env.COCKPIT_DIR; else process.env.COCKPIT_DIR = saved; delete require.cache[require.resolve('../chats')]; fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(records));
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  return { chats, rec: name => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === name) };
}

test('the first message counts as delivered only when the session got that message in this launch', t => {
  const msg = 'Make the weekly report for the Acme store';
  const r = registry(t, [
    { name: 'ck-lost', createdAt: 100, pendingPrompt: msg, promptUndelivered: true, promptUndeliveredReason: 'Enter not accepted; prompt left in input box', startupQuestion: 2 },
    { name: 'ck-other', createdAt: 100, pendingPrompt: msg, promptUndelivered: true },
    { name: 'ck-resumed', createdAt: 100, resumedAt: 1000, pendingPrompt: msg, promptUndelivered: true, startupQuestion: 900 },
  ]);
  assert.equal(r.chats.reconcileStartup('ck-lost', { session: { sessionId: 'sid', lastActivityAt: 150 } }), true, 'a real session of this launch ends the question only');
  assert.equal(r.rec('ck-lost').startupQuestion, undefined);
  assert.equal(r.rec('ck-lost').promptUndelivered, true);
  assert.equal(r.chats.reconcileStartup('ck-lost', { session: { sessionId: 'sid', lastActivityAt: 160, lastPromptAt: 160, lastPrompt: '  Make the weekly\nreport for the Acme store ' } }), true);
  const rec = r.rec('ck-lost');
  assert.deepEqual([rec.pendingPrompt, rec.promptUndelivered, rec.promptUndeliveredReason, rec.firstPromptSentAt], [undefined, undefined, undefined, 160]);
  assert.equal(r.chats.reconcileStartup('ck-lost', { session: { sessionId: 'sid', lastPromptAt: 160, lastPrompt: msg } }), false, 'idempotent');
  // (b) a different message typed in the terminal: the first message is still not sent.
  r.chats.reconcileStartup('ck-other', { session: { sessionId: 's2', lastActivityAt: 170, lastPromptAt: 170, lastPrompt: 'something else' } });
  assert.equal(r.rec('ck-other').promptUndelivered, true);
  assert.equal(r.rec('ck-other').firstPromptSentAt, undefined);
  // Only the first sentence typed: a 26-character prefix is not the message.
  r.chats.reconcileStartup('ck-other', { session: { sessionId: 's2', lastActivityAt: 180, lastPromptAt: 180, lastPrompt: 'Make the weekly report for' } });
  assert.equal(r.rec('ck-other').promptUndelivered, true, 'a short prefix keeps the recovery copy');
  // (a) a resumed chat keeps its session: prompts and activity from before resumedAt say nothing.
  assert.equal(r.chats.reconcileStartup('ck-resumed', { session: { sessionId: 'old', lastActivityAt: 900, lastPromptAt: 900, lastPrompt: msg } }), false);
  assert.equal(r.rec('ck-resumed').startupQuestion, 900);
  assert.equal(r.rec('ck-resumed').promptUndelivered, true);
});

test('Claude confirms a message longer than its 140-character hook copy against the transcript; Codex needs the whole text', t => {
  const long = 'Write the quarterly report. '.repeat(8).trim();
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-projects-'));
  const savedProjects = process.env.CK_PROJECTS_DIR;
  process.env.CK_PROJECTS_DIR = projects;
  t.after(() => { if (savedProjects === undefined) delete process.env.CK_PROJECTS_DIR; else process.env.CK_PROJECTS_DIR = savedProjects; fs.rmSync(projects, { recursive: true, force: true }); });
  const transcript = text => {
    const file = path.join(projects, 'p' + Math.random().toString(36).slice(2) + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: text }, timestamp: '2026-12-11T10:00:00Z', uuid: 'u1' }) + '\n');
    return file;
  };
  const r = registry(t, [
    { name: 'ck-cl', createdAt: 1, pendingPrompt: long, promptUndelivered: true },
    { name: 'ck-cx', provider: 'codex', createdAt: 1, pendingPrompt: long, promptUndelivered: true },
  ]);
  // Same 140-character opening, different tail: not the first message.
  r.chats.reconcileStartup('ck-cl', { session: { sessionId: 's1', lastActivityAt: 4, lastPromptAt: 4, lastPrompt: long.slice(0, 140), transcriptPath: transcript(long.slice(0, 140) + ' and nothing else.') } });
  assert.equal(r.rec('ck-cl').promptUndelivered, true, 'a different tail keeps the markers');
  // An unreadable transcript keeps the recovery copy.
  r.chats.reconcileStartup('ck-cl', { session: { sessionId: 's1', lastActivityAt: 4, lastPromptAt: 4, lastPrompt: long.slice(0, 140), transcriptPath: path.join(projects, 'missing.jsonl') } });
  assert.equal(r.rec('ck-cl').promptUndelivered, true, 'fail-safe without the transcript');
  r.chats.reconcileStartup('ck-cx', { session: { sessionId: 'r1', lastActivityAt: 5, lastPromptAt: 5, lastPrompt: long.slice(0, 25) } });
  assert.equal(r.rec('ck-cx').promptUndelivered, true, 'Codex: a 25-character prefix keeps the markers');
  r.chats.reconcileStartup('ck-cx', { session: { sessionId: 'r1', lastActivityAt: 6, lastPromptAt: 6, lastPrompt: long.slice(0, 140) } });
  assert.equal(r.rec('ck-cx').promptUndelivered, true, 'Codex rollouts keep the whole text');
  r.chats.reconcileStartup('ck-cl', { session: { sessionId: 's1', lastActivityAt: 5, lastPromptAt: 5, lastPrompt: long.slice(0, 139) } });
  assert.equal(r.rec('ck-cl').promptUndelivered, true, 'Claude: shorter than the hook cap is not a truncation');
  r.chats.reconcileStartup('ck-cl', { session: { sessionId: 's1', lastActivityAt: 6, lastPromptAt: 6, lastPrompt: long.slice(0, 140), transcriptPath: transcript(long) }, confirm: false });
  assert.equal(r.rec('ck-cl').promptUndelivered, true, 'the lightweight path never reads transcripts');
  r.chats.reconcileStartup('ck-cl', { session: { sessionId: 's1', lastActivityAt: 6, lastPromptAt: 6, lastPrompt: long.slice(0, 140), transcriptPath: transcript(long) } });
  assert.equal(r.rec('ck-cl').promptUndelivered, undefined, 'the transcript has the whole message');
  // A message of exactly 140 characters equal to the hook copy is still inconclusive without the transcript.
  const exact = long.slice(0, 140);
  const r2 = registry(t, [{ name: 'ck-ex', createdAt: 1, pendingPrompt: exact, promptUndelivered: true }]);
  r2.chats.reconcileStartup('ck-ex', { session: { sessionId: 's3', lastActivityAt: 7, lastPromptAt: 7, lastPrompt: exact, transcriptPath: path.join(projects, 'none.jsonl') } });
  assert.equal(r2.rec('ck-ex').promptUndelivered, true);
  r2.chats.reconcileStartup('ck-ex', { session: { sessionId: 's3', lastActivityAt: 8, lastPromptAt: 8, lastPrompt: exact, transcriptPath: transcript(exact) } });
  assert.equal(r2.rec('ck-ex').promptUndelivered, undefined);
  // The hook can run before Claude writes the turn: a later read of the same prompt must see it.
  const r3 = registry(t, [{ name: 'ck-late', createdAt: 1, pendingPrompt: long, promptUndelivered: true }]);
  const lateFile = transcript('an earlier message');
  const session = { sessionId: 's4', lastActivityAt: 9, lastPromptAt: 9, lastPrompt: long.slice(0, 140), transcriptPath: lateFile };
  r3.chats.reconcileStartup('ck-late', { session });
  assert.equal(r3.rec('ck-late').promptUndelivered, true, 'the turn is not in the transcript yet');
  fs.appendFileSync(lateFile, JSON.stringify({ type: 'user', message: { role: 'user', content: long }, timestamp: '2026-12-11T10:01:00Z', uuid: 'u2' }) + '\n');
  r3.chats.reconcileStartup('ck-late', { session });
  assert.equal(r3.rec('ck-late').promptUndelivered, undefined, 'the appended turn is read on the next reconcile');
});

test('a startup question clears on a real session or a pane past the dialog, not on a Codex placeholder', t => {
  const r = registry(t, [{ name: 'ck-q', createdAt: 1, startupQuestion: 2 }]);
  assert.equal(r.chats.reconcileStartup('ck-q', { session: { sessionId: 'codex-pending-ck-q', lastActivityAt: 5 } }), false);
  assert.equal(r.chats.reconcileStartup('ck-q', { pane: DIALOG }), false, 'dialog still up');
  assert.equal(r.chats.reconcileStartup('ck-q', { pane: '\n   \n\x1b[0m  \n' }), false, 'a blank capture proves nothing');
  assert.equal(r.chats.reconcileStartup('ck-q', { pane: DIALOG.split('\n').slice(0, 3).join('\n') }), false, 'a partial redraw (no menu footer yet) proves nothing');
  assert.equal(r.chats.reconcileStartup('ck-q', { pane: REPL }), true);
  assert.equal(r.rec('ck-q').startupQuestion, undefined);
});

test('a restart keeps a startup question while its pane lives, and drops it when the pane is gone', t => {
  const r = registry(t, [{ name: 'ck-alive', createdAt: 1, startupQuestion: 2 }, { name: 'ck-gone', createdAt: 1, startupQuestion: 2 }]);
  const stub = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-list-stub-')), 'tmux');
  fs.writeFileSync(stub, '#!/bin/sh\nif [ "$1" = list-sessions ]; then echo ck-alive; fi\n', { mode: 0o755 });
  const saved = process.env.CK_TMUX_BIN;
  process.env.CK_TMUX_BIN = stub;
  t.after(() => { if (saved === undefined) delete process.env.CK_TMUX_BIN; else process.env.CK_TMUX_BIN = saved; fs.rmSync(path.dirname(stub), { recursive: true, force: true }); });
  r.chats.reconcilePendingPrompts();
  assert.equal(r.rec('ck-alive').startupQuestion, 2);
  assert.equal(r.rec('ck-gone').startupQuestion, undefined);
});

test('typing the first message by hand also ends a startup question', t => {
  const r = registry(t, [{ name: 'ck-h', createdAt: 1, startupQuestion: 2 }]);
  assert.equal(r.chats.clearPromptState('ck-h'), true);
  assert.equal(r.rec('ck-h').startupQuestion, undefined);
});

test('only the content-free "left in the input box" reason is public', () => {
  const { serializeChat } = require('../chats');
  assert.equal(serializeChat({ name: 'ck-a', promptUndeliveredReason: 'Enter not accepted; prompt left in input box' }).promptUndeliveredReason,
    'Enter not accepted; prompt left in input box');
  assert.equal(serializeChat({ name: 'ck-a', promptUndeliveredReason: 'REPL footer never appeared; last footer: secret' }).promptUndeliveredReason, undefined);
});

// A failed capture is no frame: it must neither clear a question nor start an Antigravity prompt.
async function flaky(t, provider, firstPrompt) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-flaky-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let chats, chat;
  t.after(() => {
    if (chat) chats.killChat(chat.name);
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'pane'), DIALOG);
  // Every other capture fails with tmux's exit status 1; the others show the dialog.
  fs.writeFileSync(path.join(dir, 'tmux'), `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/tmux.log'
if [ "$1" = capture-pane ]; then
  n=$(cat '${dir}/n' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${dir}/n'
  if [ $((n % 2)) = 0 ]; then exit 1; fi
  cat '${dir}/pane'
fi
`, { mode: 0o755 });
  Object.assign(process.env, { COCKPIT_DIR: dir, CK_TMUX_BIN: path.join(dir, 'tmux'), CK_TEST_CMD: 'sleep 30' });
  delete require.cache[require.resolve('../chats')];
  chats = require('../chats');
  const done = new Promise((resolve, reject) => chats.createChat({ title: 'flaky', cwd: os.homedir(), provider, model: provider === 'agy' ? 'antigravity' : 'haiku', effort: 'low', prompt: firstPrompt }, (err, result) => err ? reject(err) : resolve(result)));
  chat = firstPrompt ? { name: JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8'))[0].name } : await done;
  const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'), 'utf8')).find(c => c.name === chat.name);
  const flags = [];
  for (const end = Date.now() + 4000; Date.now() < end;) { flags.push(record()?.startupQuestion ?? null); await new Promise(r => setTimeout(r, 100)); }
  return { flags, log: fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8'), record: record() };
}

test('a failed capture never clears a visible startup question', async t => {
  const { flags } = await flaky(t, 'claude');
  const first = flags.findIndex(Number.isFinite);
  assert.ok(first >= 0, 'the question was shown');
  assert.ok(flags.slice(first).every(Number.isFinite), 'and stayed through the failed captures');
});

test('a failed capture never lets Antigravity type its first prompt into a dialog', async t => {
  const { log, record } = await flaky(t, 'agy', 'Make the report');
  assert.doesNotMatch(log, /Make the report|^send-keys .*-l /m);
  assert.equal(record.pendingPrompt, 'Make the report');
});

test('an Antigravity startup question clears only on its prompt screen; Claude needs its live prompt', t => {
  const r = registry(t, [{ name: 'ck-ag', provider: 'agy', createdAt: 1, startupQuestion: 2 }, { name: 'ck-cq', createdAt: 1, startupQuestion: 2 }]);
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: DIALOG }), false, 'dialog still up');
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: '  \n \n' }), false, 'blank proves nothing');
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: PARTIAL }), false, 'a partial redraw proves nothing');
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: '> Ask anything\n' }), false, 'an unknown screen proves nothing');
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: AGY_TRUST }), false, 'its trust dialog');
  assert.equal(r.chats.reconcileStartup('ck-ag', { pane: AGY_REPL }), true);
  assert.equal(r.rec('ck-ag').startupQuestion, undefined);
  assert.equal(r.chats.reconcileStartup('ck-cq', { pane: 'Booting…\n' }), false, 'Claude: no live prompt yet');
  assert.equal(r.chats.reconcileStartup('ck-cq', { pane: REPL }), true);
});

test('with CODEX_HOME set and no CK_CODEX_DIR, rollouts are found under <CODEX_HOME>/sessions', t => {
  const saved = { home: process.env.CODEX_HOME, dir: process.env.CK_CODEX_DIR };
  t.after(() => {
    if (saved.home === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.home;
    if (saved.dir === undefined) delete process.env.CK_CODEX_DIR; else process.env.CK_CODEX_DIR = saved.dir;
  });
  delete process.env.CK_CODEX_DIR;
  process.env.CODEX_HOME = 'scratch-codex-home';
  assert.equal(require('../codex-rollout').sessionsRoot(), path.join(path.resolve('scratch-codex-home'), 'sessions'));
});

test('in the settle loop a shown question survives partial, blank and unknown frames; only the REPL clears it', async t => {
  const s = await settle(t);
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
  const shownAt = s.record().startupQuestion;
  for (const frame of [DIALOG.split('\n').slice(0, 3).join('\n'), '\n', ' Sign in another way\n\n Press esc to go back\n']) {
    s.pane(frame);
    await new Promise(r => setTimeout(r, 1200));
    assert.equal(s.record().startupQuestion, shownAt, JSON.stringify(frame));
  }
  s.pane(REPL);
  assert.ok(await s.until(() => s.record().startupQuestion === undefined), 'the live prompt clears it');
});

test('Antigravity with a question shown keeps it through a blank frame and types nothing; its prompt screen clears it and delivers', async t => {
  const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report' });
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
  s.pane('\n');
  await new Promise(r => setTimeout(r, 1500));
  assert.ok(Number.isFinite(s.record().startupQuestion), 'a blank frame keeps the question');
  assert.doesNotMatch(s.log(), /Make the report|^send-keys .*-l /m, 'and types nothing');
  s.pane(AGY_REPL);
  assert.ok(await s.until(() => s.record().startupQuestion === undefined), 'its prompt screen clears it');
  assert.ok(await s.until(() => /Make the report/.test(s.log())), 'and delivers the first prompt');
});

test('Antigravity never types its first prompt into blank frames', async t => {
  const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report' });
  s.pane('\n');
  await new Promise(r => setTimeout(r, 2000));
  assert.doesNotMatch(s.log(), /Make the report|^send-keys .*-l /m);
  assert.equal(s.record().pendingPrompt, 'Make the report');
  assert.equal(s.record().startupQuestion, undefined);
});

test('D9: Antigravity keeps a shown question through a partial redraw and types nothing; its prompt screen clears it and delivers once', async t => {
  const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report' });
  assert.ok(await s.until(() => Number.isFinite(s.record()?.startupQuestion)));
  s.pane(PARTIAL);
  await new Promise(r => setTimeout(r, 1500));
  assert.ok(Number.isFinite(s.record().startupQuestion), 'a header-only frame keeps the question');
  assert.doesNotMatch(s.log(), /Make the report|^send-keys .*-l /m, 'and types nothing');
  s.pane(AGY_REPL);
  assert.ok(await s.until(() => s.record().startupQuestion === undefined && !s.chats.isSettling(s.chat.name)));
  assert.equal(s.log().split('\n').filter(row => row.includes('Make the report')).length, 1, 'delivered exactly once');
});

for (const [label, frame] of [['a partial dialog', PARTIAL], ['its trust dialog', AGY_TRUST]]) {
  test(`Antigravity never types its first prompt into ${label}`, async t => {
    const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report' });
    s.pane(frame);
    await new Promise(r => setTimeout(r, 2000));
    assert.doesNotMatch(s.log(), /Make the report|^send-keys .*-l /m);
    assert.equal(s.record().pendingPrompt, 'Make the report');
  });
}

test('a create with a first message answers as soon as a startup question needs the user, and delivers it once after', async t => {
  const s = await settle(t, { firstPrompt: 'Make the report' });
  const answered = await Promise.race([s.created, new Promise(r => setTimeout(r, 6000))]);
  assert.ok(answered, 'the create is still waiting after 6 s');
  assert.equal(answered.promptPending, true);
  assert.ok(Number.isFinite(s.record().startupQuestion), 'the chat list already shows the question');
  assert.equal(s.chats.isSettling(s.chat.name), true);
  assert.doesNotMatch(s.log(), /^paste-buffer|^load-buffer/m);
  s.pane(REPL);
  assert.ok(await s.until(() => /^paste-buffer|^send-keys .*Make the report/m.test(s.log())));
  assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.COCKPIT_DIR, 'chats.json'), 'utf8')).length, 1);
});

test('a startup dialog Cockpit answers itself does not release the create early', async t => {
  const s = await settle(t, { provider: 'agy', firstPrompt: 'Make the report', initialPane: AGY_TRUST });
  let answered = false;
  s.created.then(() => { answered = true; });
  assert.ok(await s.until(() => /^send-keys .* Enter$/m.test(s.log())), 'Cockpit answered the trust dialog');
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(answered, false);
  assert.equal(s.record().startupQuestion, undefined);
});

test('V21: once a startup question is handed to the user, Cockpit presses nothing more; the first message still arrives once', async t => {
  const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
  const TRUST = fixture('trust-yes-v2.1.341.txt');
  const s = await settle(t, { firstPrompt: 'Make the report', initialPane: TRUST });
  const keys = () => s.log().split('\n').filter(row => /^send-keys /.test(row)).length;
  assert.ok(await s.until(() => keys() > 0), 'a fresh trust dialog is still answered by itself');
  assert.ok(await s.until(() => Number.isFinite(s.record().startupQuestion), 14000), 'a stuck one is handed over');
  assert.equal((await s.created).promptPending, true, 'and the create answers');
  const handed = keys();
  await new Promise(r => setTimeout(r, 4500));
  assert.equal(keys(), handed, 'no key while the user answers');
  for (const next of [TRUST.replace('trust', 'trust '), fixture('trust-v2.1.341.txt'), fixture('trust-home-v2.1.341.txt'), 'Allow external imports\n❯ 1. Yes\n  2. No\n Enter to confirm · Esc to cancel\n']) {
    s.pane(next);
    await new Promise(r => setTimeout(r, 1300));
    assert.equal(keys(), handed, 'no key lands on the next dialog: ' + next.trim().slice(0, 60));
  }
  s.pane(REPL);
  assert.ok(await s.until(() => /^paste-buffer|^send-keys .*Make the report/m.test(s.log())), 'the first message is delivered');
  assert.equal(s.log().split('\n').filter(row => /^paste-buffer|^send-keys .*Make the report/.test(row)).length, 1);
});

test('one half-drawn startup frame does not take the next dialog away from Cockpit', async t => {
  const trust = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/trust-yes-v2.1.341.txt'), 'utf8');
  const s = await settle(t, { firstPrompt: 'Make the report', initialPane: trust, firstFrame: DIALOG });
  assert.ok(await s.until(() => /^send-keys .* Enter$/m.test(s.log())));
});
