const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { claudePanel } = require('../pane-segments.js');

const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

test('real 2.1.355 panels are read as panels, with their text and key hint', () => {
  const cost = claudePanel(fixture('panels/cost-v2.1.355.txt'));
  assert.match(cost.text, /^ {2}Settings {2}Status/);
  assert.match(cost.text, /Estimated cost: +\$0\.0001/);
  assert.equal(cost.hint, '←/→ to switch · esc to close');
  for (const [file, hint] of [['config', /esc to go back$/], ['config-back', /esc to close$/], ['model', /esc to cancel$/], ['resume', /esc to close$/], ['skills', /^esc to close$/], ['add-dir', /esc to cancel$/]]) {
    assert.match(claudePanel(fixture(`panels/${file}-v2.1.355.txt`))?.hint || '', hint, file);
  }
});

test('a chat back at its input box is not a panel, idle or running', () => {
  assert.equal(claudePanel(fixture('panels/cost-closed-v2.1.355.txt')), null);
  for (const file of fs.readdirSync(path.join(__dirname, 'fixtures')).filter(f => /^(?:idle|running|accept-edits|agents)/.test(f) && f.endsWith('.txt'))) {
    assert.equal(claudePanel(fixture(file)), null, file);
  }
});

test('permission and question dialogs share the hint grammar, so the server also requires an idle chat', () => {
  assert.ok(claudePanel(fixture('dialogs/bash-v2.1.341.txt')), 'same grammar: the hook state tells them apart');
});

