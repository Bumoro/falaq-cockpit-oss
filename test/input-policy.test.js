const {test} = require('node:test');
const assert = require('node:assert/strict');
const {checkInput, idleFooter} = require('../input-policy');
const box = footer => '──────\n❯ \n──────\n' + footer;
test('AGY separates transcript menus from active dialogs and running turns', () => {
  const { segment } = require('../pane-segments');
  const { parsePrompt } = require('../prompt-reader');
  const menu = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nenter to confirm · esc to cancel';
  const check = (pane, extra = {}) => checkInput({
    actor: 'ui', provider: 'agy', state: null, pane,
    pending: parsePrompt(segment(pane, 'agy').dialog?.rows.join('\n') || ''), ...extra,
  });
  assert.equal(check(menu).error, 'approval pending');
  const fixture = require('node:path').join(__dirname, 'fixtures', 'agy-1.5.28-repl.txt');
  const capture = require('node:fs').readFileSync(fixture, 'utf8');
  for (const newline of ['\n', '\r\n']) assert.equal(check(capture.replace(/\r?\n/g, newline)), null);
  for (const [mode, hint] of [
    ['plan · Gemini Neon · high', 'Plan mode: research & plan only (shift+tab to cycle)'],
    ['accept-edits', 'Accept-edits mode: file edits auto-approved (shift+tab to cycle)'],
    ['auto', ''],
  ]) {
    const pane = menu + '\n──────\n>' + (hint && ' ' + hint) + '\n──────\n? for shortcuts    ' + mode;
    assert.equal(check(pane), null);
    assert.equal(check(pane.replace('? for shortcuts', 'esc to cancel')).error, 'busy');
    assert.equal(check(pane, { settling: true }).error, 'busy');
    assert.equal(check(pane, { actor: { scope: 'hermes' } }).error, 'busy');
    assert.equal(check(pane, { state: 'running' }).error, 'busy');
  }
  const typed = '──────\n> next\n──────\n    auto · Gemini Neon · high';
  assert.equal(check(typed, { expectedDraft: 'next' }), null);
  assert.equal(check('⡿ Generating...\n└ Tip: toggle modes\n' + typed, { expectedDraft: 'next' }).error, 'busy');
  assert.equal(check(menu + '\n⡿ Generating...\n└ Tip: toggle\n  modes\n\n' + typed, { expectedDraft: 'next' }).error, 'busy');
  assert.equal(check(typed.replace('next', '[Pasted text #1 3988 chars]'), { expectedDraft: 'x'.repeat(3988) }).error, 'busy');
});

test('scoped peer/hermes callers cannot queue past idle gate', () => {
  for (const scope of ['peer','hermes']) {
    const args = {actor:{scope},queue:true,pending:{kind:'none'},state:'running',pane:box('? for shortcuts')};
    assert.deepEqual(checkInput(args), {error:'busy',state:'running'});
    assert.equal(checkInput({...args,state:'idle'}), null);
  }
  assert.equal(checkInput({actor:'ui',queue:true,pending:{kind:'none'},state:'running',pane:''}), null);
});
test('footer must be an anchored bottom row, after ANSI removal', () => {
  assert.equal(idleFooter(box('  ⏸ manual mode on')), true);
  assert.equal(idleFooter(box('  ⏸ manual mode on      ctrl+g to edit in Vim')), true);
  assert.equal(idleFooter(box("  ⏸ manual mode on · ? for shortcuts · ← for agents    tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking")), true);
  assert.equal(idleFooter(box('  ⏸ manual mode on · ? for shortcuts · ← for agents     ✔ Update installed · Restart to update')), true);
  assert.equal(idleFooter('quoted ? for shortcuts'), false);
  assert.equal(idleFooter('? for shortcuts\na\nb\nc\nd'), false);
  assert.equal(idleFooter(box('\x1b[2m  ⏸ manual mode on · ? for shortcuts · ← for agents\x1b[0m\n\n')), true);
});

test('half-drawn dialogs, menus, spinners and mixed running footers are busy', () => {
  for (const suffix of [
    '? for shortcuts\nDo you want to proceed?\n❯ 1. Yes',
    '? for shortcuts · esc to interrupt',
    'esc to interrupt\n? for shortcuts',
    '✻ Working…\n? for shortcuts',
    '⠋ Working…\n? for shortcuts',
    '❯ 1. Yes\n? for shortcuts',
    'Do you want to proceed?\n? for shortcuts',
    '? for shortcuts\nunknown menu',
    '? for shortcuts\nDo you want to proceed?\n──────\n? for shortcuts',
  ]) {
    const pane = '──────\n❯ \n──────\n' + suffix;
    assert.equal(idleFooter(pane), false, suffix);
    assert.equal(checkInput({actor:'ui',pending:{kind:'none'},state:'idle',pane}).error, 'busy');
  }
});
test('readiness exceptions remain limited to unprompted starts and idle notices', () => {
  const args = {actor:'ui',pending:{kind:'none'},pane:'──────\n❯ \n──────\n? for shortcuts'};
  const starts = {startedAt:123,promptCount:0};
  for (const session of [starts, {...starts,promptCount:undefined}]) {
    assert.equal(checkInput({...args,state:'running',session}), null);
  }
  for (const session of [{}, {...starts,lastPrompt:'submitted'}, {...starts,promptCount:1}, {...starts,lastTool:'Bash'}]) {
    assert.equal(checkInput({...args,state:'running',session}).error, 'busy');
  }
  for (const startup of [{chat:{pendingPrompt:'first'}}, {chat:{firstPromptSentAt:456}}, {settling:true}]) {
    const delayed = {...args,state:'running',session:starts,...startup};
    assert.deepEqual(checkInput(delayed), {error:'busy',state:'running'});
  }
  // A first message Cockpit gave up on: the composer may send it by hand once the pane is idle.
  assert.equal(checkInput({...args,state:'running',session:starts,chat:{pendingPrompt:'first',promptUndelivered:true}}), null);
  assert.equal(checkInput({...args,state:'running',session:starts,chat:{pendingPrompt:'first',promptUndelivered:true},settling:true}).error, 'busy');
  const sent = {...args,chat:{firstPromptSentAt:456}};
  assert.equal(checkInput({...sent,state:'idle'}), null);
  assert.equal(checkInput({...sent,state:'needs_you',session:{needsYou:{message:'idle_prompt'}}}), null);
  for (const needsYou of [{message:'Claude is waiting for your input'}, {message:'idle_prompt'}, {notification_type:'idle_prompt'}]) {
    const ready = {...args,state:'needs_you',session:{needsYou}};
    assert.equal(checkInput(ready), null);
    assert.equal(checkInput({...ready,pending:{kind:'permission'}}).error, 'approval pending');
    assert.equal(checkInput({...ready,pane:'drawing…'}).error, 'busy');
  }
  assert.equal(checkInput({...args,state:'needs_you',session:{needsYou:{message:'Permission needed'}}}).error, 'busy');
  for (const actor of ['ui',{scope:'hermes'},{scope:'peer'}]) {
    assert.deepEqual(checkInput({...args,actor,provider:'codex',queue:actor !== 'ui'}), {error:'busy',state:undefined});
  }
});

test('footer text without a recognizable composer fails closed', () => {
  for (const pane of ['? for shortcuts', '  ⏸ manual mode on', '', '❯ 1. Review']) assert.equal(idleFooter(pane), false);
});

test('real pasted-text footer requires composer and retains status/dialog guards', () => {
  const frame = require('fs').readFileSync(require('path').join(__dirname, 'fixtures/first-prompt-paste-expand-v2.1.292.txt'), 'utf8');
  assert.equal(idleFooter(frame), true);
  for (const pane of [
    'paste again to expand',
    frame.replace('paste again to expand', 'paste again to expand arbitrary prose'),
    frame.replace('paste again to expand', 'paste again to expand · esc to interrupt'),
    frame + '✻ Working… (esc to interrupt)\n',
    frame + 'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel\n',
  ]) assert.equal(idleFooter(pane), false);
});

test('configured statusLine rows above the mode footer stay idle (real 2.1.294 captures)', () => {
  assert.equal(idleFooter(box('  Opus 5.5 │ alexoperator\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents')), true);
  assert.equal(idleFooter(box('  Opus 5.5 │ alexoperator ███░░░░░░░ 31%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ⧉ ladder · ← for agents')), true);
  assert.equal(idleFooter(box('\x1b[2m  Opus 5.5 │ alexoperator\x1b[0m\n\x1b[2m  ⏸ manual mode on · ? for shortcuts\x1b[0m\n')), true);
  // The footer must still be the last row, and status rows stay bounded.
  assert.equal(idleFooter(box('  ⏵⏵ auto mode on\n  Opus 5.5 │ alexoperator')), false);
  assert.equal(idleFooter(box('a\nb\nc\nd\n  ⏵⏵ auto mode on')), false);
  // Menus, confirmations, spinners and running hints are never status-line rows.
  for (const row of ['❯ 1. Yes', 'Do you want to proceed?', 'Allow this edit? (y/n)', 'Esc to cancel', '✻ Working…', 'esc to interrupt']) {
    assert.equal(idleFooter(box(row + '\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents')), false, row);
  }
});

test('status-line and plugin-item acceptance is positive, not "anything unrecognized" (PR #19 review)', () => {
  for (const pane of [
    box('Press enter to continue\n  ⏵⏵ auto mode on'),
    box('· Working…\n  ⏵⏵ auto mode on'),
    box('  ⏵⏵ auto mode on · Enter to confirm'),
    box('  ⏵⏵ auto mode on · Esc to cancel'),
    box('  ⏵⏵ auto mode on · Allow this edit?'),
    box('  ⏵⏵ auto mode on · ⧉ press enter'),
    box('  ⏵⏵ auto mode on · ladder'),
    box('Opus 5.5 │ Allow this edit? (y/n)\n  ⏵⏵ auto mode on'),
    box('Opus 5.5 │ waiting for approval\n  ⏵⏵ auto mode on'),
    box('random prose row\n  ⏵⏵ auto mode on'),
    box('Proceed with deployment? [Y/n]\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents'),
    box('1. Option one\n2. Option two\nEnter your choice:\n  ⏵⏵ auto mode on'),
    box('Opus 5.5 │ deploy [Y/n]\n  ⏵⏵ auto mode on'),
    box('Permission required │ Yes / No\n  ⏵⏵ auto mode on'),
    box('1. Yes │ 2. No\n  ⏵⏵ auto mode on'),
    box('Opus 5.5 │ Yes / No │ alexoperator\n  ⏵⏵ auto mode on'),
    box('Opus 5.5 │ proceed with deploy │ alexoperator\n  ⏵⏵ auto mode on'),
    box('  ⏵⏵ auto mode on · ↵ proceed'),
    box('  ⏵⏵ auto mode on · ⏳ processing'),
    box('  ⏵⏵ auto mode on · unknown'),
  ]) {
    assert.equal(idleFooter(pane), false, pane);
    assert.equal(checkInput({actor:{scope:'hermes'},pending:{kind:'none'},state:'idle',pane}).error, 'busy', pane);
  }
  for (const row of ['Opus 5.5 │ alexoperator', 'Opus 5.5 │ falaq-cockpit ███░░░░░░░ 31%', 'Opus 5.5 ███░░░░░░░ 31% │ alexoperator', 'Sonnet 5.5 │ Fixing idle footer │ falaq-cockpit ██░░░░░░░░ 20%', '⬆ /gsd:update │ Opus 5.5 │ alexoperator │ last: /gsd:quick']) {
    assert.equal(idleFooter(box(row + '\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents')), true, row);
  }
  const ok = box('  Opus 5.5 │ alexoperator ███░░░░░░░ 31%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ⧉ ladder · ← for agents');
  assert.equal(checkInput({actor:{scope:'hermes'},pending:{kind:'none'},state:'idle',pane:ok}), null);
});

test('malformed repeated mode-row items fail fast (no catastrophic backtracking)', () => {
  for (const n of [3, 10, 50, 500]) for (const sep of [' · a ', ' · a    ', ' · ⧉ ladder']) {
    const pane = '──────\n❯ \n──────\n  ⏵⏵ auto mode on' + sep.repeat(n) + ':';
    const t = process.hrtime.bigint();
    assert.equal(idleFooter(pane), false);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 50, 'n=' + n);
  }
});

test('statusLine footer never masks a spinner, dialog or running turn (PR #19 R3 follow-up)', () => {
  const footer = '  Opus 5.5 │ alexoperator ███░░░░░░░ 31%\n  ⏵⏵ auto mode on (shift+tab to cycle) · ⧉ ladder · ← for agents';
  for (const pane of [
    '✻ Working… (esc to interrupt)\n──────\n❯ \n──────\n' + footer,
    '⠋ Thinking…\n──────\n❯ \n──────\n' + footer,
    'Do you want to proceed?\n ❯ 1. Yes\n   2. No\n' + footer,
    '──────\n❯ \n──────\nDo you want to proceed?\n ❯ 1. Yes\n' + footer,
  ]) {
    assert.equal(idleFooter(pane), false, pane);
    assert.equal(checkInput({actor:{scope:'hermes'},pending:{kind:'none'},state:'idle',pane}).error, 'busy', pane);
  }
});

test('whitespace-heavy footer rows are rejected quickly', () => {
  for (const pane of [
    box('  ⏵⏵ auto mode on' + ' '.repeat(4000) + 'x'),
    box(' '.repeat(4000) + '│' + ' '.repeat(4000) + '\n  ⏵⏵ auto mode on'),
    box('  ⏵⏵ auto mode on' + ' '.repeat(4000) + 'ctrl+g to edit in Vimx'),
  ]) {
    const t = process.hrtime.bigint();
    assert.equal(idleFooter(pane), false);
    assert.ok(Number(process.hrtime.bigint() - t) / 1e6 < 250);
  }
});

test('background-shell counter in the mode row is idle chrome (real capture)', () => {
  const footer = '  Opus 5.5 │ example-app-backend ██░░░░░░░░ 25%\n';
  for (const item of ['1 shell', '2 shells', '12 shells']) assert.equal(idleFooter(box(footer + '  ⏵⏵ auto mode on · ' + item + ' · ← for agents')), true, item);
  for (const item of ['0 shells', '100 shells', '1 shell running', 'shell']) assert.equal(idleFooter(box(footer + '  ⏵⏵ auto mode on · ' + item + ' · ← for agents')), false, item);
});

test('November startup footers accept agent counts and the mini context status line only', () => {
  const mode = '  ⏵⏵ auto mode on (shift+tab to cycle) · ';
  for (const hint of ['← 1 agent', '← 2 agents', '← 12 agents']) {
    assert.equal(idleFooter(box('  Opus 5.5 │ falaq-cockpit\n' + mode + hint)), true, hint);
    assert.equal(idleFooter(box('  ⏸ manual mode on · ? for shortcuts · ' + hint)), true, hint);
  }
  for (const hint of ['← 0 agents', '← 1 agents', '← 2 agent', '← 100 agents', '← 2 agents running', '← 1 agent · Enter to confirm']) {
    assert.equal(idleFooter(box(mode + hint)), false, hint);
  }
  for (const row of [
    '  Sonnet 5.5  |  ctx: no data yet',
    '  Sonnet 5.5  |  ctx: 12.5k/1000k (1%)  |  usage: 5h:2%  7d:3%',
    '  Opus 5.5  |  ctx: no data yet  |  usage: 7d:0%',
  ]) {
    const pane = box(row + '\n' + mode + '← 1 agent');
    assert.equal(idleFooter(pane), true, row);
    assert.equal(idleFooter('✻ Working… (esc to interrupt)\n' + pane), false);
    assert.equal(idleFooter(pane + '\nDo you want to proceed?\n ❯ 1. Yes\n 2. No\n Esc to cancel'), false);
    assert.equal(checkInput({actor:{scope:'hermes'},pending:{kind:'permission'},state:'idle',pane}).error, 'approval pending');
  }
  for (const row of ['Sonnet waiting  |  ctx: no data yet', 'Claude approve  |  ctx: no data yet', 'Sonnet 5.5  |  ctx: waiting', 'Sonnet 5.5  |  ctx: no data yet · Enter to confirm', 'Sonnet 5.5  |  ctx: no data yet  |  usage: running']) {
    assert.equal(idleFooter(box(row + '\n' + mode + '← 1 agent')), false, row);
  }
});

test('right-aligned effort/fast-mode chrome is stripped only as an exact suffix', () => {
  const mode = '  ⏸ manual mode on · ? for shortcuts · ← for agents';
  for (const tail of ['◐ medium · /effort', '● max · /effort', '○ low · /effort', 'Fast mode is now available · /fast to turn on']) {
    assert.equal(idleFooter(box(mode + ' '.repeat(40) + tail)), true, tail);
  }
  for (const tail of ['◐ medium · /effort · Enter to confirm', '◐ turbo · /effort', 'Fast mode is now available · press enter']) {
    assert.equal(idleFooter(box(mode + ' '.repeat(40) + tail)), false, tail);
  }
  // A spinner row is still busy even with the suffix present.
  assert.equal(idleFooter('✻ Working…\n' + box(mode + ' '.repeat(40) + '◐ medium · /effort')), false);
});

test('Codex scoped input requires both rollout idle and a real idle footer',()=>{
 const fs=require('fs'),path=require('path');const pane=fs.readFileSync(path.join(__dirname,'fixtures/dialogs/real-codex-idle.txt'),'utf8');
 for(const scope of ['hermes','peer']) {
  const args={actor:{scope},provider:'codex',pending:{kind:'none'},state:'idle',pane};assert.equal(checkInput(args),null);
  for(const state of ['running','needs_you','ended'])assert.deepEqual(checkInput({...args,state,queue:true}),{error:'busy',state});
  assert.equal(checkInput({...args,pane:'drawing...'}).error,'busy');
  assert.equal(checkInput({...args,pending:{kind:'attention'}}).error,'approval pending');
 }
});

test('generic plugin identifiers are bounded, capped and reject unsafe state words', () => {
  for (const name of ['falaq-ads-pilot-review', 'ladder', 'unknown', 'tool_v2.1', 'x'.repeat(40)]) {
    assert.equal(idleFooter(box('⏵⏵ auto mode on · ⧉ ' + name + ' · ← for agents')), true, name);
  }
  for (const name of ['', 'x'.repeat(41), 'two words', 'tool/name', 'running', 'waiting', 'RUNNING', 'tool-running', 'tool.waiting', 'approve', 'press', 'y/n']) {
    assert.equal(idleFooter(box('⏵⏵ auto mode on · ⧉ ' + name + ' · ← for agents')), false, name);
  }
  assert.equal(idleFooter(box('⏵⏵ auto mode on · ⧉ one · ⧉ two · ⧉ three · ← for agents')), true);
  assert.equal(idleFooter(box('⏵⏵ auto mode on · ⧉ one · ⧉ two · ⧉ three · ⧉ four · ← for agents')), false);
  assert.equal(idleFooter(box('⏵⏵ auto mode on · 1 shell · ⧉ a · ⧉ b · ⧉ c · ← for agents')), true);
  assert.equal(idleFooter(box('⏵⏵ auto mode on · 1 shell · ⧉ a · ⧉ b · ⧉ c · ⧉ d · ← for agents')), false);
});

test('real-style generic plugin and restart-notice captures are idle and keep running guards', () => {
  const fs = require('node:fs'), path = require('node:path');
  for (const name of ['claude-plugin-idle.txt', 'claude-plugin-update-installed.txt']) {
    const pane = fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
    assert.equal(idleFooter(pane), true, name);
    assert.equal(checkInput({actor:{scope:'peer'},pending:{kind:'none'},state:'idle',pane}), null);
    assert.equal(idleFooter(pane.replace('⧉ falaq-ads-pilot-review', '⧉ running')), false);
    assert.equal(idleFooter(pane + '⏺ main\n◯ general-purpose working · 1m 2s · ↓ 137.3k tokens\n'), false);
  }
  assert.equal(idleFooter(box('⏵⏵ auto mode on    ✔ Update installed · /restart to apply · press enter')), false);
});

// Claude Code 2.1.325 background-task pill (binary functions Ids/CQt): local_bash
// tasks render "N shell(s)" and/or "N monitor(s)" joined by ", "; monitor-only
// tasks render "N monitor(s)"; mixed task types render "N background task(s)".
test('2.1.325 background-task pill: shells/monitors/background tasks are idle chrome', () => {
  const footer = '  Opus 5.5 │ falaq-cockpit ██░░░░░░░░ 25%\n';
  const row = item => box(footer + '  ⏵⏵ auto mode on · ' + item + ' · ← for agents');
  const ok = ['1 monitor', '3 monitors', '2 shells, 1 monitor', '1 shell, 2 monitors', '12 shells, 99 monitors',
    '1 background task', '4 background tasks', '99 background tasks'];
  for (const item of ok) assert.equal(idleFooter(row(item)), true, item);
  const bad = ['0 monitors', '100 monitors', '1 monitors', '2 monitor', 'monitor', '1 monitor running',
    '1 monitor, 2 shells', '2 shells, 1 monitor, 1 shell', '2 shells,1 monitor', '2 shells,  1 monitor', '1 shell and 1 monitor',
    '2 shells, 0 monitors', '0 shells, 1 monitor', '0 background tasks', '100 background tasks', '1 background tasks',
    '4 background task', '4 background tasks running', 'background tasks', '1 Artifact comment monitor', '2 teams'];
  for (const item of bad) assert.equal(idleFooter(row(item)), false, item);
  // Exact prod refusal: a peer cockpit_say on an idle chat returned 409 "chat is busy (idle)".
  const args = {actor:{scope:'peer'},pending:{kind:'none'},state:'idle',pane:row('2 shells, 1 monitor')};
  assert.equal(checkInput(args), null);
});

test('background-task pill never masks running, dialog, approval or hook guards', () => {
  const pill = '⏵⏵ auto mode on · 2 shells, 1 monitor · ← for agents';
  const base = {actor:{scope:'peer'},pending:{kind:'none'},state:'idle',pane:box(pill)};
  assert.deepEqual(checkInput({...base,state:'running'}), {error:'busy',state:'running'});
  assert.deepEqual(checkInput({...base,hookChanged:true}), {error:'busy',state:'idle'});
  assert.equal(checkInput({...base,pending:{kind:'permission'}}).error, 'approval pending');
  assert.equal(idleFooter('──────\n❯ \n──────\n✶ Working… (esc to interrupt)\n' + pill), false);
  assert.equal(idleFooter(box('esc to interrupt · 2 shells, 1 monitor')), false);
  assert.equal(idleFooter(box('⏵⏵ auto mode on · 4 background tasks · esc to interrupt')), false);
  assert.equal(idleFooter('Do you want to proceed?\n❯ 1. Yes\n  2. No\n' + pill), false);
  assert.equal(idleFooter(pill), false);
});

test('a resumed chat counts only this launch: its last run\'s prompt and tool fields do not make it busy', () => {
  const args = {actor:'ui',pending:{kind:'none'},pane:box('? for shortcuts'),state:'running'};
  const resumedAt = 5000, chat = {resumedAt, firstPromptSentAt: 100, lastSubmitAt: 200};
  const old = {startedAt: 50, promptCount: 4, lastPrompt: 'old task', lastPromptAt: 300, lastTool: 'Bash'};
  assert.equal(checkInput({...args, chat, session: old}), null, 'no prompt since resume, idle footer: direct send');
  assert.equal(checkInput({...args, chat, session: old, pane: box('esc to interrupt')}).error, 'busy', 'the idle footer is still required');
  const prompted = {...old, promptCount: 5, lastPromptAt: 6000};
  assert.equal(checkInput({...args, chat, session: prompted, pane: box('esc to interrupt')}).error, 'busy', 'a prompt this launch: busy when not idle');
  assert.equal(checkInput({...args, chat, session: prompted}).error, 'busy', 'a prompt this launch is running, not unprompted');
  assert.equal(checkInput({...args, chat: {...chat, lastSubmitAt: 5500}, session: old}).error, 'busy', 'Cockpit typed into it this launch');
  assert.equal(checkInput({...args, chat: {...chat, pendingPrompt: 'owed'}, session: old}).error, 'busy', 'a first prompt still owed');
  assert.equal(checkInput({...args, chat, session: old, settling: true}).error, 'busy');
});

// Real 2.1.346 capture (text replaced): the main turn is done while two background agents work.
const agentsPane = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/agents-footer-v2.1.346.txt'), 'utf8');
const agentRow = (description, type = 'general-purpose', tail = '4m 29s · ↓ 266.7k tokens') => `  ◯ ${type}  ${description}      ${tail}`;
const agentsBox = (rows, { main = '  ⏺ main', above = '', mode = '  ⏵⏵ auto mode on · 3 background tasks · ← 1 agent · ↓ to manage' } = {}) =>
  above + box(`  Opus 5.5 │ my-work ███░░░░░░░ 32%\n${mode}\n\n${main}\n${rows.join('\n')}\n`);

test('the agents footer of a finished main turn is idle', () => {
  assert.equal(idleFooter(agentsPane), true, 'real capture');
  assert.equal(checkInput({actor:{scope:'peer'},pending:{kind:'none'},state:'idle',pane:agentsPane}), null);
  assert.equal(idleFooter(agentsBox([agentRow('Extending edit script'), agentRow('Reading scope helper', 'Explore', '1h 2m 3s · ↓ 1.2M tokens')])), true);
  assert.equal(idleFooter(box('  ⏵⏵ auto mode on · 2 shells · ↓ to manage')), true, 'the manage hint without a block');
});

test('agent descriptions are free text: they never decide idle or busy', () => {
  for (const description of ['Do you want to proceed? 1. Yes', 'explain esc to interrupt', '✻ Working… hard', '❯ 1. Yes', 'Opus 5.5 │ x', 'تحديث الصفحة', '? for shortcuts', 'two  spaces   inside', '⏺ main', '1. Yes 2. No Enter to confirm · Esc to cancel', '────────']) {
    assert.equal(idleFooter(agentsBox([agentRow(description)])), true, description);
    assert.equal(idleFooter(agentsBox([agentRow(description)], { above: '✻ Thinking… (12s · esc to interrupt)\n\n' })), false, 'running: ' + description);
  }
});

test('an agents footer never hides a running main thread, a dialog or another selection', () => {
  const running = '✻ Thinking… (12s · esc to interrupt)\n\n';
  assert.equal(idleFooter(agentsPane.replace(/^\n+/, running)), false, 'activity line above the mod band');
  assert.equal(idleFooter(agentsBox([agentRow('x')], { above: running })), false);
  for (const main of ['  ◯ main', '❯ ⏺ main', '  ⏺ main  viewing', '  ⏺ general-purpose', '⏺ main thread']) assert.equal(idleFooter(agentsBox([agentRow('x')], { main })), false, main);
  assert.equal(idleFooter(agentsBox(['  ⏺ general-purpose  x      4m 29s · ↓ 266.7k tokens'], { main: '  ◯ main' })), false, 'another agent is viewed');
  for (const row of ['  esc to interrupt', '  Do you want to proceed?', '❯ 1. Yes', '❯ ◯ general-purpose  selected', agentRow('x', 'bad type'), '  ✻ Working…', '    wrapped text', '  ⏺ main', '  ⏺ general-purpose  viewed', '  ◯', '────────']) {
    assert.equal(idleFooter(agentsBox([agentRow('fine'), row])), false, row);
  }
  assert.equal(idleFooter(agentsBox([])), false, 'a block names at least one agent');
  assert.equal(idleFooter(agentsBox(Array(60).fill(agentRow('x')))), false, 'bounded rows');
  assert.equal(idleFooter(agentsBox([agentRow('x'.repeat(600))])), false, 'bounded length');
  assert.equal(idleFooter(agentsBox([agentRow('x')], { mode: '  Opus 5.5 │ my-work' })), false, 'the block belongs to the mode row');
  assert.equal(idleFooter(agentsBox([agentRow('x')], { mode: '  ⏵⏵ auto mode on · ↓ to manage · working' })), false);
  const dialog = '────────────\n Bash command\n\n   rm x\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend\n\n  ⏺ main\n' + agentRow('x') + '\n';
  assert.equal(idleFooter(dialog), false);
  assert.equal(require('../pane-segments').segment(dialog, 'claude').dialog !== null, true, 'the dialog is still read');
});

test('hostile agent rows are rejected in linear time', () => {
  const started = process.hrtime.bigint();
  for (const row of [agentRow(' '.repeat(490)), '  ◯ ' + 'a '.repeat(250), '  ◯ a' + '  x'.repeat(160)]) idleFooter(agentsBox(Array(40).fill(row)));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500);
});

test('a draft under the agents footer is still a draft, and the ghost suggestion is not', () => {
  const { inputDraft } = require('../chats');
  assert.equal(inputDraft(agentsPane, 'claude'), '');
  assert.equal(inputDraft(agentsPane.replace(/\x1b\[2mcheck on the helper\x1b\[0m/, 'half typed'), 'claude'), 'half typed');
});

test('real 2.1.346 panes: waiting for agents and the /tasks hint are idle, a running main thread is not', () => {
  const pane = name => require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  assert.equal(idleFooter(pane('agents-waiting')), true, 'the main turn is done: "Waiting for 1 background agent to finish"');
  assert.equal(idleFooter(pane('agents-finished')), true);
  assert.equal(idleFooter(pane('agents-running')), false);
  const footer = '  ⏵⏵ auto mode on · ← 1 agent · ↓ to manage\n\n  ⏺ main\n' + agentRow('just started', 'Explore', '0s');
  const waiting = '✻ Waiting for 2 background agents to finish\n';
  assert.equal(idleFooter(waiting + '\n' + box(footer)), true);
  for (const line of ['✽ Computing…\n', '✻ Waiting for 2 background agents to finish now\n', '✻ Waiting for permission\n']) {
    assert.equal(idleFooter(waiting + line + '\n' + box(footer)), false, line);
  }
});

test('a background agent\'s permission dialog is a complete screen menu (real 2.1.346 capture)', () => {
  const { segment } = require('../pane-segments'), { parsePrompt } = require('../prompt-reader');
  const pane = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/dialogs/agent-bash-v2.1.346.txt'), 'utf8');
  const pending = parsePrompt(segment(pane).dialog.rows.join('\n'));
  assert.deepEqual([pending.kind, pending.options.map(o => o.label), pending.screenMenuSafe], ['permission', ['Yes', 'No'], true]);
  assert.equal(idleFooter(pane), false);
});

test('an agent row is its type and any bounded text, whatever Claude reports there', () => {
  const pane = name => require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  assert.equal(idleFooter(pane('agents-waiting-on-shell')), true, 'real capture: waiting on 1 shell · … · since 5:19 PM');
  assert.equal(idleFooter(pane('agents-mixed')), true, 'real capture: three kinds of rows');
  assert.equal(idleFooter(pane('agents-selected')), false, 'real capture: an agent is selected in the list');
  assert.equal(idleFooter(pane('agents-viewed')), false, 'real capture: an agent is viewed, so keys would go to it');
  for (const row of ['  ◯ Explore', '  ◯ plugin:reviewer  paused', agentRow('done', 'general-purpose', 'failed')]) assert.equal(idleFooter(agentsBox([row])), true, row);
  for (const name of ['agents-waiting-on-shell', 'agents-mixed']) {
    const busy = pane(name).replace(/(\x1b\[38;5;244m)?─{60}/, '✽ Computing…\n\n$&');
    assert.notEqual(busy, pane(name));
    assert.equal(idleFooter(busy), false, 'a spinner above the composer: ' + name);
  }
});

test('V18: a right-aligned notice on the mode row changes nothing for any agents screen', () => {
  const fs = require('node:fs'), path = require('node:path'), { visibleRow } = require('../pane-segments');
  const read = file => fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8');
  const notices = ['◐ high · /effort', 'ctrl+g to edit in Vim', '◯ IDE disconnected', '✔ Update installed · Restart to update', '✔ Update installed · /restart to apply', '✗ Auto-update failed · Try claude doctor',
    'Fast mode is now available · /fast to turn on', "tmux focus-events off · add 'set -g focus-events on' to ~/.tmux.conf and reattach for focus tracking"];
  const files = fs.readdirSync(path.join(__dirname, 'fixtures')).filter(f => /^agents-.*\.txt$/.test(f));
  assert.ok(files.length >= 7);
  for (const file of files) {
    const rows = read(file).split('\n'), at = rows.findLastIndex(row => /(?:mode|accept edits) on/.test(visibleRow(row))), plain = idleFooter(rows.join('\n'));
    if (at < 0) { assert.match(file, /selected|viewed-list|paste/); continue; }
    for (const notice of notices) {
      const pane = rows.map((row, i) => (i === at ? row + '          ' + notice : row)).join('\n');
      assert.equal(idleFooter(pane), plain, file + ': ' + notice);
    }
    assert.equal(idleFooter(rows.map((row, i) => (i === at ? row + '          press enter to continue' : row)).join('\n')), false, file);
  }
});

test('a spinner with several words is a running screen', () => {
  const { screenState } = require('../input-policy');
  assert.equal(screenState('✶ Running bash…\n\n' + box('  ⏵⏵ auto mode on')), 'running');
  assert.equal(screenState('· a bullet that trails off…\n\n' + box('  ⏵⏵ auto mode on')), '');
});

test('V28: every spinner the pane parser knows is a running screen', () => {
  const { screenState } = require('../input-policy');
  for (const mark of '✢✳✶✻✽⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏') assert.equal(screenState(mark + ' Thinking…\n\n' + box('  ⏵⏵ auto mode on')), 'running', mark);
});

test('V31: accept-edits and plan screens are read like any other mode (real 2.1.346 captures)', () => {
  const fs = require('node:fs'), path = require('node:path'), { screenState } = require('../input-policy'), { promptIsBack } = require('../pane-segments');
  const pane = name => fs.readFileSync(path.join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  for (const name of ['accept-edits', 'accept-edits-agents', 'plan-mode']) assert.deepEqual([idleFooter(pane(name)), promptIsBack(pane(name)), screenState(pane(name))], [true, true, 'idle'], name);
  const running = pane('accept-edits-running');
  assert.deepEqual([idleFooter(running), promptIsBack(running), screenState(running)], [false, true, 'running']);
  for (const row of ['⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents', '⏵⏵ accept edits mode on', '⏵⏵ accept edits on · ? for shortcuts', '⏵⏵ accept edits on · 1 shell · ← 2 agents · ↓ to manage']) {
    assert.deepEqual([idleFooter(box(row)), promptIsBack(box(row))], [true, true], row);
  }
  for (const row of ['accept edits on is what you want', 'Turn accept edits on', 'plan on', 'manual on', '⏵⏵ accept edits on · approve']) assert.equal(idleFooter(box(row)), false, row);
  assert.equal(idleFooter('──────\n❯ accept edits on\n──────\n'), false, 'a draft');
  assert.equal(idleFooter('⏺ accept edits on\n'), false, 'prose');
  const dialog = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/agent-bash-v2.1.346.txt'), 'utf8');
  assert.deepEqual([idleFooter(dialog + '\n  ⏵⏵ accept edits on'), promptIsBack(dialog + '\n  ⏵⏵ accept edits on')], [false, false], 'a dialog');
  for (const row of ['← 1 agent', '← 3 agents · ↓ to manage']) assert.deepEqual([idleFooter(box(row)), promptIsBack(box(row))], [true, true], row);
});

test('V37: a long agents list that ends in "N more" is read like a short one (real 2.1.346 captures, nine agents)', () => {
  const fs = require('node:fs'), path = require('node:path'), { screenState } = require('../input-policy'), { promptIsBack, agentsListed } = require('../pane-segments');
  const pane = name => fs.readFileSync(path.join(__dirname, 'fixtures', name + '-v2.1.346.txt'), 'utf8');
  const answers = text => [idleFooter(text), promptIsBack(text), screenState(text), agentsListed(text)];
  for (const name of ['waiting', 'back', 'narrow']) assert.deepEqual(answers(pane('agents-many-' + name)), [true, true, 'idle', true], name);
  assert.deepEqual(answers(pane('agents-many-running')), [false, true, 'running', true]);
  assert.deepEqual(answers(pane('agents-many-selected')), [false, false, '', true]);
  for (const name of ['viewed', 'viewed-list']) assert.deepEqual(answers(pane('agents-many-' + name)), [false, false, 'running', true], name);
  const unnamed = pane('agents-viewed').split('\n').filter(row => !/◯.*main/.test(row)).join('\n');
  assert.notEqual(unnamed, pane('agents-viewed'));
  assert.deepEqual([promptIsBack(unnamed), agentsListed(unnamed)], [false, true], 'a viewed agent without the main row');

  const mode = '  ⏵⏵ auto mode on · ↓ to manage\n', list = '  ⏺ main\n  ◯ general-purpose  a  1s\n', more = '  ↓ 2 more\n';
  assert.equal(idleFooter(box(mode + list + more)), true);
  for (const footer of [mode + more, mode + '  ⏺ main\n' + more, mode + '  ⏺ main\n' + more + '  ◯ general-purpose  a  1s\n', mode + list + more + more, mode + list + '  ↓ 0 more\n', mode + list + '  ↓ 2 more options\n', mode + list + '  ↑ 2 more\n', mode + more + list]) {
    assert.equal(idleFooter(box(footer)), false, footer);
  }
  const dialog = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/agent-bash-v2.1.346.txt'), 'utf8');
  for (const [plain, more] of [['──────\n❯ x\n──────\n' + mode, '──────\n❯ ↓ 2 more\n──────\n' + mode], [box(mode), '  ↓ 2 more\n\n' + box(mode)], [dialog, dialog + '\n  ↓ 2 more\n'], [dialog, '  ↓ 2 more\n' + dialog]]) {
    assert.deepEqual(answers(more), answers(plain), more.slice(-80));
  }
});

test('W1: text in the box hides "↓ to manage"; the agents list under it is still a list (real 2.1.346 captures)', () => {
  const fs = require('node:fs'), path = require('node:path'), { screenState } = require('../input-policy'), { promptIsBack, agentsListed, segment } = require('../pane-segments'), { inputDraft } = require('../chats');
  const pane = name => fs.readFileSync(path.join(__dirname, 'fixtures', `agents-typed-${name}-v2.1.346.txt`), 'utf8');
  for (const [name, draft] of Object.entries({ live: 'Reply with only the word PINEAPPLE.', short: 'Reply with only the word PINEAPPLE.', arabic: 'أرسل لي ملخص اليوم من فضلك', multi: 'First line\n  second line\n  third line', paste: '[Pasted text #1]', 'paste-lines': '[Pasted text #2 +29 lines]',
    'paste-later': '[Pasted text #1]', many: 'Reply with only the word PINEAPPLE.', 'many-paste': '[Pasted text #1]', 'accept-edits': 'Reply with only the word PINEAPPLE.', 'accept-edits-arabic': 'أرسل لي ملخص اليوم من فضلك', tasks: 'hello there', 'accept-edits-tasks': 'hello there' })) {
    const text = pane(name), policy = { pending: { kind: 'none' }, state: 'idle', pane: text };
    assert.equal(idleFooter(text), true, name);
    assert.deepEqual([screenState(text), agentsListed(text), inputDraft(text, 'claude')], ['idle', true, draft], name);
    for (const actor of ['ui', { scope: 'peer' }]) assert.equal(checkInput({ ...policy, actor }), null, name);
    if (!/paste(?!-later)/.test(name)) assert.equal(promptIsBack(text), true, name);
    const footer = segment(text).footer.join('\n');
    assert.doesNotMatch(footer, /general-purpose/, name);
  }
  for (const name of ['running', 'running-paste']) {
    assert.deepEqual([idleFooter(pane(name)), screenState(pane(name)), agentsListed(pane(name))], [false, 'running', true], name);
    assert.equal(checkInput({ actor: 'ui', pending: { kind: 'none' }, state: 'idle', pane: pane(name) }).error, 'busy', name);
  }
  const typed = footer => '──────\n❯ hello\n──────\n' + footer, list = '\n\n  ⏺ main\n  ◯ general-purpose  a  1s\n';
  assert.equal(idleFooter(typed('  ⏸ manual mode on' + list)), true);
  for (const row of ['Do you want to proceed?', ' ❯ 1. Yes', 'Esc to cancel', 'The agents are listed here', 'manual mode on is what you want', '  accept edits on the second file', 'paste again to expand the list', '  Opus 5.5 │ my-work', '  ⏸ manual mode on · esc to interrupt', '  ⏸ manual mode on · press enter']) {
    assert.equal(idleFooter(typed(row + list)), false, row);
  }
  for (const row of ['Do you want to proceed?', 'The agents are listed here', 'manual mode on is what you want', 'paste again to expand the list']) assert.match(segment(typed(row + list)).footer.join('\n'), /general-purpose/, 'not a list: ' + row);
});

test('Codex queue hint is safe only after our exact paste on an idle rollout', () => {
  const pane = 'OpenAI Codex (v0.177.4)\n──────\n› My draft\n──────\n  GPT-6.3-Astra medium · ~/work\n  tab to queue message';
  const idle = { actor:'ui', provider:'codex', state:'idle', pending:{kind:'none'}, pane };
  assert.equal(checkInput(idle).error, 'busy');
  const pasted = { ...idle, expectedDraft:'My draft' };
  assert.equal(checkInput(pasted), null);
  assert.equal(checkInput({...pasted, state:'running'}).error, 'busy');
  assert.equal(checkInput({...pasted, expectedDraft:'Different draft'}).error, 'busy');
  assert.equal(checkInput({...pasted, pane:pane.replace('──────', '• Working (esc to interrupt)\n──────')}).error, 'busy');
  assert.equal(checkInput({...pasted, pending:{kind:'permission'}}).error, 'approval pending');
});

test('Codex recognizes its own rendered paste after a finished answer, for UI and authorized automation', () => {
  const check = (expectedDraft, rendered, actor, status = '• OK') => checkInput({
    actor, provider: 'codex', state: 'idle', pending: { kind: 'none' }, expectedDraft,
    pane: [status, '', '──────', '› ' + rendered, '──────', '  GPT-6-Astra medium · ~/work', '  tab to queue message'].join('\n'),
  });
  for (const actor of ['ui', {scope:'peer'}, {scope:'hermes'}]) {
    assert.equal(check('one two', 'one\n  two', actor), null);
    assert.equal(check('one\ntwo', 'one\n  two', actor), null);
    assert.equal(check('x'.repeat(1596), '[Pasted Content 1596 chars]', actor), null);
    assert.equal(check('x'.repeat(1596), '[Pasted Content 1595 chars]', actor).error, 'busy');
    assert.equal(check('onetwo', 'one\n  two', actor), null);
    assert.equal(check('see https://aaaabbbb now', 'see\n  https://aaaa\n  bbbb now', actor), null);
    for (const gap of [' ', '    ', '\t']) {
      assert.equal(check('a\tb\nc', 'a' + gap + 'b\n  c', actor), null);
    }
    assert.equal(check('a b', 'a    b', actor).error, 'busy');
    assert.equal(check('a\tb', 'ab', actor).error, 'busy');
    assert.equal(check('foo bar', 'foobar', actor).error, 'busy');
    assert.equal(check('one two', 'one\n  other', actor).error, 'busy');
    assert.equal(check('one two', 'one two', actor, '• Working (3s • esc to interrupt)').error, 'busy');
    assert.equal(check(undefined, 'one two', actor).error, 'busy');
  }
});
