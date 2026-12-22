const { afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const autowrap = require('../autowrap.js');
const dirs = [];

// autoWrap ships OFF by default, so tests that expect a wrap to FIRE must enable it explicitly —
// otherwise the gate assertions would pass for the wrong reason (disabled, not gated).
const ON = { autoWrap: { enabled: true, thresholdPct: 0.85 } };

function setup(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autowrap-'));
  dirs.push(dir);
  process.env.COCKPIT_DIR = dir;
  if (config !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const calls = { sent: [], created: [] };
  const deps = {
    sendInput: (name, text) => calls.sent.push({ name, text }),
    createChat: (opts, cb) => { calls.created.push(opts); if (cb) cb(null, opts); },
    listChats: () => [{ name: 'ck-work', title: 'Work', model: 'opus', effort: 'high', cwd: os.homedir(), profile: 'dev' }],
    readTranscript: () => '',
  };
  return { dir, calls, deps };
}
function session(overrides = {}) {
  return { sessionId: 's1', state: 'idle', chatName: 'ck-work', transcriptPath: '/tmp/transcript', context: { pct: 0.9 }, ...overrides };
}
afterEach(() => {
  delete process.env.COCKPIT_DIR;
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

// The operator's live box runs on the DEFAULT threshold (enabled + autoRestart, no explicit thresholdPct), so
// prove the 0.50 default both APPLIES and FIRES through tick() — not just at the readConfig level.
test('production default (threshold omitted) wraps an idle session once it crosses 50% context', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, autoRestart: true } });
  autowrap.tick([session({ context: { pct: 0.60 } })], deps, 1000);
  assert.deepEqual(calls.sent, [{ name: 'ck-work', text: autowrap.WRAP_MSG }]);
});
test('production default does NOT wrap a session still under 50% context', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, autoRestart: true } });
  autowrap.tick([session({ context: { pct: 0.45 } })], deps, 1000);
  assert.deepEqual(calls.sent, []);
});

test('wraps a controlled high-context idle session exactly once with the canonical message', () => {
  const { calls, deps } = setup(ON);
  autowrap.tick([session()], deps, 1234);
  autowrap.tick([session()], deps, 5678);
  assert.deepEqual(calls.sent, [{ name: 'ck-work', text: autowrap.WRAP_MSG }]);
  assert.deepEqual(JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8')), { s1: { phase: 'wrapped', wrappedAt: 1234 } });
});

test('never injects unless every wrap gate passes, especially idle state', () => {
  for (const overrides of [
    { state: 'running' },
    { state: 'needs_you' },
    { context: { pct: 0.84 } },
    { chatName: '' },
  ]) {
    const { calls, deps } = setup(ON);
    autowrap.tick([session(overrides)], deps, 1);
    assert.equal(calls.sent.length, 0, JSON.stringify(overrides));
  }
  // disabled (the default) never injects
  const off = setup({ autoWrap: { enabled: false } });
  autowrap.tick([session()], off.deps, 1);
  assert.equal(off.calls.sent.length, 0);
  const dflt = setup();
  autowrap.tick([session()], dflt.deps, 1);
  assert.equal(dflt.calls.sent.length, 0, 'default (no config) is disabled');
});

test('Codex at high context is passive only and never wraps or relaunches', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.50, autoRestart: true } });
  const codex = session({ provider: 'codex', context: { pct: 0.99 } });
  autowrap.tick([codex], deps, 1);
  deps.readTranscript = () => '<RESUME>should never launch</RESUME>';
  autowrap.tick([codex], deps, 2);
  assert.deepEqual(calls.sent, []);
  assert.deepEqual(calls.created, []);
  assert.equal(fs.existsSync(autowrap._stateFile()), false);
});

test('every non-Claude provider stays passive above the wrap threshold', () => {
  for (const provider of ['ollama', 'antigravity', 'agy']) {
    const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.50, autoRestart: true } });
    autowrap.tick([session({ sessionId: provider, provider, context: { pct: 0.99 } })], deps, 1);
    assert.deepEqual(calls.sent, [], provider);
    assert.deepEqual(calls.created, [], provider);
  }
});

test('send failures are fail-soft and are not recorded as wrapped', () => {
  const { deps } = setup(ON);
  deps.sendInput = () => { throw new Error('tmux unavailable'); };
  assert.doesNotThrow(() => autowrap.tick([session()], deps, 1));
  assert.equal(fs.existsSync(autowrap._stateFile()), false);
});

test('autoRestart off never starts a continuation', () => {
  const { calls, deps } = setup(ON);
  autowrap.tick([session()], deps, 1);
  deps.readTranscript = () => '<RESUME>do the thing</RESUME>';
  autowrap.tick([session()], deps, 2);
  assert.equal(calls.created.length, 0);
});

test('autoRestart starts one continuation from the last resume block with original settings', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
  autowrap.tick([session()], deps, 1);
  deps.readTranscript = () => '<RESUME>old</RESUME> tail <RESUME> do the thing </RESUME>';
  autowrap.tick([session()], deps, 2);
  autowrap.tick([session()], deps, 3);
  assert.equal(calls.created.length, 1);
  assert.deepEqual(calls.created[0], {
    title: '(cont) Work', prompt: 'do the thing', model: 'opus', effort: 'high', cwd: os.homedir(), profile: 'dev',
  });
  assert.equal(JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8')).s1.phase, 'restarted');
});

test('autoRestart ignores the WRAP_MSG placeholder <RESUME> and only uses Claude\'s real block', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
  autowrap.tick([session()], deps, 1);
  // A realistic transcript: the injected WRAP_MSG (with its literal placeholder) THEN Claude's real block.
  deps.readTranscript = () => autowrap.WRAP_MSG + '\nSaved the log.\n<RESUME>continue the migration</RESUME>';
  autowrap.tick([session()], deps, 2);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].prompt, 'continue the migration', 'must not use the placeholder text');
});

test('autoRestart does NOT restart when Claude emits no real resume block (only WRAP_MSG present)', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
  autowrap.tick([session()], deps, 1);
  // Claude replied without a real <RESUME>; the only <RESUME> in the transcript is WRAP_MSG's placeholder.
  deps.readTranscript = () => autowrap.WRAP_MSG + '\nSaved. Done.';
  autowrap.tick([session()], deps, 2);
  autowrap.tick([session()], deps, 3);
  assert.equal(calls.created.length, 0, 'placeholder-only transcript must not spawn a continuation');
});

test('markWrapped registers a manual wrap: tick never double-injects and autoRestart continues it', () => {
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
  autowrap.markWrapped('s1', 42);
  assert.deepEqual(JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8')), { s1: { phase: 'wrapped', wrappedAt: 42 } });
  // Over-threshold AND idle — the exact case that would double-inject without the registration.
  autowrap.tick([session()], deps, 100);
  assert.deepEqual(calls.sent, []);
  deps.readTranscript = () => '<RESUME>continue after manual wrap</RESUME>';
  autowrap.tick([session()], deps, 200);
  assert.equal(calls.created.length, 1);
  assert.equal(calls.created[0].prompt, 'continue after manual wrap');
});

test('markWrapped without a sessionId is a no-op', () => {
  setup(ON);
  autowrap.markWrapped('', 1);
  autowrap.markWrapped(undefined, 1);
  assert.equal(fs.existsSync(autowrap._stateFile()), false);
});

test('readConfig supplies defaults (disabled) and rejects invalid thresholds', () => {
  setup();
  assert.deepEqual(autowrap.readConfig(), { enabled: false, thresholdPct: 0.50, autoRestart: false });
  fs.writeFileSync(path.join(process.env.COCKPIT_DIR, 'config.json'), JSON.stringify({ autoWrap: { enabled: true, thresholdPct: 4, autoRestart: true } }));
  assert.deepEqual(autowrap.readConfig(), { enabled: true, thresholdPct: 0.50, autoRestart: true });
});

test('persistent state round-trips and vanished sessions are pruned', () => {
  const { deps } = setup(ON);
  autowrap.tick([session(), session({ sessionId: 's2' })], deps, 99);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8'))).sort(), ['s1', 's2']);
  autowrap.tick([session()], deps, 100);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8'))), ['s1']);
});

test('continuation falls back to the same Claude family (or the provider default) when the saved model/effort is no longer valid', () => {
  const models = require('../models.js');
  models._setCatalogForTests({
    claude: { models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'] }, { id: 'opus', label: 'Opus', efforts: ['low', 'high'] }],
      default: 'sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    codex: { models: [{ id: 'gpt-6-astra', label: 'GPT-6-Astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      default: 'gpt-6-astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  });
  try {
    // retired codex model → provider default + its default effort
    assert.deepEqual(autowrap._continuationModel({ provider: 'codex', model: 'gpt-5.6-sol', effort: 'ultra' }), { model: 'gpt-6-astra', effort: 'medium' });
    // model still offered but the effort is not valid for it → default effort for that model
    assert.deepEqual(autowrap._continuationModel({ provider: 'codex', model: 'gpt-6-astra', effort: 'ultra' }), { model: 'gpt-6-astra', effort: 'medium' });
    assert.deepEqual(autowrap._continuationModel({ provider: 'codex', model: 'gpt-6-astra', effort: 'high' }), { model: 'gpt-6-astra', effort: 'high' });
    assert.equal(models.defaultModel('claude'), 'opus');
    assert.equal(autowrap._continuationModel({ model: 'claude-sonnet-4-6', effort: 'low' }).model, 'sonnet');
    assert.equal(autowrap._continuationModel({ model: 'claude-opus-4-6', effort: 'low' }).model, 'opus');
    // an alias the catalog does not offer is never returned: sonnet, then the provider default
    assert.equal(autowrap._continuationModel({ model: 'claude-haiku-4-5', effort: 'low' }).model, 'sonnet');
    const full = models.getCatalog().claude;
    models._setCatalogForTests({ claude: { ...full, models: full.models.filter(m => m.id === 'opus') } });
    assert.equal(autowrap._continuationModel({ model: 'claude-haiku-4-5', effort: 'low' }).model, 'opus');
    models._setCatalogForTests({ claude: full });
    // through tick(): a Claude chat on an unknown retired model restarts on sonnet
    const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
    deps.listChats = () => [{ name: 'ck-work', title: 'Work', model: 'claude-retired-1', effort: 'max', cwd: os.homedir(), profile: 'dev' }];
    autowrap.tick([session()], deps, 1);
    deps.readTranscript = () => '<RESUME>go on</RESUME>';
    autowrap.tick([session()], deps, 2);
    assert.equal(calls.created.length, 1);
    assert.equal(calls.created[0].model, 'sonnet');
    assert.equal(calls.created[0].effort, 'medium');
  } finally {
    models._setCatalogForTests(null);
  }
});

test('Hermes autoRestart uses policy handler once and persists refusal; UI keeps direct create', async () => {
  const { deps, calls, dir } = setup({ autoWrap: { autoRestart: true } });
  const parent = { ...deps.listChats()[0], createdBy: { scope: 'hermes', id: 'h' } };
  deps.listChats = () => [parent]; deps.readTranscript = () => '<RESUME>continue</RESUME>';
  autowrap.markWrapped('s1', 1);
  let count = 0;
  const restart = async (chat, opts) => {
    count++; assert.deepEqual(opts.createdBy, parent.createdBy);
    throw new Error('live chat cap reached');
  };
  autowrap.tick([session()], deps, 2, restart);
  autowrap.tick([session()], deps, 3, restart);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1); assert.equal(calls.created.length, 0);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'autowrap-state.json')));
  assert.equal(state.s1.phase, 'restart-refused'); assert.match(state.s1.reason, /cap/);
  autowrap.markWrapped('s1', 3);
  autowrap.tick([session()], deps, 4, async () => ({ status: 'started' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'autowrap-state.json'))).s1.phase, 'restarted');
  assert.equal(calls.created.length, 0);
  parent.createdBy = { scope: 'ui' };
  autowrap.markWrapped('s1', 4); autowrap.tick([session()], deps, 5, restart);
  assert.equal(calls.created.length, 1); assert.deepEqual(calls.created[0].createdBy, { scope: 'ui' });
});

test('manual wrap cannot duplicate an in-flight restart; delivery failure still records started', async () => {
  const { deps, dir } = setup({ autoWrap: { autoRestart: true } });
  deps.listChats = () => [{ name: 'ck-work', createdBy: { scope: 'hermes', id: 'h' } }];
  deps.readTranscript = () => '<RESUME>continue</RESUME>';
  autowrap.markWrapped('s1', 1);
  let reject, count = 0;
  const restart = () => { count++; return new Promise((_, fail) => { reject = fail; }); };
  autowrap.tick([session()], deps, 2, restart);
  await new Promise(resolve => setImmediate(resolve));
  autowrap.markWrapped('s1', 3);
  autowrap.tick([session()], deps, 4, restart);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1);
  reject(Object.assign(new Error('busy'), { chat: 'mini:ck-h-cont' }));
  await new Promise(resolve => setImmediate(resolve));
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'autowrap-state.json')));
  assert.equal(state.s1.phase, 'restarted');
  assert.match(state.s1.reason, /started, first prompt not delivered/);
});

test('persisted restarting expires after ten minutes and manual wrap can recover', () => {
  const { deps, dir } = setup({ autoWrap: { autoRestart: true } });
  const file = path.join(dir, 'autowrap-state.json');
  fs.writeFileSync(file, JSON.stringify({ s1: { phase: 'restarting', wrappedAt: 1, restartingAt: 100 } }));
  assert.equal(autowrap.tick([session()], deps, 600100).s1.phase, 'restarting');
  assert.equal(autowrap.tick([session()], deps, 600101).s1.phase, 'restart-refused');
  fs.writeFileSync(file, JSON.stringify({ s1: { phase: 'restarting', wrappedAt: 1 } }));
  autowrap.markWrapped('s1', 600002);
  assert.equal(JSON.parse(fs.readFileSync(file)).s1.phase, 'wrapped');
});

test('pending first prompt marks continuation restarted without a failure label', async () => {
  const { deps, dir } = setup({ autoWrap: { autoRestart: true } });
  deps.listChats = () => [{ name: 'ck-work', createdBy: { scope: 'hermes', id: 'h' } }];
  deps.readTranscript = () => '<RESUME>continue</RESUME>';
  autowrap.markWrapped('s1', 1);
  autowrap.tick([session()], deps, 2, async () => ({status:'started',chat:'mini:ck-h-cont',firstPrompt:'pending'}));
  await new Promise(resolve => setImmediate(resolve));
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'autowrap-state.json')));
  assert.equal(state.s1.phase, 'restarted');
  assert.equal(state.s1.reason, undefined);
});

test('a refused guarded send leaves the session unwrapped, and the default deps never type unguarded', () => {
  const { calls, deps } = setup(ON);
  deps.sendInput = () => { throw Object.assign(new Error('approval pending'), { status: 409 }); };
  autowrap.tick([session()], deps, 1);
  const saved = fs.existsSync(autowrap._stateFile()) ? JSON.parse(fs.readFileSync(autowrap._stateFile(), 'utf8')) : {};
  assert.equal(saved.s1, undefined);
  assert.equal(autowrap.realDeps().sendInput, undefined, 'the server must inject the guarded sender');
  deps.sendInput = (name, text) => calls.sent.push({ name, text });
  autowrap.tick([session()], deps, 2);
  assert.equal(calls.sent.length, 1, 'the next idle tick retries');
});

test('a chat whose agents still work is neither wrapped nor restarted; it is again once they are done', () => {
  let working = true;
  const { calls, deps } = setup({ autoWrap: { enabled: true, thresholdPct: 0.85, autoRestart: true } });
  Object.assign(deps, { readTranscript: () => '<RESUME>continue</RESUME>', agentsWorking: name => { assert.equal(name, 'ck-work'); return working; } });
  autowrap.tick([session()], deps, 1);
  autowrap.tick([session({ liveAgents: [{ id: 'a1' }] })], { ...deps, agentsWorking: () => false }, 2);
  assert.equal(calls.sent.length, 0);
  working = false;
  autowrap.tick([session()], deps, 3);
  assert.equal(calls.sent.length, 1);
  working = true;
  autowrap.tick([session()], deps, 4);
  assert.equal(calls.created.length, 0);
  working = false;
  autowrap.tick([session()], deps, 5);
  assert.equal(calls.created.length, 1);
});

test('the screen says whether agents work; a screen that cannot be read counts as working', t => {
  const { agentsOnScreen } = autowrap, fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  for (const name of ['agents-waiting', 'agents-waiting-on-shell', 'agents-mixed', 'agents-selected', 'agents-viewed', 'agents-many-waiting', 'agents-many-back', 'agents-many-viewed']) assert.equal(agentsOnScreen(() => fixture(name)), true, name);
  assert.equal(agentsOnScreen(() => fixture('agents-finished')), false);
  for (const reply of ['⏺ main', '  ⏺ main\n  ◯ other']) assert.equal(agentsOnScreen(() => reply + '\n\n' + fixture('agents-finished')), false, 'a reply that names a branch');
  assert.equal(agentsOnScreen(() => ''), true, 'nothing to read');
  assert.equal(agentsOnScreen(() => { throw new Error('no pane'); }), true);
});

test('V29: the live "Waiting for background agents" line means agents work, also without the list', () => {
  const { agentsOnScreen } = autowrap, { visibleRow } = require('../pane-segments'), read = () => fs.readFileSync(path.join(__dirname, 'fixtures/agents-waiting-v2.1.346.txt'), 'utf8');
  const listless = read().split('\n').map(visibleRow).filter(row => !/^  [⏺◯] (?:main|general-purpose)/.test(row)).join('\n'), rule = '─'.repeat(60);
  assert.doesNotMatch(listless, /◯/);
  assert.match(listless, /Waiting for 1 background agent to finish/);
  assert.equal(agentsOnScreen(() => listless), true);
  const line = '✻ Waiting for 2 background agents to finish', box = `${rule}\n❯ \n${rule}\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`;
  const band = '● full  $1.00' + ' '.repeat(40) + 'Review  Details [-]';
  for (const between of ['', band + '\n\n']) assert.equal(agentsOnScreen(() => line + '\n\n' + between + box), true, JSON.stringify(between));
  for (const later of ['⏺ Agent "x" finished · 4s', '⏺ done', '✻ Cogitated for 25s · done 4:44 PM']) assert.equal(agentsOnScreen(() => line + '\n\n' + later + '\n\n' + box), false, later);
  assert.equal(agentsOnScreen(() => line), true, 'no input box: unknown');

  const { calls, deps } = setup(ON);
  autowrap.tick([session()], { ...deps, agentsWorking: () => agentsOnScreen(() => listless) }, 1);
  assert.equal(calls.sent.length, 0);
  autowrap.tick([session()], { ...deps, agentsWorking: () => agentsOnScreen(() => line + '\n\n⏺ done\n\n' + box) }, 2);
  assert.equal(calls.sent.length, 1);
});

test('V35: a screen without an input box is unknown: an open dialog blocks auto-wrap, ordinary idle screens do not', () => {
  const read = name => () => fs.readFileSync(path.join(__dirname, 'fixtures', name + '.txt'), 'utf8');
  assert.equal(autowrap.agentsOnScreen(read('dialogs/agent-bash-v2.1.346')), true);
  for (const name of ['accept-edits-v2.1.346', 'plan-mode-v2.1.346', 'claude-plugin-idle', 'first-prompt-statusline-v2.1.294', 'labelled-composer/idle']) assert.equal(autowrap.agentsOnScreen(read(name)), false, name);
});
