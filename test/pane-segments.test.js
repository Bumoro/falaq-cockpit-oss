const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripVTControlCharacters: plain } = require('node:util');
const { segment } = require('../pane-segments');
const { idleFooter, codexIdleFooter } = require('../input-policy');
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const texts = ['1. Review', '2) Review', '❯ 3. x', 'text containing esc to interrupt',
  'Do you want to proceed?', '? for shortcuts', 'manual mode on',
  'multi-line wrapped text\n4. continuation',
  'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel'];

// Splice only the content of the actual capture's last composer. Boundaries,
// status, transcript, footer and ANSI outside the draft remain real evidence.
function withDraft(pane, provider, text) {
  const rows = pane.split('\n');
  const visible = rows.map(plain);
  const cursor = provider === 'codex' ? '›' : '❯';
  const start = visible.findLastIndex(row => new RegExp('^\\s*' + cursor + '(?:\\s|$)').test(row));
  let end;
  if (provider === 'claude') end = visible.findIndex((row, i) => i > start && /^\s*[─━]{3,}\s*$/.test(row));
  else {
    const footer = visible.findLastIndex(row => /^\s{2,}(?:gpt-|codex|o\d).* · (?:\/|~\/)/i.test(row));
    end = footer - 1;
  }
  assert.ok(start >= 0 && end > start);
  return [...rows.slice(0, start), cursor + ' ' + text, ...rows.slice(end)].join('\n');
}

for (const [name, provider, idle] of [
  ['first-prompt-startup-manual-v2.1.291.txt', 'claude', true],
  ['first-prompt-startup-auto-v2.1.291.txt', 'claude', true],
  ['blocked-create-after-paste.txt', 'claude', true],
  ['dialogs/suggestion-ghost-v2.1.29x.txt', 'claude', true],
  ['dialogs/typed-draft-v2.1.29x.txt', 'claude', true],
  ['dialogs/real-prose-ghost-before.txt', 'claude', true],
  ['dialogs/full-pane-race-stall-pane.txt', 'claude', true],
  ['dialogs/full-pane-placeholder-color.txt', 'claude', false],
  ['running-after.txt', 'claude', false],
  ['codex-0.162.1-idle-yolo.txt', 'codex', true],
  ['codex-0.175.0-idle.txt', 'codex', true],
  ['codex-0.175.0-done.txt', 'codex', true],
  ['codex-0.175.0-running.txt', 'codex', false],
  ['codex-0.162.1-prompt-pasted-warning-only.txt', 'codex', true],
  ['dialogs/real-codex-idle.txt', 'codex', true],
  ['dialogs/real-codex-ready.txt', 'codex', true],
  ['dialogs/real-codex-post-paste.txt', 'codex', true],
  ['dialogs/real-codex-running.txt', 'codex', false],
]) {
  for (const text of texts) test(`${name}: draft ${JSON.stringify(text)} cannot change structure`, () => {
    const source = fixture(name);
    const verdict = provider === 'codex' ? codexIdleFooter : idleFooter;
    assert.equal(verdict(source), idle, 'real baseline');
    const pane = withDraft(source, provider, text);
    const parts = segment(pane, provider);
    assert.ok(parts.composer);
    assert.equal(parts.composer.text, text);
    assert.equal(parts.dialog, null);
    assert.equal(verdict(pane), idle);
  });
}

for (const [name, provider] of [
  ['dialogs/nondev-wc-ask-v2.1.289.txt', 'claude'],
  ['dialogs/railed-bash-v2.1.291.txt', 'claude'],
  ['dialogs/real-codex-trust.txt', 'codex'],
  ['dialogs/real-claude-trust-v2.1.291.txt', 'claude'],
]) {
  for (const text of texts) test(`${name}: numbered draft attempt preserves live dialog ${JSON.stringify(text)}`, () => {
    const pane = fixture(name).trimEnd() + '\n' + (provider === 'codex' ? '› ' : '❯ ') + text;
    const parts = segment(pane, provider);
    assert.ok(parts.dialog);
    assert.equal(parts.composer, null);
    assert.equal((provider === 'codex' ? codexIdleFooter : idleFooter)(pane), false);
  });
}

for (const status of [
  '◦ Working (0s • esc to interrupt)',
  '• Working (0s • esc to interrupt)\n  └ Reading files',
  '• Working (0s • esc to interrupt)\n  ↳ queued message',
  '◦ Working (0s •\n  esc to interrupt)',
  '• Reading files (0s • esc to interrupt',
  '• Reading files (0s • esc to interrupt) extra suffix',
  '◦ Working (0s',
  '• Reading files\n  (12s',
  '• Reading files (12s',
  '◦ Reading files\n  └ esc to interrupt',
  '• Reading files\n  ↳ esc to interrupt',
]) test(`Codex running activity survives ${JSON.stringify(status)}`, () => {
  const rows = fixture('dialogs/real-codex-running.txt').split('\n');
  const index = rows.findIndex(row => /^• .*Working/.test(plain(row)));
  assert.ok(index >= 0);
  rows.splice(index, 1, status);
  const pane = rows.join('\n');
  assert.equal(segment(pane, 'codex').composer.text, 'Ask Codex to do anything');
  assert.equal(codexIdleFooter(pane), false);
});

test('ambiguous or incomplete frames have no composer and fail closed', () => {
  for (const pane of ['', '? for shortcuts', '❯ 1. Review', '──────\n❯ 1. Review', '› 1. Review\n? for shortcuts']) {
    for (const provider of ['claude', 'codex']) {
      assert.equal(segment(pane, provider).composer, null);
      assert.equal((provider === 'claude' ? idleFooter : codexIdleFooter)(pane), false);
    }
  }
});

test('old framed transcript and quoted status prose are outside current structure', () => {
  for (const transcript of [
    '────────────\nEarlier dialog was here\n────────────\nAnswer',
    'The string esc to interrupt is a footer hint.',
    '✻ Baked for 9s · done 11:49 PM',
  ]) {
    const pane = transcript + '\n\n────────────────────────\n❯ \n────────────────────────\n? for shortcuts';
    assert.equal(segment(pane, 'claude').composer.text, '');
    assert.equal(idleFooter(pane), true);
  }
});

test('Claude spinner status above composer remains busy without an interrupt footer', () => {
  const source = fixture('blocked-create-after-paste.txt');
  const rows = source.split('\n');
  const top = rows.findLastIndex((row, i) => /^\s*[─━]{3,}\s*$/.test(plain(row)) && /^\s*❯/.test(plain(rows[i + 1] || '')));
  assert.ok(top >= 0);
  rows.splice(top, 0, '· Working…', '');
  assert.equal(idleFooter(rows.join('\n')), false);
});

test('Claude unnumbered trust requires its frame, question, option pair, cursor and navigation', () => {
  const { parsePrompt, hasDialogStructure } = require('../prompt-reader');
  const pane = fixture('dialogs/real-claude-trust-v2.1.291.txt');
  assert.equal(hasDialogStructure(pane), true);
  assert.equal(parsePrompt(pane).kind, 'none', 'no fabricated digit keys for trust selector');
  assert.equal(hasDialogStructure(pane.replace('❯ No, exit', '  No, exit').replace('   Yes, I trust this folder', ' ❯ Yes, I trust this folder')), true);
  for (const missing of [
    /─{8,}/g,
    /Accessing workspace:/,
    /Quick safety check: Is this a project you created or one you trust\?/,
    /No, exit/,
    /Yes, I trust this folder/,
    /❯/,
    /Enter to confirm · Esc to cancel/,
  ]) assert.equal(hasDialogStructure(pane.replace(missing, '')), false, String(missing));
  const quoted = '❯ No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel';
  assert.equal(hasDialogStructure(quoted), false);
});

test('Claude folder trust requires the complete startup dialog and a single known selection', () => {
  const { startupDialogAction } = require('../chats');
  const { parsePrompt } = require('../prompt-reader');
  const frame = [
    '────────────────────────', ' Trust this folder?', ' /work/my project',
    ' Files here can run code without asking. \x1b]8;;https://example.test\x1b\\Learn more\x1b]8;;\x1b\\',
    ' \x1b[36m❯\x1b[0m No, exit', '   Yes, I trust this folder', ' enter to confirm · esc to cancel',
  ];
  const no = frame.join('\n');
  const yes = no.replace(' \x1b[36m❯\x1b[0m No, exit\n   Yes', '   No, exit\n ❯ Yes');
  const action = pane => startupDialogAction(segment(pane, 'claude').dialog?.rows.join('\n'), 'dev', 'claude');
  assert.equal(action(no), 'trust-down');
  assert.equal(action(yes), 'trust-enter');
  assert.equal(parsePrompt(yes).kind, 'none');
  for (const provider of [undefined, 'codex', 'agy', 'unknown']) {
    assert.equal(startupDialogAction(yes, 'dev', provider), null);
  }
  for (const pane of [
    ...frame.map((_, i) => frame.filter((_, j) => i !== j).join('\n')),
    yes.replace('❯ Yes', '  Yes'), yes.replace('No, exit', '❯ No, exit'),
    yes.replace('❯ Yes', '> Yes'), yes.replace('No, exit', 'No, decline'),
    yes.replace('/work/my project', 'other project'), yes.replace('Learn more', 'Allow all'),
    'Update available\n' + yes, 'Hooks need review\n' + yes, yes + '\n❯ 1. Yes, allow all edits',
    'Trust this folder?\n› 1. Trust and continue\n  2. Quit\nenter continue · esc quit',
  ]) {
    assert.equal(action(pane), null, pane);
    assert.equal(startupDialogAction(pane, 'dev', 'claude'), null, pane);
  }
});

test('incomplete composer redraws do not turn numbered drafts into dialogs', () => {
  for (const text of texts) {
    const pane = '────────\n❯ ' + text;
    assert.equal(segment(pane, 'claude').composer, null);
    assert.equal(segment(pane, 'claude').dialog, null);
    assert.equal(idleFooter(pane), false);
  }
  const codex = '› 1. Review\n  2. Review';
  assert.equal(segment(codex, 'codex').composer, null);
  assert.equal(segment(codex, 'codex').dialog, null);
  assert.equal(codexIdleFooter(codex), false);
});

test('colon-parameter ANSI is removed for boundaries without losing draft style evidence', () => {
  const pane = '\x1b[38:5:246m────────\x1b[0m\n❯ 1. Review\n\x1b[38:5:246m────────\x1b[0m\n\x1b[38:5:246m · ← for agents\x1b[4:3m\x1b[0m';
  assert.equal(segment(pane, 'claude').composer.text, '1. Review');
  assert.equal(idleFooter(pane), true);
});

test('ambiguous adjoining boxes cannot turn an earlier dim draft into an empty composer', () => {
  const pane = '────────────\n\x1b[2m❯ \n⏺ literal draft text\n────────────\n❯ \n────────────\n? for shortcuts';
  assert.equal(segment(pane, 'claude').composer, null);
  assert.equal(idleFooter(pane), false);
});

for (const [label, source, draft, idle] of [
  ['indented cursor', 'real-codex-ready.txt', 'draft\n  ›', true],
  ['done row before indented cursor', 'real-codex-running.txt', 'draft\n  • done\n  ›', false],
]) test(`Codex continuation preserves draft: ${label}`, () => {
  const sourcePane = fixture('dialogs/' + source);
  const pane = withDraft(sourcePane, 'codex', draft);
  assert.equal(require('../chats').inputDraft(pane, 'codex'), draft);
  assert.equal(codexIdleFooter(pane), idle);
});

test('multiple column-zero Codex cursors fail closed', () => {
  const pane = '› original draft\n› \n\n  gpt-6-astra low · /tmp/work';
  assert.equal(segment(pane, 'codex').composer, null);
  assert.equal(require('../chats').inputDraft(pane, 'codex'), '[unparseable input]');
  assert.equal(codexIdleFooter(pane), false);
});

test('Codex old interrupt prose separated from the composer is transcript', () => {
  const pane = '• Earlier message mentions esc to interrupt\n\nA later answer.\n\n› \n\n  gpt-6-astra low · /tmp/work';
  assert.deepEqual(segment(pane, 'codex').status, []);
  assert.equal(codexIdleFooter(pane), true);
});

for (const gap of ['', '\n', '\n\n']) test(`Claude ambiguity walk crosses blank rows ${JSON.stringify(gap)}`, () => {
  const pane = '────────────\n❯ original draft\n' + gap + '────────────\n❯ \n────────────\n? for shortcuts';
  assert.equal(segment(pane, 'claude').composer, null);
  assert.equal(require('../chats').inputDraft(pane, 'claude'), '[unparseable input]');
  assert.equal(idleFooter(pane), false);
});

test('an earlier same-width Claude rule remains ambiguous across a blank', () => {
  const pane = '────────────\noriginal draft\n\n────────────\n❯ \n────────────\n? for shortcuts';
  assert.equal(segment(pane, 'claude').composer, null);
  assert.equal(require('../chats').inputDraft(pane, 'claude'), '[unparseable input]');
  assert.equal(idleFooter(pane), false);
});

test('submitted Codex prompt separated from composer is idle transcript', () => {
  for (const separator of ['\n\n', '\n╰────────────╯\n']) {
    const pane = '› Submitted earlier' + separator + '› \n\n  gpt-6-astra low · /tmp/work';
    assert.ok(segment(pane, 'codex').composer);
    assert.equal(segment(pane, 'codex').dialog, null);
    assert.equal(codexIdleFooter(pane), true);
  }
});

test('bare column-zero draft cursor directly above another cursor fails closed', () => {
  const pane = '›\n› \n\n  gpt-6-astra low · /tmp/work';
  assert.equal(segment(pane, 'codex').composer, null);
  assert.equal(require('../chats').inputDraft(pane, 'codex'), '[unparseable input]');
  assert.equal(codexIdleFooter(pane), false);
});


// Laptop capture, 2026-10-11, Codex 0.162.1 with --dangerously-bypass-approvals-and-sandbox.
// Source: a local capture folder: codex-0.162.1-idle-yolo.txt, preserved byte-for-byte with ANSI.
test('Codex 0.162 ANSI capture exposes its composer and both footer rows', () => {
  const pane = fixture('codex-0.162.1-idle-yolo.txt');
  const parts = segment(pane, 'codex');
  assert.equal(parts.composer.text, 'Ask Codex to do anything');
  assert.equal(parts.replLive, true);
  assert.equal(parts.dialog, null);
  assert.equal(parts.footer.length, 2);
  assert.equal(codexIdleFooter(pane), true);
});

// Laptop capture, 2026-10-12, preserved byte-for-byte with ANSI after paste.
test('Codex 0.162 warning-only capture is idle with the first prompt pending in its composer', () => {
  const pane = fixture('codex-0.162.1-prompt-pasted-warning-only.txt');
  const parts = segment(pane, 'codex');
  assert.equal(parts.composer.text, 'Reply with exactly CODEX-LIVE-OK. Do not run any commands or edit any files.');
  assert.equal(parts.replLive, true);
  assert.equal(parts.dialog, null);
  assert.equal(parts.footer.length, 2);
  assert.match(plain(parts.footer[1]), /^\s+⚠ 1 warning · f2 to view$/);
  assert.equal(codexIdleFooter(pane), true);
});

for (const model of ['GPT-6-Astra', 'gpt-6-astra', 'o3', 'O3', 'codex-6', 'CODEX-6']) {
  for (const suffix of ['', '\n  ? for shortcuts', '\n  ? for shortcuts               ⚠ 1 warning · f2 to view', '\n  ? for shortcuts               ⚠ 12 warnings · f2 to view', '\n                    ⚠ 1 warning · f2 to view', '\n                    ⚠ 12 warnings · f2 to view']) {
    test(`Codex positive footer grammar: ${model}${suffix}`, () => {
      const pane = `› \n\n  ${model} medium · /tmp/work${suffix}`;
      assert.ok(segment(pane, 'codex').composer);
      assert.equal(codexIdleFooter(pane), true);
    });
  }
}

for (const suffix of [
  '? for shortcuts extra', '? for shortcuts ⚠ 1 warning · f2 to view',
  '? for shortcuts  ⚠ warning · f2 to view', '? for shortcuts  ⚠ 1 warning · enter to view',
  '? for shortcuts  ⚠ 1 warning · f2 to view extra', '? for shortcuts  Working',
  '? for shortcuts\n? for shortcuts', '? for shortcuts\n› 1. Allow',
  '⚠ 1 warning · f2 to view extra', 'extra ⚠ 1 warning · f2 to view',
  '⚠ warning · f2 to view', '⚠ 1 warning · enter to view',
  'esc to interrupt', 'Do you want to proceed?',
]) test(`Codex unknown footer fails closed: ${JSON.stringify(suffix)}`, () => {
  const pane = `› \n\n  GPT-6-Astra medium · /tmp/work\n  ${suffix}`;
  assert.equal(segment(pane, 'codex').composer, null);
  assert.equal(codexIdleFooter(pane), false);
});

test('Codex warning-only footer requires leading whitespace', () => {
  const pane = '› draft\n\n  GPT-6-Astra medium · /tmp/work\n⚠ 1 warning · f2 to view';
  assert.equal(segment(pane, 'codex').composer, null);
  assert.equal(codexIdleFooter(pane), false);
});

test('Codex 0.162 footer preserves running activity and rejects unknown model/effort', () => {
  const source = fixture('codex-0.162.1-idle-yolo.txt');
  for (const status of ['• Working', '• Working (1s • esc to interrupt)', '◦ Reading files\n  esc to interrupt']) {
    const rows = source.split('\n');
    const cursor = rows.findIndex(row => /^› /.test(plain(row)));
    rows.splice(cursor, 0, status, '');
    assert.equal(codexIdleFooter(rows.join('\n')), false, status);
  }
  for (const replacement of ['unknown medium', 'GPT-6-Astra Medium', 'GPT-6-Astra thinking']) {
    assert.equal(codexIdleFooter(source.replace('GPT-6-Astra medium', replacement)), false);
  }
});


test('Codex 0.159 folder trust requires its title, question, option pair, cursor and navigation', () => {
  const { hasDialogStructure } = require('../prompt-reader');
  const pane = fixture('codex-mini-idle-yolo.txt');
  for (const selected of [pane, pane.replace('› 1. Trust and continue', '  1. Trust and continue').replace('  2. Quit', '› 2. Quit')]) {
    assert.equal(hasDialogStructure(selected), true);
    const parts = segment(selected, 'codex');
    assert.ok(parts.dialog);
    assert.equal(parts.composer, null);
    assert.equal(parts.replLive, false);
    assert.equal(codexIdleFooter(selected), false);
  }
  for (const missing of [/Folder access/, /Trust this folder\?/, /1\. Trust and continue/, /2\. Quit/, /›/, /continue · /]) {
    assert.equal(hasDialogStructure(pane.replace(missing, '')), false, String(missing));
  }
});

for (const name of ['idle', 'ghost', 'transcript-rule', 'history']) {
  test(`Claude labelled composer regression: ${name}`, () => {
    const pane = fixture(`labelled-composer/${name}.txt`);
    const parts = segment(pane, 'claude');
    assert.ok(parts.composer);
    assert.equal(parts.dialog, null);
    assert.equal(idleFooter(pane), true);
    assert.equal(require('../chats').inputDraft(pane), '');
  });
}

test('labelled composer preserves live footer dialogs', () => {
  const pane = fixture('labelled-composer/dialog.txt');
  assert.ok(segment(pane, 'claude').dialog);
  assert.equal(idleFooter(pane), false);
});

test('labelled composer still requires equal border widths', () => {
  const pane = fixture('labelled-composer/idle.txt').replace(' block-wfh-clock-in ─', ' block-wfh-clock-in ──');
  assert.equal(segment(pane, 'claude').composer, null);
  assert.equal(idleFooter(pane), false);
});

test('labelled incomplete composer keeps numbered drafts out of dialog parsing', () => {
  const pane = '──── block-wfh-clock-in ─\n❯ Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel';
  const parts = segment(pane, 'claude');
  assert.equal(parts.composer, null);
  assert.equal(parts.dialog, null);
  assert.equal(idleFooter(pane), false);
});

test('same-width transcript rule above a labelled composer remains ambiguous', () => {
  const pane = fixture('labelled-composer/idle.txt');
  const top = pane.split('\n').find(row => row.includes('block-wfh-clock-in'));
  const ambiguous = '─'.repeat(top.length) + '\nEarlier draft\n\n' + pane;
  assert.equal(segment(ambiguous, 'claude').composer, null);
  assert.equal(idleFooter(ambiguous), false);
});

// Claude 2.1.341 lower-cased its dialog footers; startup handling must still see the trust question.
test('Claude 2.1.341 lower-case footers: trust, permission and single question are dialogs', () => {
  const { parsePrompt } = require('../prompt-reader');
  const { startupDialogAction } = require('../chats');
  const dialog = name => segment(fixture('dialogs/' + name), 'claude').dialog?.rows.join('\n') || '';
  assert.equal(startupDialogAction(dialog('trust-v2.1.341.txt'), 'dev'), 'trust-down');
  assert.equal(startupDialogAction(dialog('trust-home-v2.1.341.txt'), 'dev'), 'trust-down');
  assert.equal(startupDialogAction(dialog('trust-yes-v2.1.341.txt'), 'dev'), 'trust-enter');
  assert.equal(startupDialogAction(dialog('real-claude-trust-v2.1.291.txt'), 'dev'), 'trust-down', 'old casing');

  const bash = dialog('bash-v2.1.341.txt');
  assert.equal(parsePrompt(bash, { strict: true }).kind, 'permission');
  assert.equal(parsePrompt(bash, { continuations: true }).screenMenuSafe, true);

  const ask = parsePrompt(dialog('ask-single-v2.1.341.txt'), { continuations: true });
  assert.equal(ask.singleQuestionDialog, true);
  assert.equal(ask.questionBody, 'Which color do you prefer?');
  assert.deepEqual(ask.options.map(o => o.key), ['1', '2', '3']);

  // The tabbed multi-question layout is not a one-tap question.
  assert.ok(dialog('ask-multi-v2.1.341.txt'), 'the multi-question dialog is still a dialog (Needs you, answered in the terminal)');
  const multi = parsePrompt(dialog('ask-multi-v2.1.341.txt'), { continuations: true });
  assert.equal(multi.screenMenuSafe, false);
  assert.equal(multi.singleQuestionDialog, false);
  assert.equal(multi.questionBody, 'Which color?', 'the first question names the card');
  // Another selected tab can shift the bar's spacing.
  // The real bar pads the selected tab (" Color "); with Pets selected, Color loses its padding.
  const bar = plain(dialog('ask-multi-v2.1.341.txt'));
  const secondTab = bar.replace('  Ask  Color   Pets   Submit', '  Ask Color   Pets    Submit   ');
  assert.notEqual(secondTab, bar);
  const shifted = parsePrompt(secondTab, { continuations: true });
  assert.equal(shifted.questionBody, 'Which color?');
});

// Codex 0.175 boxes its composer between two rules and asks to review changed hooks at startup.
test('Codex 0.175: ruled composer, footer rows and the hook-review question', () => {
  const { startupDialogAction, inputDraft } = require('../chats');
  const idle = fixture('codex-0.175.0-idle.txt'), draft = fixture('codex-0.175.0-draft.txt');
  assert.equal(codexIdleFooter(idle), true);
  assert.equal(inputDraft(idle, 'codex'), '', 'placeholder is not a draft');
  assert.equal(inputDraft(draft, 'codex'), 'Reply with exactly CODEX-OK. Do not run any commands.');
  assert.equal(codexIdleFooter(fixture('codex-0.175.0-running.txt')), false);
  // Right after launch Codex shows "tab to queue message" and ignores Enter: a draft, but not idle.
  const busy = fixture('codex-0.175.0-draft-busy.txt'), ready = fixture('codex-0.175.0-draft-ready.txt');
  assert.equal(segment(busy, 'codex').composer.text, 'Reply with exactly CODEX-OK. Do not run any commands.');
  assert.equal(codexIdleFooter(busy), false);
  const warned = plain(busy).replace(/tab to queue message[^\n]*/, 'tab to queue message' + ' '.repeat(40) + '⚠ 2 warnings · f2 to view');
  assert.equal(segment(warned, 'codex').composer?.text, 'Reply with exactly CODEX-OK. Do not run any commands.', 'busy row with the warning counter');
  assert.match(warned, /tab to queue message {40}⚠ 2 warnings/);
  assert.equal(codexIdleFooter(warned), false);
  assert.equal(codexIdleFooter(ready), true);
  const hooks = fixture('codex-0.175.0-hooks-review.txt'), parts = segment(hooks, 'codex');
  assert.ok(parts.dialog);
  const rows = parts.dialog.rows.join('\n');
  assert.equal(startupDialogAction(rows, 'dev', 'codex'), 'key-3', 'continue without trusting hooks');
  assert.equal(startupDialogAction(rows, 'dev', 'agy'), null, 'the heading in another CLI is not Codex');
  const reordered = plain(rows).replace('2. Trust all and continue', '2. TMP').replace("3. Continue without trusting (hooks won't run)", '3. Trust all and continue').replace('2. TMP', "2. Continue without trusting (hooks won't run)");
  assert.equal(startupDialogAction(reordered, 'dev', 'codex'), null, 'a reordered menu is left to the user');
  const bare = plain(hooks);
  assert.ok(segment(bare, 'codex').dialog);
  assert.equal(segment(bare.replace('esc skip', 'esc quit'), 'codex').dialog, null, 'unknown navigation row');
  assert.equal(segment(bare.replace('› 1. Review hooks', '  1. Review hooks'), 'codex').dialog, null, 'no cursor');
});

test('only the main thread\'s own input box shows that a prompt is gone', () => {
  const fs = require('node:fs'), path = require('node:path'), { promptIsBack } = require('../pane-segments');
  const read = name => fs.readFileSync(path.join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  for (const name of ['agents-waiting', 'agents-mixed', 'agents-running', 'agents-finished']) assert.equal(promptIsBack(read(name)), true, name);
  for (const name of ['agents-viewed', 'agents-selected', 'dialogs/agent-bash']) assert.equal(promptIsBack(read(name)), false, name);
});

test('V26: a menu or confirmation row under the input box means the question is still open', () => {
  const fs = require('node:fs'), path = require('node:path'), { promptIsBack } = require('../pane-segments');
  const screen = footer => '──────\n❯ \n──────\n' + footer, mode = '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents';
  assert.equal(promptIsBack(screen(mode)), true);
  for (const rows of ['Do you want to proceed?', ' ❯ 1. Yes', '❯ Yes, I trust this folder', '   2. No', '  3) Maybe', ' Esc to cancel', ' Esc to cancel · Tab to amend', '  Enter to confirm', ' press enter to continue', '  Which one?', ' Do you want to proceed?\n ❯ 1. Yes\n   2. No']) {
    assert.equal(promptIsBack(screen(mode + '\n' + rows)), false, 'below: ' + rows);
    assert.equal(promptIsBack(screen(rows + '\n' + mode)), false, 'above: ' + rows);
    assert.equal(promptIsBack(screen('? for shortcuts\n' + rows)), false, 'shortcuts: ' + rows);
  }
  // Every captured screen that showed the main thread's own input box before, and no other.
  const back = [
    ...['live', 'short', 'arabic', 'multi', 'paste-later', 'many', 'accept-edits', 'accept-edits-arabic', 'tasks', 'accept-edits-tasks', 'running'].map(name => `agents-typed-${name}-v2.1.346`),
    'accept-edits-v2.1.346', 'accept-edits-agents-v2.1.346', 'accept-edits-running-v2.1.346', 'plan-mode-v2.1.346',
    'agents-many-waiting-v2.1.346', 'agents-many-back-v2.1.346', 'agents-many-narrow-v2.1.346', 'agents-many-running-v2.1.346',
    'agents-finished-v2.1.346', 'agents-footer-v2.1.346', 'agents-mixed-v2.1.346',
    'agents-running-v2.1.346', 'agents-waiting-on-shell-v2.1.346', 'agents-waiting-v2.1.346',
    'ask-multi/ask-08-after-submit', 'ask-multi/ask-09-reply', 'ask-multi/b-12-reply',
    'ask-multi/d-03-enter', 'blocked-create-after-paste', 'claude-plugin-idle',
    'claude-plugin-update-installed', 'dialogs/full-pane-ck-fixup5-file-color-pane', 'dialogs/full-pane-placeholder-color',
    'dialogs/full-pane-race-stall-pane', 'dialogs/real-long-paste-chip', 'dialogs/real-prose-ghost-before',
    'dialogs/suggestion-ghost-v2.1.29x', 'dialogs/typed-draft-v2.1.29x', 'first-prompt-effort-indicator-v2.1.294',
    'first-prompt-fast-mode-promo-v2.1.294', 'first-prompt-startup-auto-v2.1.291', 'first-prompt-startup-manual-v2.1.291',
    'first-prompt-statusline-v2.1.294', 'first-prompt-stuck-v2.1.294', 'history-recall',
    'labelled-composer/ghost', 'labelled-composer/history', 'labelled-composer/idle',
    'labelled-composer/transcript-rule', 'panels/cost-closed-v2.1.355', 'running-after'];
  const root = path.join(__dirname, 'fixtures'), found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.txt') && promptIsBack(fs.readFileSync(file, 'utf8'))) found.push(path.relative(root, file).slice(0, -4));
    }
  })(root);
  assert.deepEqual(found.sort(), back.sort());
});

test('V33: any question mark, y/n or call for a key under the input box is a question', () => {
  const { promptIsBack } = require('../pane-segments'), mode = '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents';
  const screen = footer => '──────\n❯ \n──────\n' + footer;
  for (const row of ['Proceed with deployment? [Y/n]', 'Allow this edit? (y/n)', 'Opus 5.5 │ Allow this edit? (y/n)', 'Opus 5.5 │ deploy [Y/n]', 'Continue (Y/N)', 'Sure? for shortcuts', 'What ? for shortcuts', 'press enter']) {
    for (const rows of [row + '\n' + mode, mode + '\n' + row, row + '\n? for shortcuts']) assert.equal(promptIsBack(screen(rows)), false, rows);
  }
  for (const row of ['⧉ y/n', '⧉ press enter', '↵ proceed?']) assert.equal(promptIsBack(screen(mode + ' · ' + row)), false, row);
  for (const rows of [mode, '? for shortcuts', '  ⏸ manual mode on · ? for shortcuts · ← for agents', '  ⏸ manual mode on · ? for shortcuts      ◐ medium · /effort', '  Opus 5.5 │ my/notes\n' + mode]) assert.equal(promptIsBack(screen(rows)), true, rows);
});
