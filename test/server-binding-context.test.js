const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
function fixture(paneOverride) {
  let session = { sessionId: 'A', chatName: 'ck-test', state: 'needs_you', needsYou: { at: 1 }, transcriptPath: '/A' };
  let mutate = () => {}, reads = [];
  const screen = '────────────────────────\n Bash command\n echo ok\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';
  const capture = () => { reads.push('capture'); mutate(); return paneOverride || screen; };
  const context = vm.createContext({ require: require('node:module').createRequire(path.join(__dirname, '../server.js')), Date, Map, Set, JSON, Object,
    STATE_DIR: '/state', path, promptReader: require('../prompt-reader'), segment: require('../pane-segments').segment,
    statusSummary: require('../status-summary'),
    fs: { readdirSync: () => ['current.json'], readFileSync: () => JSON.stringify(session), statSync: () => ({ ino: 1, size: 1, mtimeMs: 1, ctimeMs: 1 }) },
    chatsMod: { loadChatsStrict: () => [{ name: 'ck-test', provider: 'claude' }], screen: capture, inputScreen: capture,
      reconcileAnswer: () => ({ provider: 'claude' }), isSettling: () => false },
  });
  vm.runInContext(source.slice(source.indexOf('const answered ='), source.indexOf('// The set of transcript paths')), context);
  vm.runInContext(`pendingTool = session => { record(session); return { id: session.sessionId, name: 'Bash', input: { command: 'echo ok' } }; };`, Object.assign(context, { record: s => reads.push(s) }));
  const adapters = vm.runInContext('({' + source.slice(source.indexOf('  pendingFor: (name) => {'), source.indexOf('  readUsage: () =>')) + '})', context);
  return { context, adapters, reads, setMutation: fn => { mutate = () => { session = fn(session); }; } };
}
// The Hermes sweep's per-session binding check, then its capture stage (captures now run off the
// event loop after every session is read). Runs both slices with the fixture's capture as screenAsync.
function sweepSession(f, sessionExpr, after = '') {
  const start = source.indexOf("        if (session.state === 'needs_you' && session.needsYou?.notification_type");
  const end = source.indexOf('        if (session.transcriptPath) session.completionOutput', start);
  const captureStart = source.indexOf('      // Handled where each capture is created');
  const captureEnd = source.indexOf('      let chats;', captureStart);
  const attach = source.slice(source.indexOf('  function attachEventPrompt('), source.indexOf('  observeHermesEvents();'));
  Object.assign(f.context, { setImmediate, nextTurn: () => new Promise(resolve => setImmediate(resolve)) });
  f.context.chatsMod.screenAsync = async () => f.context.chatsMod.screen();
  return vm.runInContext(`${attach}; (async () => { const captures = []; const session = ${sessionExpr}; ${source.slice(start, end)}
${source.slice(captureStart, captureEnd)} ${after} })()`, f.context);
}
for (const change of [s => ({ ...s, sessionId: 'B', transcriptPath: '/B' }), s => ({ ...s, transcriptPath: '/new' }), s => ({ ...s, provider: 'codex' }), s => ({ ...s, needsYou: { at: 2 } })]) {
  test('all binding paths reject a changed context across capture', () => {
    for (const route of ['pending', 'input', 'mcp']) {
      const f = fixture(); f.setMutation(change);
      if (route === 'pending') {
        const pending = f.context.pendingFor('ck-test', { session: { sessionId: 'wrong' } });
        assert.equal(pending.promptId, null);
        assert.equal(require('../prompt-reader').promptId(pending), null);
      } else if (route === 'input') {
        const snapshot = f.context.inputSnapshot('ck-test', 'ui', false);
        assert.equal(snapshot.hookChanged, true);
        assert.equal(snapshot.pending.promptId, null);
      } else {
        const captured = f.adapters.pendingFor('ck-test');
        assert.equal(captured.evidenceStable, false);
        assert.equal(f.adapters.pendingTool({}, { sessionId: 'wrong' }, captured), null);
      }
      assert.deepEqual(f.reads, ['capture'], 'no evidence contents before or after an unstable capture');
    }
  });
}
test('stable input capture resolves the same provider for evidence and binding', () => {
  const f = fixture();
  const snapshot = f.context.inputSnapshot('ck-test', 'ui', false);
  assert.equal(snapshot.hookChanged, false);
  assert.match(snapshot.pending.promptId, /^[a-f0-9]{16}$/);
  assert.equal(f.reads[0], 'capture');
  assert.equal(f.reads[1].provider, 'claude');
});

test('events-hermes cache rebinds when transcript path changes with identical file stats', async () => {
  const f = fixture();
  f.context.chatsMod.liveSessionNames = () => new Set(['ck-test']);
  f.context.eventPromptCache = new Map();
  const observe = () => sweepSession(f, "{ ...readInputSession('ck-test'), chatName: 'ck-test' }");
  await observe();
  const first = f.context.eventPromptCache.get('A');
  assert.match(first.pending.promptId, /^[a-f0-9]{16}$/);
  // Change the selected path outside capture, without touching the outer session episode or stats.
  f.setMutation(s => ({ ...s, transcriptPath: '/B' }));
  f.context.chatsMod.screen();
  f.setMutation(s => s);
  await observe();
  const second = f.context.eventPromptCache.get('A');
  assert.notEqual(second, first);
  assert.notEqual(second.key, first.key);
  assert.match(second.pending.promptId, /^[a-f0-9]{16}$/);
  assert.equal(f.reads.at(-1).transcriptPath, '/B');
});

for (const first of ['empty', 'unbound']) test(`events-hermes retries an ${first} redraw after two seconds with unchanged binding context`, async () => {
  const f = fixture();
  let time = 10000, captures = 0;
  f.context.Date = { now: () => time };
  f.context.chatsMod.liveSessionNames = () => new Set(['ck-test']);
  f.context.eventPromptCache = new Map();
  const goodCapture = f.context.chatsMod.screen;
  f.context.chatsMod.screen = () => ++captures === 1
    ? first === 'empty' ? '' : goodCapture().replace('echo ok', 'echo different')
    : goodCapture();
  const observe = () => sweepSession(f, "{ ...readInputSession('ck-test'), chatName: 'ck-test' }", 'observed = session;');
  await observe();
  assert.equal(f.context.observed.pending, undefined);
  assert.equal(f.context.eventPromptCache.get('A').pending, null, 'unusable parse is not cached');
  time += 1999; await observe();
  assert.equal(captures, 1, 'retry is throttled');
  time++; await observe();
  assert.equal(captures, 2);
  assert.match(f.context.observed.pending.promptId, /^[a-f0-9]{16}$/);
  assert.equal(f.context.observed.pending.options.length, 2);
});

for (const stage of ['before', 'after']) test(`malformed registry ${stage} capture leaves binding paths unbindable`, () => {
  for (const route of ['pending', 'input']) {
    const f = fixture();
    const corrupt = () => { f.context.chatsMod.loadChatsStrict = () => { throw new SyntaxError('malformed chats.json'); }; };
    if (stage === 'before') corrupt();
    else f.setMutation(s => { corrupt(); return s; });
    if (route === 'input') assert.throws(() => f.context.inputSnapshot('ck-test', 'ui', false), error => error.status === 409 && error.conflict.error === 'prompt not bindable');
    else if (route === 'pending') assert.equal(f.context.pendingFor('ck-test').promptId, null);
    assert.deepEqual(f.reads, stage === 'before' ? [] : ['capture']);
  }
});

test('events-hermes discards cached bindings when registry parsing fails', async () => {
  const f = fixture();
  f.context.eventPromptCache = new Map([['A', { key: 'old', pending: { promptId: 'old' } }]]);
  f.context.chatsMod.loadChatsStrict = () => { throw new SyntaxError('malformed chats.json'); };
  f.context.chatsMod.liveSessionNames = () => new Set(['ck-test']);
  await sweepSession(f, "readInputSession('ck-test')", "if (session.pending) throw Error('stale binding');");
  assert.equal(f.context.eventPromptCache.has('A'), false);
});


test('screen hash is not projected when evidence selection advances after capture', () => {
  const pane = '────────────────────────\nChoose an audience?\n❯ 1. Customers\n  2. Partners\n\nEsc to cancel\n';
  const f = fixture(pane);
  let current = { sessionId: 'A', chatName: 'ck-test', state: 'needs_you', needsYou: { at: 1 } };
  f.context.readInputSession = () => current;
  f.context.pendingTool = () => { current = { ...current, needsYou: { at: 2 } }; return null; };
  const pending = f.context.pendingFor('ck-test', { fresh: true, strictCapture: true });
  assert.equal(pending.menuHash, undefined);
  assert.equal(pending.kind, 'none');
});

test('a recently answered prompt keeps its evidence flags out of JSON', () => {
  const f = fixture();
  const visible = f.context.pendingFor('ck-test', { fresh: true });
  assert.match(visible.promptId, /^[a-f0-9]{16}$/);
  vm.runInContext(`answered.set('ck-test', { at: Date.now(), promptId: ${JSON.stringify(visible.promptId)} })`, f.context);
  const hidden = f.context.pendingFor('ck-test', { fresh: true });
  assert.deepEqual(JSON.parse(JSON.stringify(hidden)), { kind: 'none', title: '', options: [], promptId: null });
  assert.equal(hidden.answered, true);
  assert.equal(hidden.captured, true);
  assert.equal(hidden.evidenceStable, true);
});

test('async capture applies the same binding rules as the sync capture', async () => {
  const f = fixture();
  f.context.chatsMod.screenAsync = async (...args) => f.context.chatsMod.screen(...args);
  const sync = f.context.pendingFor('ck-test', { fresh: true, strictCapture: true, includeAnswered: true });
  const async = await f.context.pendingForAsync('ck-test', { fresh: true, strictCapture: true, includeAnswered: true });
  assert.equal(async.promptId, sync.promptId);
  assert.equal(async.captured, true);
  assert.deepEqual([...async.approvalScope], ['A', 1]);
  f.setMutation(s => ({ ...s, needsYou: { at: 2 } }));
  const moved = await f.context.pendingForAsync('ck-test', { fresh: true, strictCapture: true, includeAnswered: true });
  assert.equal(moved.evidenceStable, false);
  assert.equal(moved.promptId, null);
  f.context.chatsMod.screenAsync = async () => { throw new Error('timeout'); };
  await assert.rejects(f.context.pendingForAsync('ck-test', { fresh: true, strictCapture: true }), /pane unavailable/);
});

test('a capture still in flight when its chat is invalidated does not repopulate the cache', async () => {
  const f = fixture();
  let release, captures = 0;
  f.context.chatsMod.screenAsync = () => { captures++; return new Promise(resolve => { release = () => resolve(f.context.chatsMod.screen()); }); };
  const inFlight = f.context.pendingForAsync('ck-test');
  // An answer or keystroke lands while the pane read is pending.
  vm.runInContext("_pendingCache.delete('ck-test')", f.context);
  release();
  assert.match((await inFlight).promptId, /^[a-f0-9]{16}$/, 'the in-flight read still returns what it saw');
  const readsBefore = f.reads.filter(read => read === 'capture').length;
  f.context.pendingFor('ck-test');
  assert.equal(f.reads.filter(read => read === 'capture').length, readsBefore + 1, 'the next read captures again instead of serving the stale prompt');
  assert.equal(captures, 1);
});

test('events-hermes drops a captured prompt whose chat was answered before the sweep observes it', async () => {
  const f = fixture();
  f.context.chatsMod.liveSessionNames = () => new Set(['ck-test']);
  f.context.eventPromptCache = new Map();
  const capture = f.context.chatsMod.screen;
  // The UI answers this chat (invalidating its cache) after the sweep's capture has started.
  f.context.chatsMod.screen = () => { const pane = capture(); vm.runInContext("_pendingCache.delete('ck-test')", f.context); return pane; };
  await sweepSession(f, "{ ...readInputSession('ck-test'), chatName: 'ck-test' }", 'observed = session;');
  assert.equal(f.context.observed.pending, undefined, 'no ping for an answered prompt');
  assert.equal(f.context.eventPromptCache.get('A').pending, null, 'kept only as a retry marker');
});
