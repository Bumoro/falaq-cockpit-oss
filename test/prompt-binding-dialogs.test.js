'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { parsePrompt, promptId, projectedOptions } = require('../prompt-reader');
const { appendEvidence, readEvidence, evidencePath } = require('../hook-evidence');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const read = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
function bound(t, pane, name, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-dialog-binding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.json');
  appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'pending-call', tool_name: name, tool_input: input });
  const context = vm.createContext({ hookEvidence: () => readEvidence(file), transcriptMod: {}, toolInputHash: require('../mcp-tools').toolInputHash });
  vm.runInContext(source.slice(source.indexOf('function pendingTool('), source.indexOf('function projectPending(')), context);
  const tool = context.pendingTool({ provider: 'claude' });
  assert.ok(tool, name);
  const parse = screen => Object.defineProperties(parsePrompt(screen, { continuations: true }), {
    provider: { value: 'claude' }, toolUse: { value: tool }, sessionCwd: { value: '/workspace' },
    approvalScope: { value: ['session', 1000] }, evidenceStable: { value: true, configurable: true },
  });
  return { pending: parse(pane), parse, tool, file };
}
const cases = [
  ['real Bash', 'railed-bash-v2.1.291.txt', 'Bash', { command: `python3 -c "open('clipped.txt','w').write('${'CLIPPED_PRIVATE_SENTINEL_'.repeat(12)}')"` }],
  ['real Edit', 'edit-v2.1.291.txt', 'Edit', { file_path: '/workspace/edit-target.txt', old_string: 'FIRST', new_string: 'SECOND' }],
  ['Write', 'write-permission-v2.1.304.txt', 'Write', { file_path: '/workspace/new-target.txt', content: 'FIRST' }],
  ['MCP', 'mcp-permission-v2.1.304.txt', 'mcp__example__inspect', { record: 'fruit' }],
  ['WebFetch', 'webfetch-permission-v2.1.304.txt', 'WebFetch', { url: 'https://example.com/fruit', prompt: 'private instructions never journaled' }],
  ['ExitPlanMode', 'exit-plan-v2.1.304.txt', 'ExitPlanMode', { allowedPrompts: [{ tool: 'Bash', prompt: 'private command scope' }] }],
  ['current MCP table', 'mcp-permission-v2.1.317.txt', 'mcp__example__inspect', { record: 'fruit', count: 2, enabled: true }],
  ['current WebFetch', 'webfetch-permission-v2.1.317.txt', 'WebFetch', { url: 'https://example.com/fruit', prompt: 'summary' }],
  ['current ExitPlanMode', 'exit-plan-v2.1.317.txt', 'ExitPlanMode', {}],
];
for (const [label, fixture, name, input] of cases) test(`${label} dialog binds a stable ID to singleton hook evidence`, t => {
  const pane = read(fixture), f = bound(t, pane, name, input);
  const id = promptId(f.pending, { scope: 'hermes' });
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(promptId(f.parse(pane), { scope: 'hermes' }), id);
  assert.equal(f.pending.kind, 'permission');
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(f.pending)), 'dialogMcpInput'), false, 'screen arguments never serialize into Hermes pending');
  const withoutHook = f.parse(pane);
  assert.equal(promptId(Object.assign(parsePrompt(pane), { provider: 'claude' })), null);
  Object.defineProperty(withoutHook, 'evidenceStable', { value: false });
  assert.equal(promptId(withoutHook), null);
  assert.doesNotMatch(fs.readFileSync(evidencePath(f.file), 'utf8'), /private instructions|private command scope/);
});
test('MCP argument, tool name, frame and hook digest mismatches fail closed', t => {
  const pane = read('mcp-permission-v2.1.304.txt');
  const f = bound(t, pane, 'mcp__example__inspect', { record: 'fruit' });
  for (const changed of [pane.replace('"fruit"', '"dates"'), pane.replace('example - inspect', 'example - change'),
    pane.replace('Esc to cancel', ''), pane.replace('{"record":"fruit"}', '{"record":"fruit","extra":true}'),
    pane.replace('Tool use', 'Unknown tool')]) assert.equal(promptId(f.parse(changed)), null);
  f.tool.inputHash = 'a'.repeat(64);
  assert.equal(promptId(f.pending), null);
});
test('WebFetch URL mismatch and plan/menu shape mismatches fail closed', t => {
  const fetch = read('webfetch-permission-v2.1.304.txt');
  const f = bound(t, fetch, 'WebFetch', { url: 'https://example.com/fruit', prompt: 'summary' });
  assert.equal(promptId(f.parse(fetch.replace('/fruit', '/dates'))), null);
  const plan = read('exit-plan-v2.1.304.txt');
  const p = bound(t, plan, 'ExitPlanMode', {});
  assert.equal(promptId(p.parse(plan.replace('Ready to code?', 'Different menu?'))), null);
  assert.equal(promptId(p.parse(plan.replace('Esc to cancel · Tab to amend', ''))), null);
  assert.equal(promptId(p.parse(fetch)), null);
});
test('current MCP table must show every value with its original JSON type', t => {
  const pane = read('mcp-permission-v2.1.317.txt');
  const f = bound(t, pane, 'mcp__example__inspect', { record: 'fruit', count: 2, enabled: true });
  for (const screen of [pane.replace('count: 2', 'count: "2"'), pane.replace('count: 2\n', ''),
    pane.replace('record: "fruit"', 'record: "dates"'), pane.replace('enabled: true', 'enabled: true\n extra: null'),
    pane.replace('example - inspect Tool:', 'example - change Tool:')]) assert.equal(promptId(f.parse(screen)), null);
});
test('tall plan bottom frame binds only singleton ExitPlanMode hook evidence', t => {
  const pane = read('exit-plan-tall-v2.1.317.txt');
  const f = bound(t, pane, 'ExitPlanMode', { allowedPrompts: [] });
  assert.match(promptId(f.pending), /^[a-f0-9]{16}$/);
  assert.equal(promptId(Object.assign(parsePrompt(pane), { provider: 'claude' })), null);
  assert.equal(promptId(f.parse(pane.replace('Esc to cancel', ''))), null);
  assert.equal(promptId(f.parse(pane.replace('Claude has written up a plan', 'Someone wrote a plan'))), null);
  const other = bound(t, pane, 'mcp__example__inspect', {});
  assert.equal(promptId(other.pending), null);
});
test('blank MCP table rows never hide later arguments from the hook digest comparison', t => {
  const pane = read('mcp-permission-v2.1.317.txt');
  const empty = bound(t, pane, 'mcp__example__inspect', {});
  assert.equal(promptId(empty.parse(pane.replace(' record: "fruit"', '\n record: "fruit"'))), null);
  const partial = bound(t, pane, 'mcp__example__inspect', { record: 'fruit' });
  assert.equal(promptId(partial.parse(pane.replace(' count: 2', '\n count: 2'))), null);
  const full = bound(t, pane, 'mcp__example__inspect', { record: 'fruit', count: 2, enabled: true });
  assert.match(promptId(full.parse(pane.replace(' count: 2', '\n count: 2'))), /^[a-f0-9]{16}$/);
  assert.equal(promptId(full.parse(pane.replace(' │ Inspect the example record.', ' extra: null'))), null);
});
test('persistent options remain distinct and raw labels keep their policy classification', () => {
  const { persistentOption } = require('../readonly-classifier');
  const raw = ['Yes', 'Yes, allow all edits during this session', 'Yes, allow changes for this session', "Yes, don't ask again for secret/path", 'Yes, and auto-accept edits', 'Yes, and manually approve edits', 'No, keep planning', 'Yes, bypass permissions'];
  const options = raw.map((label, i) => ({ key: String(i + 1), label }));
  const projected = projectedOptions(options);
  assert.deepEqual(projected.map(option => option.label), ['Yes', 'Yes, for this session', 'Yes, for this session', "Yes, don't ask again", 'Yes, and auto-accept edits', 'Yes, and manually approve edits', 'No, keep planning', 'Yes, bypass permissions']);
  assert.deepEqual(projected.map(option => !!option.persistent), [false, true, true, true, true, false, false, true]);
  assert.deepEqual(options.map(option => persistentOption(option.label)), [false, true, true, true, true, false, false, true]);
  assert.deepEqual(options.map(option => option.label), raw, 'projection never overwrites raw evidence');
});
