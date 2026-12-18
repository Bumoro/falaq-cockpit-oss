'use strict';
// The screen ends a waiting chat's prompt when hooks cannot (agents running), and never hides one that is up.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name + '.txt'), 'utf8');
const DIALOG = fixture('dialogs/agent-bash-v2.1.346'), WAITING = fixture('agents-waiting-v2.1.346'), RUNNING = fixture('agents-running-v2.1.346');

test('an open prompt stays, an answered one ends within seconds, and a screen glimpsed once changes nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-settle-')), port = await freePort(), file = path.join(dir, 'sessions', 's1.json');
  fs.mkdirSync(path.join(dir, 'sessions'));
  const pane = text => { fs.writeFileSync(path.join(dir, 'pane.tmp'), text); fs.renameSync(path.join(dir, 'pane.tmp'), path.join(dir, 'pane')); };
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = list-sessions ]; then echo ck-a; fi\nif [ "$1" = capture-pane ]; then echo x >> '${dir}/looks'; cat '${dir}/pane'; fi\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-a', title: 'A', provider: 'claude' }]));
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')), looks = () => { try { return fs.readFileSync(path.join(dir, 'looks'), 'utf8').length / 2; } catch (_) { return 0; } };
  const ask = (at, extra = {}) => { fs.writeFileSync(file + '.new', JSON.stringify({ sessionId: 's1', chatName: 'ck-a', state: 'needs_you', subagents: 1, promptCount: 1, finishedPromptCount: 1, lastActivityAt: at, needsYou: { at, message: 'ok?' }, ...extra })); fs.renameSync(file + '.new', file); };
  const until = async (ok, ms) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await new Promise(r => setTimeout(r, 50)); return ok(); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  pane(DIALOG); ask(Date.now());
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_PROJECTS_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: stub, CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: 'ignore' });
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  await wait(5000);
  assert.equal(read().state, 'needs_you', 'the dialog is on screen');

  const before = looks();
  pane(WAITING);
  await until(() => looks() > before, 4000);
  pane(DIALOG);
  await wait(4000);
  assert.equal(read().state, 'needs_you', 'the input box showed once between two prompts');

  pane('\n  Something this reader does not know\n');
  await wait(4000);
  assert.equal(read().state, 'needs_you', 'an unknown screen is not an answer');

  pane(WAITING + '\n Do you want to proceed?\n ❯ 1. Yes\n');
  await wait(4000);
  assert.equal(read().state, 'needs_you', 'V26: half a menu under the input box');

  pane(fixture('agents-viewed-v2.1.346'));
  await wait(5000);
  assert.equal(read().state, 'needs_you', 'an agent is viewed: its input box says nothing about the main thread');

  pane(WAITING);
  assert.ok(await until(() => read().state === 'idle', 6000), 'answered: over within seconds');
  assert.equal(read().needsYou, null);
  await wait(500);
  const idleLooks = looks();
  await wait(3500);
  assert.equal(looks(), idleLooks, 'a chat that waits for nothing costs no capture');

  pane(DIALOG); ask(Date.now(), { subagents: 0 });
  await wait(2500);
  const unheld = looks();
  await wait(4600);
  assert.ok(looks() - unheld <= 1, 'without agents the hooks decide: at most the 30 s alert tick reads the screen, not three looks');
  const heldAt = Date.now();
  pane(WAITING); ask(heldAt, { subagents: 0, needsYou: { at: heldAt, message: 'ok?', held: true } });
  assert.ok(await until(() => read().state === 'idle', 6000), 'held back by a hook after the last agent ended');

  // V27: no SubagentStart ever came; only a Stop reported the agent.
  pane(DIALOG); fs.rmSync(file);
  const hook = (hook_event_name, fields) => execFileSync(process.execPath, [path.join(__dirname, '..', 'session-hook.js')], { input: JSON.stringify({ session_id: 's1', hook_event_name, ...fields }), env: { ...process.env, COCKPIT_DIR: dir, CK_CHAT: 'ck-a' } });
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('Stop', { background_tasks: [{ type: 'subagent', id: 'a1' }] });
  hook('Notification', { notification_type: 'permission_prompt', message: 'ok?' });
  hook('UserPromptSubmit', { prompt: 'a wake-up' });
  await wait(4000);
  assert.equal(read().state, 'needs_you', 'the question is still on screen');
  pane(WAITING);
  assert.ok(await until(() => read().state === 'idle', 6000), 'two clear looks end it');

  // V34: the same missed start, and an answer that no hook follows.
  pane(DIALOG); fs.rmSync(file);
  hook('UserPromptSubmit', { prompt: 'go' });
  hook('Stop', { background_tasks: [{ type: 'subagent', id: 'a1' }] });
  hook('Notification', { notification_type: 'permission_prompt', message: 'ok?' });
  await wait(4000);
  assert.equal(read().state, 'needs_you');
  assert.equal(read().needsYou.held, undefined);
  pane(fixture('accept-edits-v2.1.346') + '\n Proceed with deployment? [Y/n]\n');
  await wait(4000);
  assert.equal(read().state, 'needs_you', 'V33: a question under the input box');
  pane(WAITING);
  assert.ok(await until(() => read().state === 'idle', 6000), 'V34: the agent report alone makes the server look');

  const manyAt = Date.now();
  pane(fixture('agents-many-viewed-v2.1.346')); ask(manyAt, { subagents: 0, needsYou: { at: manyAt, message: 'ok?', held: true } });
  await wait(4500);
  assert.equal(read().state, 'needs_you', 'V39: an agent of a long list is viewed');
  pane(fixture('agents-many-waiting-v2.1.346'));
  assert.ok(await until(() => read().state === 'idle', 6000), 'V39: the main thread\'s input box over a long list');

  const acceptAt = Date.now();
  pane(DIALOG); ask(acceptAt, { subagents: 0, needsYou: { at: acceptAt, message: 'ok?', held: true } });
  await wait(3500);
  assert.equal(read().state, 'needs_you');
  pane(fixture('accept-edits-v2.1.346'));
  assert.ok(await until(() => read().state === 'idle', 6000), 'V32: a chat in accept-edits mode');

  ask(Date.now(), { promptCount: 2 }); pane(RUNNING);
  assert.ok(await until(() => read().state === 'running', 6000), 'the main turn still runs');
});
