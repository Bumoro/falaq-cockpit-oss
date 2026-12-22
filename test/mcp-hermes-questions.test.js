'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { HermesLedger } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const { createProjection, projectPeer } = require('../mcp-projection');
const { createTools } = require('../mcp-tools');
const { parsePrompt, promptId, INPUT_KEYS } = require('../prompt-reader');
const { screenMenu, hermesQuestionPromptId } = require('../screen-menu');
const read = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name + '-v2.1.304.txt'), 'utf8');
const decode = result => JSON.parse(result.content[0].text);
function fixture({ policy = 'questions', pane = read('ask-single'), tool = {}, wrapped = false } = {}) {
  const identity = { id: 'question-use-1', name: 'AskUserQuestion', inputHash: 'a'.repeat(64), evidenceSource: 'hook', ...tool };
  const native = () => {
    const value = parsePrompt(pane, { continuations: true });
    Object.defineProperties(value, Object.fromEntries(Object.entries({ provider: 'claude', approvalScope: ['s1', 1234], screenToolUse: identity, evidenceStable: true }).map(([key, value]) => [key, { value }])));
    return value;
  };
  const config = { readMaxChars: 8000, workspaces: {}, privacy: { hideOperatorPrompts: true }, approvals: { autonomous: 'readonly', operatorReply: policy } };
  const adapters = { hermesPolicy: () => config, listChats: () => [{ name: 'ck-question', alive: true, provider: 'claude' }], buildSessions: () => [{ chatName: 'ck-question', state: 'needs_you' }], readTurns: () => [],
    pendingFor: () => parsePrompt(pane, { strict: true }), pendingTool: () => identity, pendingForRoute: native, pendingQuestionForRoute: native };
  const projection = createProjection({ getPolicy: () => config, adapters, wrapped });
  return { config, adapters, native, projection, pending: async () => projection.pending(await projection.find('ck-question'), 'hermes-a') };
}
function forbidden(value) {
  for (const key of Object.keys(value || {})) {
    assert.ok(!['menuHash', 'questionBody', 'body'].includes(key), key);
    if (value[key] && typeof value[key] === 'object') forbidden(value[key]);
  }
}
test('opt-in projects only fixed question choices with a distinct Hermes binding', async () => {
  const f = fixture(); const p = await f.pending(); const menu = screenMenu(f.native(), { state: 'needs_you' });
  assert.equal(p.kind, 'question'); assert.deepEqual(p.autonomous, { eligible: false });
  assert.equal(p.title, 'Which fruit should the test pick?');
  assert.deepEqual(p.options.map(o => o.key), ['1', '2', '3']);
  assert.match(p.options[0].label, /Mango/); assert.doesNotMatch(JSON.stringify(p.options), /Type something|Chat about this/);
  assert.equal(p.promptId, hermesQuestionPromptId(menu.menuHash, 'question-use-1'));
  assert.notEqual(p.promptId, menu.menuHash);
  for (const scope of ['ui', 'peer']) assert.notEqual(p.promptId, promptId(f.native(), { scope }));
  assert.equal(Object.hasOwn(INPUT_KEYS, 'AskUserQuestion'), false); forbidden(p);
  const serialized = decode(await createTools({ policy: f.config, adapters: f.adapters }).call('cockpit_status', { chat: 'ck-question' }, { actorId: 'hermes-a' }));
  assert.match(serialized.pending.title, /UNTRUSTED_CHAT_OUTPUT/); assert.match(serialized.pending.options[0].label, /UNTRUSTED_CHAT_OUTPUT/);
  assert.equal(serialized.pending.approvalBinding, undefined); forbidden(serialized.pending);
});
test('off and single_use retain the exact legacy question projection bytes', async () => {
  const baseline = await fixture({ policy: 'off' }).pending();
  // Frozen legacy payload: both opt-out values retain master field order/content.
  const expected = { autonomous: { eligible: false, reason: 'chat not owned by this Hermes actor' }, kind: 'unparsed', commandSource: 'hook', commandExact: false,
    input: '{"tool":"AskUserQuestion","keys":[]}', guidance: 'Only an exact, complete pending command verified against the screen dialog with allowlisted input keys can support read-only approval. Otherwise relay the numbered options to the operator and wait.', command: 'AskUserQuestion', title: '',
    options: ['1', '2', '3', '4'].map(key => ({ key, label: 'Option ' + key })) };
  assert.equal(JSON.stringify(baseline), JSON.stringify(expected));
  for (const policy of ['off', 'single_use']) {
    const f = fixture({ policy }); f.adapters.pendingQuestionForRoute = () => { throw new Error('opt-out must not inspect question evidence'); };
    assert.equal(JSON.stringify(await f.pending()), JSON.stringify(expected));
  }
});
test('question projection sanitizes secrets and obeys the configured read cap', async () => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const f = fixture({ wrapped: true, pane: read('ask-single').replace('Which fruit should the test pick?', 'Pick ' + secret + '?').replace('Mango', secret) });
  f.config.readMaxChars = 300;
  const p = await f.pending(); assert.equal(p.kind, 'question');
  assert.doesNotMatch(JSON.stringify(p), new RegExp(secret)); assert.match(p.title, /redacted/);
  for (const value of [p.title, ...p.options.map(o => o.label)]) assert.ok(value.length <= 600);
});
test('only stable hook AskUserQuestion identity with the complete single-select shape qualifies', async () => {
  for (const pane of [read('ask-tabbed'), read('ask-multiselect'), read('ask-single').replace('Enter to select · ↑/↓ to navigate · Esc to cancel', 'Esc to cancel')]) {
    assert.notEqual((await fixture({ pane }).pending()).kind, 'question');
  }
  for (const tool of [{ name: 'Bash' }, { name: 'ExitPlanMode' }, { evidenceSource: 'transcript' }, { id: null }, { input: { questions: [{ multiSelect: true }] } }, { input: { questions: [{}, {}] } }]) {
    assert.notEqual((await fixture({ tool }).pending()).kind, 'question');
  }
});
test('persistent and free-text entries are never offered, even in a verified question', async () => {
  for (const label of ['Always allow', 'Other (specify)', 'Chat about this', 'Type something.']) {
    const f = fixture({ pane: read('ask-single').replace('Mango', label) });
    const p = await f.pending(); assert.equal(p.kind, 'question'); assert.ok(!p.options.some(o => o.key === '1'), label);
  }
  const pane = read('ask-single').replace('Mango', 'Other').replace('Dates', 'Chat about this').replace('Figs', 'Type something.');
  assert.notEqual((await fixture({ pane }).pending()).kind, 'question');
});
test('changed pane or hook identity during projection never yields a question', async () => {
  const f = fixture(); let capture = 0;
  const next = fixture({ tool: { id: 'question-use-2' } });
  f.adapters.pendingQuestionForRoute = () => capture++ ? next.native() : f.native();
  assert.notEqual((await f.pending()).kind, 'question');
});
test('Bash/Edit/Write/MCP/WebFetch/ExitPlanMode labels retain legacy permission redaction', async () => {
  const historical = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
  for (const [name, pane] of [['Bash', historical('bash-v2.1.288.txt')], ['Edit', historical('edit-v2.1.291.txt')], ['Write', historical('edit-v2.1.291.txt').replace('Edit file', 'Write file')], ['mcp__example__inspect', read('mcp-permission')], ['WebFetch', read('webfetch-permission')], ['ExitPlanMode', read('exit-plan')]]) {
    const permission = pane.replace('❯ 1. Yes', '❯ 1. Private action details');
    const f = fixture({ pane: permission, tool: { name } }); const p = await f.pending();
    assert.notEqual(p.kind, 'question', name);
    const legacy = await fixture({ policy: 'off', pane: permission, tool: { name } }).pending();
    assert.equal(JSON.stringify(p), JSON.stringify(legacy), name);
    assert.equal(p.options[0].label, 'Option 1', name);
  }
});
test('peer question projection is requested by mini policy and carries no raw screen fields', async () => {
  const f = fixture(); const requests = [];
  const gateway = { status: () => ({ status: 'online' }), forward: async (host, method, route) => {
    requests.push(route); return { status: 200, body: await projectPeer('ck-question', new URL(route, 'http://peer').searchParams, f.adapters) };
  } };
  for (const policy of ['off', 'single_use', 'questions']) {
    f.config.approvals.operatorReply = policy;
    const tools = createTools({ policy: f.config, adapters: f.adapters, gateway });
    const p = decode(await tools.call('cockpit_status', { chat: 'laptop:ck-question' }, { actorId: 'h' })).pending;
    assert.equal(p.kind, policy === 'questions' ? 'question' : 'unparsed');
    assert.equal(requests.at(-1).includes('questions=1'), policy === 'questions'); forbidden(p);
    if (policy === 'questions') { assert.match(p.title, /Which fruit/); assert.match(p.title, /chat="laptop:ck-question"/); }
  }
  await assert.rejects(projectPeer('ck-question', new URLSearchParams('questions=yes'), f.adapters), { statusCode: 400 });
});
test('mini opt-out rejects an unsolicited peer question payload', async () => {
  const f = fixture(); const payload = await projectPeer('ck-question', new URLSearchParams('questions=1'), f.adapters);
  f.config.approvals.operatorReply = 'off';
  const gateway = { status: () => ({ status: 'online' }), forward: async () => ({ status: 200, body: payload }) };
  const p = decode(await createTools({ policy: f.config, adapters: f.adapters, gateway }).call('cockpit_status', { chat: 'laptop:ck-question' })).pending;
  assert.equal(p.kind, 'unparsed'); assert.equal(p.promptId, undefined); assert.doesNotMatch(JSON.stringify(p), /fruit|Mango/);
});

for (const host of ['laptop', undefined]) test(`cockpit_list ${host || 'both hosts'} serves a laptop question for the existing approval path`, async t => {
  const f = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-list-question-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new HermesLedger({ stateDir: root });
  const approvals = [];
  const gateway = {
    status: () => ({ status: 'online' }),
    rows: () => ({ chats: f.adapters.listChats(), sessions: f.adapters.buildSessions() }),
    async forward(remoteHost, method, route, body, options) {
      assert.equal(remoteHost, 'laptop');
      if (method === 'GET') return { status: 200, body: await projectPeer('ck-question', new URL(route, 'http://peer').searchParams, f.adapters) };
      assert.equal(method, 'POST'); assert.equal(route, '/api/chats/ck-question/approve');
      approvals.push({ body, options });
      return { status: 200, body: { ok: true } };
    }
  };
  const hermesActions = createHermesActions({ policy: f.config, ledger, gateway, chats: f.adapters.listChats, approvals: { list: () => [] }, actions: {} });
  const tools = createTools({ policy: f.config, adapters: f.adapters, gateway, ledger, hermesActions });
  const ctx = { actorId: 'hermes-a' };
  const pending = (await projectPeer('ck-question', new URLSearchParams('questions=1'), f.adapters)).pending;
  const answer = { chat: 'laptop:ck-question', choice: '1', promptId: pending.promptId, basis: 'operator_reply' };
  const unserved = await tools.call('cockpit_approve', answer, ctx);
  assert.equal(unserved.isError, true); assert.match(unserved.content[0].text, /fetch cockpit_status first/);
  assert.equal(approvals.length, 0);

  const listed = decode(await tools.call('cockpit_list', { ...(host ? { host } : {}), state: 'needs_you' }, ctx));
  const rows = host ? listed : listed.chats;
  const remote = rows.find(row => row.id === answer.chat);
  assert.equal(remote.pending.kind, 'question');
  assert.equal(remote.pending.promptId, pending.promptId);
  assert.equal(remote.pending.approvalBinding, undefined);
  assert.deepEqual(decode(await tools.call('cockpit_approve', { ...answer, promptId: remote.pending.promptId }, ctx)), { status: 'sent' });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].body.promptId, pending.promptId);
  assert.deepEqual(approvals[0].body.approvalBinding, pending.approvalBinding);
  assert.equal(approvals[0].body.basis, 'operator_reply');
  assert.equal(approvals[0].options.requestedBy.id, ctx.actorId);
});

test('peer question disclosure requires target opt-in as well as the caller request', async () => {
  const f = fixture();
  const legacy = JSON.stringify(await projectPeer('ck-question', new URLSearchParams(), f.adapters));
  for (const policy of ['off', 'single_use']) {
    f.config.approvals.operatorReply = policy;
    assert.equal(JSON.stringify(await projectPeer('ck-question', new URLSearchParams('questions=1'), f.adapters)), legacy);
  }
  f.config.approvals.operatorReply = 'questions';
  const disclosed = await projectPeer('ck-question', new URLSearchParams('questions=1'), f.adapters);
  assert.equal(disclosed.pending.kind, 'question');
  assert.equal(disclosed.pending.title, 'Which fruit should the test pick?');
  assert.match(disclosed.pending.options[0].label, /Mango/);
  delete f.adapters.hermesPolicy;
  assert.equal(JSON.stringify(await projectPeer('ck-question', new URLSearchParams('questions=1'), f.adapters)), legacy);
});
