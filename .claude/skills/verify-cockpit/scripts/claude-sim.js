'use strict';
// Stand-in for Claude Code in a ckv chat: draws its composer and footer (2.1.346 shapes), takes typed and
// pasted text, and runs the real session hook on start, submit and stop. The chat folder controls it:
//   .sim.json  { "screen": "idle" | "running" | "pane", "pane": "<text>", "agents": true, "then": { ... } }
//              "then" replaces the file once a pane is answered (Enter, Esc or a digit).
//   .sent      one JSON line per message the chat got; text sent while "running" waits for "idle", as Claude's queue does
//   .keys      every byte typed into a pane
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const run = path.dirname(process.env.HOME), sid = crypto.randomUUID(), transcript = path.join(process.env.HOME, '.claude/projects/-work', sid + '.jsonl');
const control = () => { try { return JSON.parse(fs.readFileSync('.sim.json', 'utf8')); } catch (_) { return { screen: 'idle' }; } };
const hook = (hook_event_name, fields = {}) => spawnSync(process.execPath, [path.join(run, 'app/session-hook.js')], {
  env: { ...process.env, COCKPIT_DIR: path.join(run, 'state') },
  input: JSON.stringify({ session_id: sid, hook_event_name, cwd: process.cwd(), transcript_path: transcript, ...fields }) });
const log = (role, text) => fs.appendFileSync(transcript, JSON.stringify({ type: role, message: { role, content: role === 'user' ? text : [{ type: 'text', text }] }, timestamp: new Date().toISOString(), uuid: crypto.randomUUID() }) + '\n');
const RULE = '\x1b[38;5;244m' + '─'.repeat(220) + '\x1b[39m';
let typed = '', started = false, queue = [], lines = [], frame = '';

function begin() {
  if (started) return;
  started = true;
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, '');
  hook('SessionStart');
}
function accept(text) {
  fs.appendFileSync('.sent', JSON.stringify(text) + '\n');
  hook('UserPromptSubmit', { prompt: text });
  log('user', text);
  log('assistant', 'Got it: ' + text);
  lines.push('❯ ' + text, '', '⏺ Got it: ' + text, '');
  hook('Stop', { last_assistant_message: 'Got it: ' + text });
}
function draw() {
  const c = control();
  if (c.screen !== 'pane') begin();
  if (c.screen === 'idle') while (queue.length) accept(queue.shift());
  const agents = c.agents ? `\n\n  \x1b[1m⏺ main\x1b[0m\n  ◯ general-purpose  Reading the sample module${' '.repeat(60)}4m 29s · ↓ 266.7k tokens` : '';
  // Claude drops the agents hints from its mode row while the box holds text.
  const next = c.screen === 'pane' ? c.pane : [...lines.slice(-30), ...(c.screen === 'running' ? ['✻ Working… (12s · esc to interrupt)', ''] : c.agents ? ['✻ Waiting for 1 background agent to finish', ''] : []), RULE, '❯ ' + typed, RULE,
    '  Opus 5.5 │ my-work ███░░░░░░░ 32%', '  ⏵⏵ auto mode on' + (c.agents ? ' · 1 background task' + (typed ? '' : ' · ← 1 agent · ↓ to manage') : ' (shift+tab to cycle)') + agents].join('\n');
  if (next === frame) return;
  frame = next;
  // Redrawn in place, as Claude does: a full clear would push every old frame into tmux's scrollback.
  process.stdout.write('\x1b[H' + next.replace(/\n/g, '\x1b[K\r\n') + '\x1b[J');
}
process.stdin.setRawMode?.(true);
process.stdout.write('\x1b[?2004h');
process.stdin.setEncoding('utf8'); // a character split over two reads stays whole
process.stdin.on('data', chunk => {
  const c = control(), text = chunk.replace(/\x1b\[20[01]~/g, '');
  if (c.screen === 'pane') {
    fs.appendFileSync('.keys', text);
    if (c.then && /[\r\x1b1-9]/.test(text) && !/\x1b\[/.test(text)) { fs.writeFileSync('.sim.json', JSON.stringify(c.then)); if (started) hook('PostToolUse', { tool_name: 'Bash' }); }
    return draw();
  }
  for (const ch of text) {
    if (ch === '\r') { if (typed.trim()) { if (c.screen === 'running') queue.push(typed); else accept(typed); } typed = ''; }
    else if (ch === '\x7f') typed = typed.slice(0, -1);
    else if (ch >= ' ' || ch === '\n') typed += ch;
  }
  draw();
});
setInterval(draw, 200);
draw();
