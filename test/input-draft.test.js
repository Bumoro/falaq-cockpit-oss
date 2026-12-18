const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inputDraft } = require('../chats');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'dialogs', name), 'utf8');
const box = text => '────────────\n❯ ' + text + '\n────────────\n? for shortcuts';

test('real Claude 2.1.291 suggestion is dim; typing its first character is a draft', () => {
  assert.equal(inputDraft(fixture('suggestion-ghost-v2.1.29x.txt')), '');
  assert.equal(inputDraft(fixture('typed-draft-v2.1.29x.txt')), 'W');
  assert.equal(inputDraft(box('W\x1b[2mrite THIRD into third.txt with Bash.\x1b[0m')),
    'Write THIRD into third.txt with Bash.');
  assert.equal(inputDraft(box('Write THIRD into third.txt with Bash.')), 'Write THIRD into third.txt with Bash.');
});

test('normal pasted multiline input and a typed prefix remain drafts beside ghost text', () => {
  assert.equal(inputDraft(box('echo GHOST-OK\n  second pasted line')), 'echo GHOST-OK\n  second pasted line');
  assert.equal(inputDraft(box('echo\x1b[2m GHOST-OK\x1b[0m')), 'echo GHOST-OK');
  assert.equal(inputDraft(box('\x1b[90mreal draft\x1b[0m')), 'real draft');
});

test('unknown attributes cannot inherit or combine with placeholder styling', () => {
  for (const style of ['\x1b[2;999m', '\x1b[999;2m', '\x1b[2m\x1b[999m', '\x1b[38;5;244m\x1b[3m']) {
    assert.equal(inputDraft(box(style + 'real draft\x1b[0m')), 'real draft', JSON.stringify(style));
    assert.equal(inputDraft(box(style + 'Ask anything\x1b[0m')), 'Ask anything', JSON.stringify(style));
  }
  assert.equal(inputDraft(box('Ask anything')), 'Ask anything');
});

test('unsupported and malformed foreground/background SGR fails closed', () => {
  for (const style of [
    '38:5:244', '48:2:0:0:2', '38;5', '38;2;128;128', '38;5;256',
    '38;9;0;2', '48;2;0;0', '48;5;2', '48;2;0;0;2', '2;;38;5;244',
  ]) {
    assert.equal(inputDraft(box('\x1b[2m\x1b[' + style + 'mreal draft\x1b[0m')), 'real draft', style);
  }
});

test('ghost styling and uncertainty persist across rows until an explicit reset', () => {
  assert.equal(inputDraft(box('\x1b[2mghost first\n  ghost second\x1b[0m')), '');
  assert.equal(inputDraft(box('\x1b[2mghost first\n\x1b[22m  typed second')), 'typed second');
  assert.equal(inputDraft(box('\x1b[2;999mfirst\n  second\x1b[0m')), 'first\n  second');
  assert.equal(inputDraft(box('\x1b[999m\x1b[0;2mknown ghost\x1b[0m')), '');
  assert.equal(inputDraft(box('\x1b[38;5;244mgrey ghost\x1b[39m typed')), 'grey ghost typed');
});

// Full capture-pane -e evidence from phase1-fixup5-evidence, including the
// submitted prompt background closed with SGR 49 and no later SGR 0.
// Splice only the box contents to model later idle suggestions and typing.
function withInput(pane, input) {
  const lines = pane.split('\n');
  const borders = lines.flatMap((line, index) => line.includes('─'.repeat(100)) ? [index] : []);
  const [start, end] = borders.slice(-2);
  return [...lines.slice(0, start + 1), '\x1b[39m❯\u00a0' + input, ...lines.slice(end)].join('\n');
}

test('full colour panes isolate prose transcript styles from ghost and typed input', () => {
  for (const name of ['full-pane-race-stall-pane.txt', 'full-pane-ck-fixup5-file-color-pane.txt']) {
    const pane = fixture(name);
    assert.equal(inputDraft(withInput(pane, '\x1b[2mWrite THIRD into third.txt with Bash.\x1b[0m')), '', name);
    assert.equal(inputDraft(withInput(pane, 'W')), 'W', name);
    assert.equal(inputDraft(withInput(pane, 'W\x1b[2mrite THIRD into third.txt with Bash.\x1b[0m')),
      'Write THIRD into third.txt with Bash.', name);
    assert.equal(inputDraft(withInput(pane, '\x1b[2;999munknown draft\x1b[0m')), 'unknown draft', name);
  }
  assert.equal(inputDraft(fixture('full-pane-placeholder-color.txt')), '');
});

test('known input attributes expire independently and unknown codes remain fail closed', () => {
  for (const [set, reset] of [['1', '22'], ['3', '23'], ['4', '24'], ['7', '27'], ['48;5;237', '49']]) {
    assert.equal(inputDraft(box(`\x1b[${set}m\x1b[${reset}m\x1b[2mghost`)), '', set);
    assert.equal(inputDraft(box(`\x1b[${set}m\x1b[2mtyped`)), 'typed', set);
    assert.equal(inputDraft(box(`\x1b[999;${set}m\x1b[${reset}m\x1b[2mtyped`)), 'typed', set);
  }
  assert.equal(inputDraft(box('\x1b[1;3m\x1b[22m\x1b[2mtyped')), 'typed');
  assert.equal(inputDraft(box('\x1b[2m\x1b[22mtyped')), 'typed');
  assert.equal(inputDraft(box('\x1b[38;5;244m\x1b[39mtyped')), 'typed');
});


test('real Claude prose-only ghost and long paste chip preserve draft distinctions', () => {
  assert.equal(inputDraft(fixture('real-prose-ghost-before.txt')), '');
  assert.equal(inputDraft(fixture('real-long-paste-chip.txt')), '[Pasted text #1 +34 lines]');
});

test('real Codex idle capture has an empty ghost composer despite historical cursors', () => {
  const pane = fixture('real-codex-idle.txt');
  assert.ok(require('../pane-segments').segment(pane, 'codex').composer);
  assert.equal(inputDraft(pane, 'codex'), '');
});


test('placeholder text needs verified ghost styling to count as empty', () => {
  const typed = fixture('typed-draft-v2.1.29x.txt');
  for (const text of ['Press up to edit queued messages', 'Try "fix lint errors"',
    'Ask anything', 'Ask anything...', 'Ask anything…']) {
    assert.equal(inputDraft(typed.replace('W', text)), text);
    assert.equal(inputDraft(box(text)), text, 'unstyled: ' + text);
    for (const style of ['2', '38;5;244', '38;2;128;128;128']) {
      assert.equal(inputDraft(box('\x1b[' + style + 'm' + text + '\x1b[0m')), '', style + ': ' + text);
    }
  }
  assert.equal(inputDraft(fixture('full-pane-placeholder-color.txt')), '');
});
