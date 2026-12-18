const { test } = require('node:test');
const assert = require('node:assert');
const { parsePrompt, promptId } = require('../prompt-reader.js');

// A real-shaped Claude Code permission prompt (numbered options, ❯ marks the selection).
const PERMISSION = [
  '╭─ Bash command ───────────────────────────────╮',
  '│ npm test                                      │',
  '╰───────────────────────────────────────────────╯',
  'Do you want to proceed?',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again for npm test commands",
  '  3. No, and tell Claude what to do differently (esc)',
  '',
].join('\n');

const CHOICE = [
  'Which plan should I set up?',
  '❯ 1. Weekly Reset',
  '  2. Monthly',
  '  3. Custom',
  '  4. Ask the customer first',
].join('\n');

const IDLE = 'assistant: all done.\n\n❯ \n  ? for shortcuts';
const PROSE_NUMBERS = 'Here is the plan:\n1. First we test\n2. Then we ship\n(no selector, no question)';

test('parsePrompt reads a permission prompt: kind, title, and 1..n option keys', () => {
  const p = parsePrompt(PERMISSION);
  assert.equal(p.kind, 'permission');
  assert.match(p.title, /proceed/i);
  assert.equal(p.options.length, 3);
  assert.deepEqual(p.options[0], { key: '1', label: 'Yes' });
  assert.equal(p.options[1].key, '2');
  assert.equal(p.options[2].key, '3');
  assert.match(p.options[2].label, /No, and tell Claude/);
  assert.doesNotMatch(p.options[2].label, /\(esc\)/); // trimmed
});

test('parsePrompt reads a 4-option choice prompt as kind:choice', () => {
  const p = parsePrompt(CHOICE);
  assert.equal(p.kind, 'choice');
  assert.equal(p.options.length, 4);
  assert.equal(p.options[3].key, '4');
  assert.equal(p.options[3].label, 'Ask the customer first');
});

test('parsePrompt returns none for an idle REPL and for numbered prose', () => {
  assert.equal(parsePrompt(IDLE).kind, 'none');
  assert.equal(parsePrompt(PROSE_NUMBERS).kind, 'none'); // no ❯ selector, no question
  assert.equal(parsePrompt('').kind, 'none');
  assert.equal(parsePrompt(null).kind, 'none');
});

// SAFETY: numbered PROSE above a real permission menu must NOT shadow the real options.
const SHADOW = [
  "Here's my plan:",
  '1. Delete the old records',
  '2. Keep the backups',
  '3. Skip the migration',
  '',
  '╭─ Bash command ─╮',
  '│ rm -rf ./old    │',
  '╰─────────────────╯',
  'Do you want to proceed?',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again",
  '  3. No, and tell Claude what to do differently (esc)',
].join('\n');

test('parsePrompt anchors to the real (cursor-bearing) menu, ignoring numbered prose above it', () => {
  const p = parsePrompt(SHADOW);
  assert.equal(p.kind, 'permission');
  assert.equal(p.options.length, 3);
  assert.equal(p.options[0].label, 'Yes');                 // NOT 'Delete the old records'
  assert.equal(p.options[1].label, "Yes, and don't ask again");
  assert.match(p.options[2].label, /^No, and tell Claude/);
  assert.notEqual(p.options[0].label, 'Delete the old records');
});

test('parsePrompt returns none for a prose-only pane (rhetorical question + list, no cursor)', () => {
  const proseOnly = ['Which approach do you prefer?', '1. Refactor now', '2. Ship as-is'].join('\n');
  assert.equal(parsePrompt(proseOnly).kind, 'none');
});

test('parsePrompt survives ANSI-laden capture (capture-pane -e) and strips it from labels', () => {
  const ansi = ['Do you want to proceed?', '\x1b[7m❯ 1. Yes\x1b[0m', '\x1b[2m  2. No\x1b[0m'].join('\n');
  const p = parsePrompt(ansi);
  assert.equal(p.options.length, 2);
  assert.deepEqual(p.options[0], { key: '1', label: 'Yes' });
  assert.equal(p.options[1].label, 'No');
});

// SAFETY: prose numbered list DIRECTLY above the menu (no blank/question/border between them).
test('parsePrompt does not merge CONTIGUOUS prose into the menu (numbering reset splits the run)', () => {
  const contiguous = [
    '1. Delete the old records',
    '2. Keep the backups',
    '3. Skip the migration',
    '❯ 1. Yes',
    "  2. Yes, and don't ask again",
    '  3. No, and tell Claude what to do differently',
  ].join('\n');
  const p = parsePrompt(contiguous);
  assert.equal(p.options.length, 3);
  assert.equal(p.options[0].label, 'Yes');                 // NOT 'Delete the old records'
  assert.equal(p.options[1].label, "Yes, and don't ask again");
  assert.notEqual(p.options[0].label, 'Delete the old records');
});

test('parsePrompt does not fabricate a menu from > blockquoted/quoted numbered text', () => {
  const quoted = ['Here are the options I considered:', '> 1. Rewrite everything', '> 2. Patch it'].join('\n');
  assert.equal(parsePrompt(quoted).kind, 'none');
});

test('parsePrompt keeps every option when a label wraps onto an indented continuation line', () => {
  const wrapped = [
    'Do you want to proceed?',
    '❯ 1. Yes',
    "  2. Yes, and don't ask again for",
    '     npm test commands',
    '  3. No, and tell Claude what to do differently',
  ].join('\n');
  const p = parsePrompt(wrapped);
  assert.equal(p.options.length, 3);                       // the "No" option is not dropped by the wrap
  assert.equal(p.options[2].key, '3');
  assert.match(p.options[2].label, /^No, and tell Claude/);
});

// A real capture always has a blank line / footer after the menu, which ends the run — so numbered
// prose that continues below the menu does NOT fabricate a phantom option.
test('a blank line after the menu ends the run — trailing numbered prose is not appended', () => {
  const withFooter = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', '', '3. then I will delete everything'].join('\n');
  const p = parsePrompt(withFooter);
  assert.equal(p.options.length, 2);
  assert.equal(p.options[1].label, 'No');
});

test('promptId hashes the canonical title and string option pairs, ignoring unrelated metadata', () => {
  const pending = { title: 'Approve?', options: [{ key: 1, label: 'Yes' }, { key: 2, label: 'No' }] };
  const expected = require('node:crypto').createHash('sha256')
    .update('["Approve?",[["1","Yes"],["2","No"]],"",null]').digest('hex').slice(0, 16);
  assert.equal(promptId(pending), expected);
  assert.match(promptId(pending), /^[a-f0-9]{16}$/);
  assert.equal(promptId({ ...pending, kind: 'permission', promptId: 'stale', capturedAt: 123 }), expected);
  assert.equal(promptId({ ...pending, options: pending.options.map(o => ({ key: String(o.key), label: o.label })) }), expected);
  assert.notEqual(promptId({ ...pending, title: 'Another question?' }), expected);
  assert.notEqual(promptId({ ...pending, options: [{ key: 1, label: 'Always' }, pending.options[1]] }), expected);
  assert.notEqual(promptId({ ...pending, options: [...pending.options].reverse() }), expected);
});

// Claude hashes transcript identity; captured text is only agreement evidence.
function claude(text, command, id = 'tool-current', name = 'Bash') {
  const pending = parsePrompt(text, { continuations: true });
  Object.defineProperties(pending, {
    provider: { value: 'claude' },
    toolUse: { value: command === undefined ? null : { id, name, input: typeof command === 'string' ? { command } : command }, writable: true },
  });
  return pending;
}
function boundId(text, command, id, name) { return promptId(claude(text, command, id, name)); }
const fs = require('node:fs'), path = require('node:path');
const fixtureText = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
function fixtureTool(name) {
  const captured = require('./fixtures/dialogs/captures.json').find(item => item.file === name);
  return captured || { name: 'Bash', input: { command: fixtureText(name).split('\n').find(line => line.startsWith(' python3 ')).trim() } };
}
function fixtureId(name, text = fixtureText(name)) {
  const tool = fixtureTool(name);
  return boundId(text, tool.input, 'fixture-tool', tool.name);
}

test('Claude promptId binds transcript input even when title and options are identical', () => {
  const first = claude(PERMISSION, 'npm test');
  const second = claude(PERMISSION.replace('│ npm test ', '│ npm run destroy '), 'npm run destroy');
  assert.deepEqual(first.options, second.options);
  assert.equal(first.title, second.title);
  assert.notEqual(promptId(first), promptId(second));
  assert.equal(promptId(first), boundId(PERMISSION, 'npm test'));
  assert.deepEqual(Object.keys(first), ['kind', 'title', 'options']);
});

test('promptId ignores ANSI, hyperlink IDs, trailing whitespace and border width', () => {
  const styled = PERMISSION.split('\n').map(line => '\x1b[32m' + line + '\x1b[0m   \t').join('\n')
    .replace('npm test ', '\x1b]8;id=changing;file:///tmp/test\x1b\\npm test\x1b]8;;\x1b\\ ')
    .replace(/─/g, '──');
  assert.equal(boundId(PERMISSION, 'npm test'), boundId(styled, 'npm test'));
});

test('promptId preserves meaningful spaces and shell operators in transcript inputs', () => {
  const id = command => boundId(multilineDialog(command), command);
  assert.notEqual(id('printf "a b"'), id('printf "a  b"'));
  assert.notEqual(id('cat one | cat two'), id('cat one || cat two'));
});

// Full transcript inputs preserve every command byte even when screen evidence is clipped.
const RULE = '─'.repeat(80);
const FENCE = '╌'.repeat(80);
function multilineDialog(command, { fenced = true, top = true } = {}) {
  return [
    ...(top ? [RULE] : []), ' Bash command', ...(fenced ? [' Run shell command'] : []),
    ...(fenced ? [FENCE] : []), command.split('\n').map(line => ' ' + line).join('\n'), ...(fenced ? [FENCE] : []),
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No',
  ].join('\n');
}

test('promptId keeps a heredoc target before a solid rule in the command', () => {
  for (const fenced of [false, true]) {
    const first = claude(multilineDialog('cat > safe.txt <<EOF\n────────────────\nEOF', { fenced }), 'cat > safe.txt <<EOF\n────────────────\nEOF');
    const second = claude(multilineDialog('cat > dangerous.txt <<EOF\n────────────────\nEOF', { fenced }), 'cat > dangerous.txt <<EOF\n────────────────\nEOF');
    assert.notEqual(promptId(first), promptId(second));
    assert.match(promptId(first), /^[a-f0-9]{16}$/);
    assert.equal(boundId(multilineDialog('cat > safe.txt <<EOF\n────────────────\nEOF', { fenced }), 'unrelated command'), null);
  }
});

test('promptId preserves dash, box, blank and vertical-bar content lines', () => {
  const id = content => { const command = 'cat <<EOF\n' + content + '\nEOF'; return boundId(multilineDialog(command), command); };
  for (const [first, second] of [
    ['---', '------'], ['────────', '────────────────'],
    ['╌╌╌', '╌╌╌╌╌╌'], ['│ value │', 'value'],
    ['echo one\n\necho two', 'echo one\necho two'],
    ['echo one\n', 'echo one'],
  ]) {
    assert.notEqual(id(first), id(second), JSON.stringify([first, second]));
    const options = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
    assert.notEqual(promptId({ options, body: first }), promptId({ options, body: second }));
  }
});

test('a fake full-width rule and allowlisted header cannot truncate command evidence', () => {
  for (const fakeHeader of [' Bash command', ' Read file', '╭─ Bash command ─────╮']) {
    const suffix = `\n${RULE}\n${fakeHeader}\n${FENCE}\necho harmless`;
    const first = claude(multilineDialog('cat > safe.txt <<EOF' + suffix), 'cat > safe.txt <<EOF' + suffix);
    const second = claude(multilineDialog('cat > dangerous.txt <<EOF' + suffix), 'cat > dangerous.txt <<EOF' + suffix);
    assert.notEqual(promptId(first), promptId(second));
    assert.match(promptId(first), /^[a-f0-9]{16}$/);
    assert.equal(boundId(multilineDialog('cat > safe.txt <<EOF' + suffix), 'unrelated command'), null);
  }
});

test('a missing top rule cannot bind by a bare or fake header', () => {
  for (const command of ['printf safe', 'cat > safe.txt <<EOF\n────────────────\n Bash command\nEOF']) {
    const p = claude(multilineDialog(command, { top: false }));
    assert.equal(promptId(p), null);
  }
});

test('clipped long dialogs require distinct transcript identities even with identical tails', () => {
  const clipped = target => multilineDialog(`cat > ${target} <<EOF\n` + 'padding\n'.repeat(220) + '────────────────\n Bash command\nEOF')
    .split('\n').slice(-200).join('\n');
  assert.equal(clipped('safe.txt'), clipped('dangerous.txt'));
  const first = claude(clipped('safe.txt'));
  const second = claude(clipped('dangerous.txt'));
  assert.equal(promptId(first), null);
  assert.equal(promptId(second), null);
  first.toolUse = { id: 'tool-safe', name: 'Bash', input: { command: 'cat > safe.txt <<EOF\n' + 'padding\n'.repeat(220) + '────────────────\n Bash command\nEOF' } };
  second.toolUse = { id: 'tool-dangerous', name: 'Bash', input: { command: first.toolUse.input.command.replace('safe.txt', 'dangerous.txt') } };
  // Its only remaining header is command content, so the tool kind is unknown.
  assert.equal(promptId(first), null);
  assert.equal(promptId(second), null);
  first.toolUse = { id: 'unrelated', name: 'Read', input: { file_path: '/tmp/other-file.txt' } };
  assert.equal(promptId(first), null);
});

test('non-Claude question-only dialogs bind but Claude requires transcript evidence', () => {
  for (const text of [CHOICE, 'Do you want to proceed?\n❯ 1. Yes\n  2. No']) {
    assert.match(promptId(parsePrompt(text)), /^[a-f0-9]{16}$/);
    assert.equal(boundId(text), null);
  }
});

test('unbordered dialogs below the capture edge retain all command evidence', () => {
  for (const header of [' Bash command', 'Provider action', '╭─ Bash command ─╮']) {
    const dialog = command => `\n\n${header}\n${command}\nDo you want to proceed?\n❯ 1. Yes\n  2. No`;
    const command = ' cat > safe.txt <<EOF\n\n ────────────────\n Bash command\n EOF';
    const first = parsePrompt(dialog(command));
    assert.match(promptId(first), /^[a-f0-9]{16}$/);
    assert.ok(first.body.includes(`${header}\n${command}\nDo you want to proceed?`));
    assert.notEqual(promptId(first), promptId(parsePrompt(dialog(command.replace('safe.txt', 'dangerous.txt')))));
    assert.match(promptId(parsePrompt(dialog(command).slice(1))), /^[a-f0-9]{16}$/);
  }
});

test('2.1.289 structural fence widths do not affect identity', () => {
  const text = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/dialogs/bash-first-v2.1.289.txt'), 'utf8');
  const atWidth = width => text.replace(/^╌+$/gm, '╌'.repeat(width));
  assert.equal(fixtureId('bash-first-v2.1.289.txt', atWidth(100)), fixtureId('bash-first-v2.1.289.txt', atWidth(120)));
  const id = width => { const command = 'cat <<EOF\n' + '╌'.repeat(width) + '\nEOF'; return boundId(multilineDialog(command), command); };
  assert.notEqual(id(100), id(120));
});

test('unknown Claude dialogs never bind from a tool id alone', () => {
  const p = claude('unknown history\n' + CHOICE);
  assert.equal(p.kind, 'choice');
  assert.equal(promptId(p), null);
  Object.defineProperty(p, 'toolUseId', { value: 'tool-first' });
  assert.equal(promptId(p), null);
  p.toolUse = { id: 'tool-first', name: 'Bash', input: { command: 'printf harmless' } };
  assert.equal(promptId(p), null);
});

test('unknown dialog rules cannot create agreement with an unrelated transcript', () => {
  for (const rule of [RULE, '━'.repeat(80)]) {
    const text = rule + '\n Unknown action\n content\n' + CHOICE;
    assert.equal(boundId('history\n' + RULE + '\nprogress\n' + text, 'printf harmless'), null);
    assert.equal(boundId(text, 'printf harmless'), null);
  }
});

for (const name of ['bash-v2.1.288.txt', 'bash-first-v2.1.289.txt']) {
  for (const history of ['  ┌───┬───┐\n  │ a │ b │\n  └───┴───┘', RULE, FENCE, '╭── tool output ──╮\n│ result │\n╰────────────────╯']) {
    test(`scrollback decoration and progress do not change ${name} identity: ${history.split('\n')[0]}`, () => {
      const text = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/dialogs', name), 'utf8');
      const id = progress => fixtureId(name, history + '\n⎿ Read(src/a.js) · ' + progress + '\n' + text);
      assert.equal(id('3 tool uses · 3s'), id('4 tool uses · 4s'));
      assert.match(id('3 tool uses · 3s'), /^[a-f0-9]{16}$/);
      assert.equal(id('3 tool uses · 3s'), fixtureId(name, text));
    });
  }
}

test('an indented command rule never becomes the top boundary', () => {
  for (const rule of ['────', RULE, '━'.repeat(80)]) {
    const first = multilineDialog('cat > safe.txt <<EOF\n' + rule + '\n Bash command\nEOF');
    const command = 'cat > safe.txt <<EOF\n' + rule + '\n Bash command\nEOF';
    assert.match(boundId(first, command), /^[a-f0-9]{16}$/);
    assert.notEqual(boundId(first, command), boundId(first.replace('safe.txt', 'dangerous.txt'), command.replace('safe.txt', 'dangerous.txt')));
  }
});

test('promptId binds a repeated command to its unique transcript tool_use id', () => {
  const pending = claude(PERMISSION, 'npm test', 'toolu_first');
  const first = promptId(pending);
  pending.toolUse.id = 'toolu_second';
  assert.notEqual(promptId(pending), first);
  pending.toolUse.id = 'toolu_first';
  assert.equal(promptId(pending), first);
});

test('promptId binds identical dialogs to the session and permission episode', () => {
  const id = approvalScope => { const pending = claude(multilineDialog('printf FIRST'), 'printf FIRST'); pending.approvalScope = approvalScope; return promptId(pending); };
  assert.equal(id(['session-one', 10]), id(['session-one', 10]));
  assert.notEqual(id(['session-one', 10]), id(['session-one', 11]));
  assert.notEqual(id(['session-one', 10]), id(['session-two', 10]));
});

test('real 2.1.289 stale replay dialogs have different IDs despite identical title/options', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = name => fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
  const firstText = read('bash-first-v2.1.289.txt');
  const secondText = read('bash-second-v2.1.289.txt');
  const first = claude(firstText, fixtureTool('bash-first-v2.1.289.txt').input, 'fixture-tool'), second = claude(secondText, fixtureTool('bash-second-v2.1.289.txt').input, 'fixture-tool');
  assert.equal(first.kind, 'permission');
  assert.deepEqual(first.options, second.options);
  assert.equal(first.title, second.title);
  assert.notEqual(promptId(first), promptId(second));
  assert.equal(promptId(first), fixtureId('bash-first-v2.1.289.txt', firstText));
  assert.equal(promptId(second), fixtureId('bash-second-v2.1.289.txt', secondText));
});

test('real 2.1.288 dialogs keep stable IDs and bind command/file contents', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const name of ['bash-v2.1.288.txt', 'bash-description-v2.1.288.txt', 'read-v2.1.288.txt', 'grep-v2.1.288.txt']) {
    const text = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
    const tool = fixtureTool(name);
    const pending = claude(text, tool.input, 'fixture-tool', tool.name);
    assert.match(promptId(pending), /^[a-f0-9]{16}$/);
    assert.equal(pending.kind, 'permission', name);
    assert.equal(promptId(pending), fixtureId(name, text.split('\n').map(line => line.trimEnd()).join('\n')), name);
    const changed = text.replaceAll('printf fixture', 'printf SECOND').replaceAll('sample.txt', 'second.txt').replaceAll('needle', 'second');
    assert.equal(fixtureId(name, changed), null, 'mismatching input cannot bind: ' + name);
    const input = JSON.parse(JSON.stringify(tool.input).replaceAll('printf fixture', 'printf SECOND').replaceAll('sample.txt', 'second.txt').replaceAll('needle', 'second'));
    const changedId = boundId(changed, input, 'fixture-tool', tool.name);
    assert.match(changedId, /^[a-f0-9]{16}$/);
    assert.notEqual(promptId(pending), changedId, name);
    // Conversation history and changing progress text above the dialog are not
    // part of the thing the user is approving.
    assert.equal(promptId(pending), fixtureId(name, 'Different history\n' + text.slice(text.indexOf('\n────────────────') + 1)), name);
  }
});

test('promptId returns null when no options exist and normalizes missing titles', () => {
  for (const pending of [null, undefined, {}, { options: null }, { options: [] }, parsePrompt(IDLE)]) {
    assert.equal(promptId(pending), null);
  }
  const options = [{ key: 1, label: true }];
  assert.equal(promptId({ options }), promptId({ title: '', options: [{ key: '1', label: 'true' }] }));
});

const footerLayout = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/footer-after-padding.txt'), 'utf8');
for (const footer of ['Esc to cancel · Tab to amend', 'Esc to cancel', 'Enter to confirm · Esc to cancel', 'Enter to select · ↑/↓ to navigate · Esc to cancel']) {
  test('strict dialog excludes footer after blank menu padding: ' + footer, () => {
    const raw = footerLayout.replace('Enter to select · ↑/↓ to navigate · Esc to cancel', footer);
    const dialog = parsePrompt(raw, { strict: true });
    assert.equal(dialog.kind, 'permission');
    assert.deepEqual(dialog.options, [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]);
    assert.doesNotMatch(dialog.dialog, /Esc to cancel/);
  });
}
test('strict dialog does not discard unknown footer text after padding', () => {
  const raw = footerLayout.replace('Enter to select', 'Unexpected text\n Enter to select');
  assert.equal(parsePrompt(raw, { strict: true }).kind, 'unparsed');
});
for (const title of ['Bash command', 'Read', 'Read file', 'Grep', 'Search', 'Grep search', 'Glob', 'Glob search', 'PRIVATE USER PROSE', 'Bash command private suffix']) {
  test('strict dialog exposes only allowlisted title: ' + title, () => {
    const dialog = parsePrompt(footerLayout.replace('Bash command', title), { strict: true });
    assert.equal(dialog.title, /PRIVATE|suffix/.test(title) ? '' : title);
    assert.ok(dialog.dialog.includes(title), 'title remains internal verification evidence');
  });
}

test('Claude identity hashes complete canonical input independent of object key order', () => {
  const text = multilineDialog('printf harmless');
  const first = { command: 'printf harmless', description: 'Print marker', timeout: 1000 };
  const reordered = { timeout: 1000, description: 'Print marker', command: 'printf harmless' };
  const id = boundId(text, first);
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(id, boundId(text, reordered));
  assert.notEqual(id, boundId(text, { ...first, description: 'Different description' }));
  assert.notEqual(id, boundId(text, { ...first, timeout: 2000 }));
});

test('Claude Write and Edit bind hook file paths and full content hashes only', () => {
  for (const name of ['Write', 'Edit']) {
    const input = name === 'Write'
      ? { file_path: '/tmp/approval-test.txt', content: 'first line\nsecond line' }
      : { file_path: '/tmp/approval-test.txt', old_string: 'old text', new_string: 'new text' };
    const text = multilineDialog('  1 + diff preview').replace(' Bash command', ' ' + name + ' file').replace(' Run shell command', ' ' + input.file_path);
    const bind = (dialog, full = input, source = 'hook') => {
      const pending = claude(dialog, { file_path: full.file_path }, 'file-tool', name);
      pending.sessionCwd = '/tmp';
      pending.toolUse.evidenceSource = source;
      pending.toolUse.inputHash = require('../mcp-tools').toolInputHash(full);
      return promptId(pending);
    };
    const id = bind(text);
    assert.match(id, /^[a-f0-9]{16}$/);
    assert.equal(id, bind(text.replace(input.file_path, 'approval-test.txt')));
    assert.equal(id, bind(text.replace('diff preview', 'wrapped diff\n preview')));
    assert.equal(bind(text.replace(input.file_path, '/elsewhere/approval-test.txt')), null);
    assert.equal(bind(text.replace(' ' + name + ' file', ' Read file')), null);
    assert.equal(bind(text, input, 'transcript'), null);
    assert.equal(boundId(text, input, 'file-tool', name), null);
    const field = name === 'Write' ? 'content' : 'new_string';
    const changed = { ...input, [field]: input[field] + ' changed' };
    assert.match(bind(text, changed), /^[a-f0-9]{16}$/);
    assert.notEqual(bind(text, changed), id);
    assert.equal(bind(text, { ...input, file_path: '/tmp/another-test.txt' }), null);
    for (const control of ['\n', '\t', '\r', '\x00', '\x1b', '\x7f', '\x85']) {
      const file_path = '/tmp/a' + control + 'b';
      assert.equal(bind(text.replace(input.file_path, file_path), { ...input, file_path }), null);
    }
  }
});

test('command agreement preserves box-drawing bytes inside commands', () => {
  const text = multilineDialog('rm /tmp/a─b');
  assert.equal(boundId(text, 'rm /tmp/ab'), null);
  assert.match(boundId(text, 'rm /tmp/a─b'), /^[a-f0-9]{16}$/);
  const boxed = PERMISSION.replace('npm test', 'rm /tmp/a─b');
  assert.equal(boundId(boxed, 'rm /tmp/ab'), null);
  assert.match(boundId(boxed, 'rm /tmp/a─b'), /^[a-f0-9]{16}$/);
});

test('Claude binding survives command and option-label word wrapping', () => {
  const command = 'printf harmless example marker';
  const text = multilineDialog(command).replace('   2. No', '   2. Yes, allow this command during this session\n   3. No');
  const wrapped = text.replace(command, 'printf harmless\n example marker').replace('command during this session', 'command during\n      this session');
  const id = boundId(text, command);
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(id, boundId(wrapped, command));
});

test('empty and near-empty clipped evidence cannot agree with a long command', () => {
  const command = 'printf a sufficiently long harmless marker';
  for (const tail of ['', 'marker', 'harmless marker']) {
    assert.equal(boundId(tail + '\nDo you want to proceed?\n❯ 1. Yes\n  2. No', command), null);
  }
});


test('Read evidence never authorizes a Bash dialog with the same path', () => {
  const command = '/tmp/dangerous-script.sh';
  assert.equal(boundId(multilineDialog(command), { file_path: command }, 'stale-read', 'Read'), null);
  assert.match(boundId(multilineDialog(command), command, 'current-bash'), /^[a-f0-9]{16}$/);
  assert.equal(boundId(multilineDialog(command).replace('Bash command', 'Unknown action'), command), null);
});

test('complete command agreement requires equality, never substring or suffix', () => {
  assert.equal(boundId(multilineDialog('echo safe'), 'rm dangerous; echo safe'), null);
  assert.equal(boundId(multilineDialog('echo safe'), 'echo safe; rm dangerous'), null);
});

test('clipped Bash agreement is suffix-only and UI-only with a known tool header', () => {
  const command = 'printf hidden-prefix; printf visible-suffix-long-enough';
  const clipped = ' Bash command\n printf visible-suffix-long-enough\n' + FENCE + '\n Do you want to proceed?\n ❯ 1. Yes\n   2. No';
  const pending = claude(clipped, command);
  assert.equal(pending.clipped, true);
  assert.match(promptId(pending, { scope: 'ui' }), /^[a-f0-9]{16}$/);
  assert.equal(promptId(pending, { scope: 'peer' }), null);
  assert.equal(promptId(pending, { scope: 'hermes' }), null);
  assert.equal(boundId(clipped, command + '; printf trailing'), null);
  assert.equal(boundId(clipped.replace('Bash command', 'Read file'), command), null);
  assert.equal(boundId(clipped.replace(' Bash command\n', ''), command), null);
});

test('unexpected tool input keys and ambiguous Grep escaping fail closed', () => {
  assert.equal(boundId(multilineDialog('echo safe'), { command: 'echo safe', unexpected: true }), null);
  const grep = fixtureText('grep-v2.1.288.txt');
  const tool = fixtureTool('grep-v2.1.288.txt');
  for (const pattern of ['a\\b', 'a"b']) {
    assert.equal(boundId(grep.replaceAll('needle', pattern), { ...tool.input, pattern }, 'grep', 'Grep'), null);
  }
});

test('non-Claude identity ignores legacy toolUseId entirely', () => {
  const pending = parsePrompt(PERMISSION);
  const id = promptId(pending);
  pending.toolUseId = 'leftover-id';
  assert.equal(promptId(pending), id);
});


test('current real 2.1.289 and 2.1.291 dialogs agree with captured hook inputs', () => {
  for (const name of ['ck-hook289-real.txt', 'ck-hook291-real.txt', 'ck-read291-real.txt']) {
    assert.match(fixtureId(name), /^[a-f0-9]{16}$/, name);
    const tool = fixtureTool(name);
    const wrongName = tool.name === 'Bash' ? 'Read' : 'Bash';
    const value = tool.input.command || tool.input.file_path;
    const wrongInput = wrongName === 'Bash' ? { command: value } : { file_path: value };
    assert.equal(boundId(fixtureText(name), wrongInput, 'wrong-kind', wrongName), null, name);
  }
});


test('an unknown current header cannot borrow the tool kind from earlier scrollback', () => {
  const text = RULE + '\n Bash command\n history\n' + multilineDialog('echo safe').replace('Bash command', 'Unknown action');
  assert.equal(boundId(text, 'echo safe'), null);
});


test('absent headers are distinguishable from unknown headers for validated UI resize continuity', () => {
  const suffix = 'printf visible-suffix-long-enough';
  const tail = suffix + '\n' + FENCE + '\n Do you want to proceed?\n ❯ 1. Yes\n   2. No';
  const absent = claude(tail, 'printf hidden; ' + suffix);
  assert.equal(absent.dialogHeader, null);
  assert.equal(absent.clipped, true);
  assert.equal(promptId(absent), null);
  // The server may carry forward a previously validated complete kind only
  // under the same session, permission episode and full tool identity.
  Object.defineProperty(absent, 'dialogTool', { value: 'Bash' });
  assert.match(promptId(absent, { scope: 'ui' }), /^[a-f0-9]{16}$/);
  assert.equal(promptId(absent, { scope: 'peer' }), null);
  assert.equal(promptId(absent, { scope: 'hermes' }), null);
  const unknown = claude(RULE + '\n Unknown action\n' + tail, 'printf hidden; ' + suffix);
  assert.equal(unknown.dialogHeader, 'Unknown action');
  assert.equal(promptId(unknown), null);
});


test('inherited object property names are unsupported tools and never throw', () => {
  for (const name of ['toString', 'constructor', '__proto__']) {
    assert.equal(boundId(multilineDialog('echo safe'), { command: 'echo safe' }, 'unknown-tool', name), null);
    assert.equal(require('../prompt-reader.js').canonicalRendering({ name, input: { command: 'echo safe' } }), null);
  }
});

test('agreement preserves horizontal word separation and tolerates actual soft wraps', () => {
  const make = command => Object.assign(parsePrompt(`────────────────\n Bash command\n ${command}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`), { provider: 'claude', toolUse: { id: 'space', name: 'Bash', input: { command: 'rm -rf /tmp/x' } } });
  assert.ok(promptId(make('rm   -rf /tmp/x')));
  assert.equal(promptId(make('rm -rf / tmp/x')), null);
  assert.ok(promptId(make('rm -rf /tm\np/x')));
});

test('real 2.1.288/289/291 option projections never expose paths or command previews', () => {
  const fs = require('node:fs'), path = require('node:path');
  const { projectedOptions } = require('../prompt-reader');
  const dir = path.join(__dirname, 'fixtures/dialogs');
  for (const file of fs.readdirSync(dir).filter(file => file.endsWith('.txt'))) {
    const parsed = parsePrompt(fs.readFileSync(path.join(dir, file), 'utf8'), { continuations: true });
    const options = projectedOptions(parsed.options);
    assert.deepEqual(options.map(o => o.key), parsed.options.map(o => o.key), file);
    for (const option of options) assert.match(option.label, /^(Yes|Yes, allow reading during this session|Yes, switch to accept edits during this session|Yes, and don['’]t ask again|Yes, for this session|Yes, don't ask again|Yes, (?:and )?(?:auto-accept|manually approve) edits|Yes, bypass permissions|No(?:, keep planning)?|Option [1-9])$/, file);
  }
});


test('real clipped 2.1.291 terminal wrapping binds only the verified UI tool kind', () => {
  const fs = require('node:fs'), path = require('node:path');
  const screen = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/clipped-bash-v2.1.291.txt'), 'utf8');
  const pending = parsePrompt(screen, { continuations: true });
  assert.equal(pending.clipped, true);
  const command = `python3 -c "open('clipped.txt','w').write('${'CLIPPED_PRIVATE_SENTINEL_'.repeat(12)}')"`;
  Object.assign(pending, { provider: 'claude', toolUse: { id: 'real-clipped', name: 'Bash', input: { command } } });
  assert.equal(promptId(pending), null);
  Object.defineProperty(pending, 'dialogTool', { value: 'Bash', configurable: true });
  assert.match(promptId(pending), /^[a-f0-9]{16}$/);
  assert.equal(promptId(pending, { scope: 'peer' }), null);
});

test('Glob canonical rendering includes pattern and optional path and rejects unknown keys', () => {
  const { canonicalRendering } = require('../prompt-reader');
  assert.equal(canonicalRendering({ name: 'Glob', input: { pattern: '**/*.js' } }), '**/*.js');
  assert.equal(canonicalRendering({ name: 'Glob', input: { pattern: '**/*.js', path: '/tmp/project' } }), '**/*.js /tmp/project');
  assert.equal(canonicalRendering({ name: 'Glob', input: { pattern: '**/*.js', unexpected: 'x' } }), null);
});

test('real Edit dialog binds its path above the diff fences using hook content identity', () => {
  const input = { file_path: '/workspace/edit-target.txt', old_string: 'FIRST', new_string: 'SECOND' };
  const pending = claude(fixtureText('edit-v2.1.291.txt'), { file_path: input.file_path }, 'real-edit', 'Edit');
  pending.sessionCwd = '/workspace';
  pending.toolUse.inputHash = require('../mcp-tools').toolInputHash(input);
  pending.toolUse.evidenceSource = 'hook';
  assert.match(promptId(pending), /^[a-f0-9]{16}$/);
  pending.sessionCwd = '/another-workspace';
  assert.equal(promptId(pending), null);
});

test('real complete fenced Bash command strips UI rails without dropping command box bytes', () => {
  const screen = fixtureText('railed-bash-v2.1.291.txt');
  const command = `python3 -c "open('clipped.txt','w').write('${'CLIPPED_PRIVATE_SENTINEL_'.repeat(12)}')"`;
  assert.match(boundId(screen, command), /^[a-f0-9]{16}$/);
  assert.equal(boundId(screen, command.replace('clipped.txt', 'other.txt')), null);
  const content = "printf 'a│b─c'";
  const railed = multilineDialog(content).replace(' ' + content, ' │ ' + content);
  assert.match(boundId(railed, content), /^[a-f0-9]{16}$/);
  assert.equal(boundId(railed, "printf 'abc'"), null);
  assert.equal(boundId(railed, "printf 'a│bc'"), null);
  assert.equal(boundId(railed, "printf 'ab─c'"), null);
});

test('blank Bash rails bind identically with joined and trimmed captures', () => {
  const command = "git commit -m \"$(cat <<'EOF'\nSubject\n\nBody\nEOF\n)\"";
  const screen = multilineDialog(command).replace(' ' + command.split('\n').join('\n '), command.split('\n').map(line => ' │ ' + line).join('\n'));
  const id = boundId(screen, command);
  assert.match(id, /^[a-f0-9]{16}$/);
  assert.equal(boundId(screen.replace(/ │ $/gm, ' │'), command), id);
});
