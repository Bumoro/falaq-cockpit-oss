'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parsePrompt, promptId } = require('../prompt-reader');
const { screenMenu, screenMenuHash, freeTextOption } = require('../screen-menu');
const { persistentOption } = require('../readonly-classifier');
const { segment } = require('../pane-segments');
const read = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name + '-v2.1.304.txt'), 'utf8');
function pending(pane, overrides = {}) {
  return Object.defineProperties(parsePrompt(pane, { continuations: true }), Object.fromEntries(
    Object.entries({ provider: 'claude', approvalScope: ['session-1', 1234], toolUse: null, ...overrides })
      .map(([key, value]) => [key, { value }])));
}
const hash = (pane, overrides) => screenMenuHash(pending(pane, overrides), { state: 'needs_you' });

for (const name of ['ask-single', 'exit-plan', 'mcp-permission', 'webfetch-permission']) {
  test(`complete current ${name} is screen-bound, including after segmentation`, () => {
    const pane = read(name), p = pending(pane);
    assert.equal(promptId(p), null);
    assert.match(hash(pane), /^[a-f0-9]{16}$/);
    const dialog = segment(pane).dialog;
    assert.ok(dialog);
    assert.equal(hash(dialog.rows.join('\n')), hash(pane));
    assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(p)), 'screenMenuSafe'), false);
  });
}
for (const name of ['ask-tabbed', 'ask-multiselect']) {
  test(`current ${name} refuses screen answers`, () => assert.equal(hash(read(name)), null));
}
test('missing frame edges, ambiguous cursors and clipped command refuse', () => {
  const pane = read('ask-single');
  assert.equal(hash(pane.split('\n').slice(2).join('\n')), null);
  assert.equal(hash(pane.split('\n').slice(0, 13).join('\n')), null);
  assert.equal(hash(pane.replace('  2. Dates', '❯ 2. Dates')), null);
  assert.equal(hash(read('mcp-permission').replace('Esc to cancel', '')), null);
});
test('state, approval episode, provider and unstable evidence fail closed', () => {
  const pane = read('ask-single');
  for (const state of ['idle', 'working', null, undefined])
    assert.equal(screenMenu(pending(pane), { state }), null);
  for (const overrides of [
    { approvalScope: ['s', null] }, { approvalScope: ['s', NaN] },
    { provider: 'codex' }, { evidenceStable: false },
  ]) assert.equal(hash(pane, overrides), null);
});
test('hash binds visible text, options, episode and unsupported hook identity', () => {
  const pane = read('mcp-permission');
  const toolUse = { id: 'tool-1', name: 'mcp__example__inspect', inputHash: 'a'.repeat(64) };
  const original = hash(pane, { toolUse });
  assert.notEqual(original, hash(pane.replace('fruit', 'dates'), { toolUse }));
  assert.notEqual(original, hash(pane.replace('1. Yes', '1. Proceed'), { toolUse }));
  assert.notEqual(original, hash(pane, { toolUse, approvalScope: ['session-1', 1235] }));
  for (const tool of [
    { ...toolUse, id: 'tool-2' }, { ...toolUse, name: 'mcp__example__change' },
    { ...toolUse, inputHash: 'b'.repeat(64) },
  ]) assert.notEqual(original, hash(pane, { toolUse: tool }));
  assert.equal(original, hash(pane.replace('Tool use', '\x1b[1mTool use\x1b[0m'), { toolUse }));
});
test('tool input supplies an independent multi-question/multiselect refusal', () => {
  for (const questions of [[{}, {}], [{ multiSelect: true }]]) {
    assert.equal(hash(read('ask-single'), { toolUse: { id: 't', name: 'AskUserQuestion', input: { questions } } }), null);
  }
});
test('workspace trust dialog never receives the question exemption', () => {
  const trust = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-claude-trust-v2.1.291.txt'), 'utf8');
  assert.equal(hash(trust, { toolUse: { id: 'question', name: 'AskUserQuestion', evidenceSource: 'hook' } }), null);
});
for (const label of ['Session summary', 'All customers', 'Always on', "Yes, don't ask again"]) {
  test(`only a hook-backed single question exempts answer text: ${label}`, () => {
    const pane = read('ask-single').replace('Mango', label);
    const tool = { id: 'question', name: 'AskUserQuestion', evidenceSource: 'hook' };
    const classify = (text, toolUse) => screenMenu(pending(text, { toolUse }), { state: 'needs_you' });
    assert.equal(classify(pane, tool).options[0].persistent, undefined);
    for (const toolUse of [null, { ...tool, evidenceSource: 'transcript' },
      ...['ExitPlanMode', 'WebFetch', 'mcp__example__inspect'].map(name => ({ ...tool, name }))]) {
      assert.equal(classify(pane, toolUse).options[0].persistent, true);
    }
    for (const name of ['exit-plan', 'mcp-permission', 'webfetch-permission']) {
      const permission = read(name).replace(/(❯ 1\. ).*/, '$1' + label);
      assert.equal(classify(permission, tool).options[0].persistent, true, name);
    }
    assert.equal(classify(pane.replace('☐ Test Fruit', 'Test Fruit'), tool).options[0].persistent, true);
    const permissionFooter = pane.replace('Enter to select · ↑/↓ to navigate · Esc to cancel', 'Esc to cancel');
    assert.equal(classify(permissionFooter, tool).options[0].persistent, true);
    assert.notEqual(classify(permissionFooter, tool).menuHash, classify(pane, tool).menuHash,
      'the hash binds the classification as well as the text');
    assert.equal(classify(pane.split('\n').slice(0, 14).join('\n'), tool)?.options[0].persistent, true,
      'an internal divider without the navigation footer is not positive question evidence');
  });
}
test('free text choices are marked, fixed choices remain usable', () => {
  const result = screenMenu(pending(read('ask-single')), { state: 'needs_you' });
  assert.equal(result.options[0].freeText, undefined);
  assert.equal(result.options[3].freeText, true);
  for (const label of ['Type something.', 'Type something', 'Type\n     something.', 'Other', 'Other (specify)', 'Chat about this']) assert.equal(freeTextOption(label), true);
  assert.equal(freeTextOption('Otherwise continue'), false);
});
test('persistent options cover plan, MCP, session and project permission wordings', () => {
  for (const label of [
    "Yes, don't ask again", "Yes, and don’t ask again for example - inspect commands",
    'Yes, auto-accept edits', 'Yes, and auto-accept edits',
    'Yes, clear context and auto-accept edits', 'Yes, and use auto mode',
    'Yes, and bypass permissions', 'Yes, and switch to accept edits',
    'Yes, and bypass\n     permissions', 'Yes, switch to accept\n     edits',
    'Yes, switch to accept edits mode', 'Yes, skip permissions', 'Yes, disable permission checks',
    'Yes, and always allow access to example', 'Always allow',
    'Yes, and allow all tools from example', 'Yes, allow this tool for the session',
    'Yes, remember this choice', 'Yes, do not ask again', 'Yes, never ask again',
    'Yes, allow access from this project',
  ]) assert.equal(persistentOption(label), true, label);
  for (const label of ['Yes', 'No', 'Yes, manually approve edits', 'No, keep planning'])
    assert.equal(persistentOption(label), false, label);
  assert.equal(screenMenu(pending(read('exit-plan')), { state: 'needs_you' }).options[0].persistent, true);
  assert.equal(screenMenu(pending(read('mcp-permission')), { state: 'needs_you' }).options[1].persistent, true);
});

test('indented rules and checkbox text inside Bash permission bodies are not question dialogs', () => {
  const footer = 'Enter to select · ↑/↓ to navigate · Esc to cancel';
  for (const tab of ['☐ Pick', ' ☐ Pick', '    ☐ Pick']) {
    const pane = `────────────────────────────────
Bash command

    ────────────────────────────────
${tab}
Which option?

❯ 1. Always on
  2. No

${footer}`;
    assert.equal(parsePrompt(pane).singleQuestionDialog, false);
  }
  assert.equal(parsePrompt(read('ask-single').replace(' ☐ Test Fruit', '    ☐ Test Fruit')).singleQuestionDialog, false);
  assert.equal(parsePrompt(read('ask-single')).singleQuestionDialog, true);
});
