'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { toolInputHash } = require('../mcp-tools');
const { composeApproval } = require('../telegram-composition');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
function fixture({ name = 'mcp__example__inspect', input = { record: 'full private argument' }, transcript = 'match', replacement = false, screenInput } = {}) {
  let session = { sessionId: 'session-one', needsYou: { at: 10, message: name === 'ExitPlanMode' ? 'Claude needs your approval for the plan' : `Claude needs your permission to use ${name}` }, transcriptPath: '/session-one.jsonl' };
  const boundTool = { id: 'call-one', name, inputHash: toolInputHash(input),
    evidenceSource: 'hook',
    ...(name === 'Bash' ? { input: { command: input.command } } : {}),
    ...(name === 'WebFetch' ? { input: { url: input.url } } : {}) };
  const pending = { promptId: 'bound', kind: 'permission', title: 'Approve this action?',
    options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
  Object.defineProperties(pending, { toolUse: { value: boundTool }, approvalScope: { value: ['session-one', 10] },
    dialogMcpInput: { value: screenInput } });
  const calls = [];
  const full = { id: 'call-one', name, input };
  const context = vm.createContext({ Object, CONFIG: { hostId: 'laptop' }, hermesAdapters: {}, hermesPolicy: { get: () => ({}) },
    controlledChat: () => ({ name: 'ck-test', provider: 'claude', cwd: '/workspace' }),
    pendingFor: () => pending,
    createProjection: () => ({ find: async () => ({}), status: async () => ({ title: 'Task', pending: {} }) }),
    bindingContext: () => ({ session: { ...session } }),
    sameBindingContext: require('node:util').isDeepStrictEqual,
    pendingTool: selected => { calls.push(selected); return boundTool; },
    approvalToolIdentity: tool => tool ? JSON.stringify([tool.id, tool.name, tool.inputHash || toolInputHash(tool.input)]) : null,
    toolInputHash, pendingMetadata: require('../events-hermes').pendingMetadata, hookEvidence: () => ({ present: true }),
    transcriptMod: { readMcpTranscript: file => {
      calls.push(file);
      if (replacement) session = { ...session, sessionId: 'session-two', transcriptPath: '/session-two.jsonl' };
      return transcript === 'missing' ? { pending: null } : { pending: transcript === 'match' ? full : { ...full, input: { different: true } } };
    } },
  });
  vm.runInContext(source.slice(source.indexOf('async function approverPendingView('), source.indexOf('// ---- Phase 3b federation')), context);
  return { read: () => context.approverPendingView('ck-test'), calls, flush: () => { transcript = 'match'; }, replaceBeforeRead: () => { session = { ...session, sessionId: 'session-two', transcriptPath: '/session-two.jsonl' }; } };
}
const card = record => composeApproval({ kind: 'chat', host: 'laptop', chat: 'ck-test' }, record, { pairHost: 'cockpit.example' });
test('human MCP pending view hydrates complete input only from its bound session transcript', async () => {
  const f = fixture(), record = await f.read();
  assert.equal(f.calls[0].sessionId, 'session-one', 'registry chat is not used to select evidence');
  assert.equal(f.calls[1], '/session-one.jsonl');
  assert.deepEqual(record.pending.input, { record: 'full private argument' });
  assert.equal(record.pending.truncated, false);
  assert.match(card(record).text, /full private argument/);
  assert.equal(card(record).options.length, 2);
});
test('human MCP display can use complete hook-verified screen input before transcript flush', async () => {
  const screenInput = { record: 'full private argument' };
  const complete = await fixture({ screenInput, transcript: 'missing' }).read();
  assert.deepEqual(complete.pending.input, screenInput);
  assert.equal(card(complete).options.length, 2);
  const mismatched = await fixture({ screenInput: { record: 'wrong argument' }, transcript: 'missing' }).read();
  assert.equal(mismatched.pending.truncated, true);
  assert.deepEqual(card(mismatched).options, []);
});
for (const transcript of ['missing', 'mismatch']) test(`MCP ${transcript} full input produces a review-only card`, async () => {
  const record = await fixture({ transcript }).read();
  assert.equal(record.pending.truncated, true);
  assert.equal(record.pending.input, undefined);
  assert.deepEqual(card(record).options, []);
});
test('WebFetch human card includes its full prompt or stays review-only', async () => {
  const input = { url: 'https://example.com/fruit', prompt: 'full private fetch prompt' };
  const complete = await fixture({ name: 'WebFetch', input }).read();
  assert.match(card(complete).text, /full private fetch prompt/);
  assert.equal(card(complete).options.length, 2);
  const partial = await fixture({ name: 'WebFetch', input, transcript: 'missing' }).read();
  assert.equal(partial.pending.truncated, true);
  assert.deepEqual(card(partial).options, []);
});
test('replacement sessions cannot hydrate or display another session input', async () => {
  const replaced = fixture(); replaced.replaceBeforeRead();
  await assert.rejects(replaced.read(), /prompt changed/);
  assert.deepEqual(replaced.calls, []);
  await assert.rejects(fixture({ replacement: true }).read(), /prompt changed/);
});
for (const transcript of ['missing', 'mismatch']) test(`hook-bound plan stays review-only until verified plan text arrives (${transcript})`, async () => {
  const f = fixture({ name: 'ExitPlanMode', input: { plan: 'A verified plan', allowedPrompts: [] }, transcript });
  const partial = await f.read();
  assert.equal(partial.pending.truncated, true);
  assert.deepEqual(card(partial).options, []);
  assert.match(card(partial).text, /plan text not available yet — review in Cockpit/);
  f.flush();
  const complete = await f.read();
  assert.equal(complete.pending.promptId, partial.pending.promptId);
  assert.equal(complete.pending.truncated, false);
  assert.equal(card(complete).options.length, 2);
  assert.match(card(complete).text, /A verified plan/);
});
test('verified ExitPlanMode input without plan text remains review-only', async () => {
  const record = await fixture({ name: 'ExitPlanMode', input: { allowedPrompts: [] } }).read();
  assert.deepEqual(card(record).options, []);
});
test('verified plan exceeding the card budget remains review-only', async () => {
  const record = await fixture({ name: 'ExitPlanMode', input: { plan: 'a'.repeat(5000) } }).read();
  assert.deepEqual(card(record).options, []);
  assert.equal(card(record).truncated, true);
});
test('Bash with unrendered description stays review-only until the full hook hash is verified', async () => {
  const f = fixture({ name: 'Bash', input: { command: 'git status', description: 'Inspect worktree', timeout: 10000 }, transcript: 'missing' });
  const partial = await f.read();
  assert.equal(partial.pending.truncated, true);
  assert.deepEqual(card(partial).options, []);
  f.flush();
  const complete = await f.read();
  assert.equal(complete.pending.promptId, partial.pending.promptId);
  assert.equal(complete.pending.truncated, false);
  assert.equal(card(complete).options.length, 2);
});
test('reconciled human pending view retains only generic notification metadata', async () => {
  const record = await fixture({ name: 'Bash', input: { command: 'git status' } }).read();
  assert.equal(record.pending.message, 'Claude needs your permission to use Bash');
  assert.equal(record.pending.tool, 'Bash');
});
