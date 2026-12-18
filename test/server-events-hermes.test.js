'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const ROOT = path.join(__dirname, '..');
const { parsePrompt, promptId } = require('../prompt-reader');
const WRAPPED_MENU = '────────────────────────\n Bash command\n npm test\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don’t ask again for: npm test\n     commands in /Users/omar/x.js\n  3. No\n';

test('local server observes hooks, prompt failure and transcript completion without a UI poll', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-events-server-'));
  const port = await freePort();
  const projects = path.join(state, 'projects');
  fs.mkdirSync(projects);
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ hostId: 'mini', alwaysOn: true }));
  fs.writeFileSync(path.join(state, 'hermes-policy.json'), JSON.stringify({ notify: { quietHours: null, maxPerHour: 20 } }));
  const tmux = path.join(state, 'tmux');
  const pane = path.join(state, 'pane');
  fs.writeFileSync(pane, '');
  fs.writeFileSync(tmux, `#!/bin/sh\nif [ "$1" = list-sessions ]; then echo ck-h-test; fi\nif [ "$1" = capture-pane ]; then cat '${pane}'; fi\n`, {mode:0o700});
  const transcript = path.join(projects, 'session.jsonl');
  fs.writeFileSync(transcript, [
    { type: 'assistant', timestamp: new Date(Date.now() - 1000).toISOString(), message: { content: [{ type: 'text', text: 'The change is ready.' }] } },
    { type: 'user', timestamp: new Date(Date.now() + 3600000).toISOString(), message: { content: 'A later prompt' } },
    { type: 'assistant', timestamp: new Date(Date.now() + 3600000).toISOString(), message: { content: 'Do not attribute a later turn to an earlier completion.' } },
  ].map(JSON.stringify).join('\n') + '\n');
  const env = { ...process.env, COCKPIT_DIR: state, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: tmux, CK_PROJECTS_DIR: projects, CK_CHAT: 'ck-h-test' };
  const hook = (event, extra = {}) => execFileSync(process.execPath, [path.join(ROOT, 'session-hook.js')], {
    env, input: JSON.stringify({ session_id: 'test', hook_event_name: event, prompt: 'Do the work', message: 'Proceed?', notification_type: 'permission_prompt', transcript_path: transcript, ...extra }),
  });
  const read = () => {
    try { return fs.readFileSync(path.join(state, 'events-hermes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; }
  };
  const until = async predicate => {
    const deadline = Date.now() + 15000;
    while (!predicate(read())) {
      assert.ok(Date.now() < deadline, 'event observer did not produce expected events');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return read();
  };
  // Initial historical episodes are baselined without a startup burst.
  hook('SessionStart'); hook('UserPromptSubmit'); hook('Stop');
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-h-test', provider: 'claude' }, { name: 'ck-h-failed', title: 'Interrupted delivery', promptUndelivered: true }]));
  let server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: 'ignore' });
  t.after(async () => { await stopServer(server); fs.rmSync(state, { recursive: true, force: true }); });
  await waitForServer(`http://localhost:${port}`, server);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(read().length, 0);
  hook('UserPromptSubmit'); hook('Stop');
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-h-test', provider: 'claude' }, { name: 'ck-h-new-failed', title: 'Interrupted delivery', promptUndelivered: true }]));
  let events = await until(events => events.some(e => e.type === 'chat.finished') && events.some(e => e.type === 'chat.prompt_undelivered'));
  const finish = events.find(e => e.type === 'chat.finished');
  assert.equal(finish.data.output, 'The change is ready.');
  assert.equal(finish.host, 'mini');
  hook('UserPromptSubmit');
  require('../hook-evidence').appendEvidence(path.join(state, 'sessions', 'test.json'), { hook_event_name: 'PreToolUse', tool_use_id: 'pending-notification', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  hook('Notification');
  events = await until(events => events.some(e => e.type === 'chat.needs_you'));
  assert.equal(events.find(e => e.type === 'chat.needs_you').data.pending.promptId, null);
  // The first capture saw an empty redraw. No hook/session metadata changes:
  // the event observer must retry and upgrade the same episode with options.
  fs.writeFileSync(pane, WRAPPED_MENU);
  events = await until(events => events.some(e => e.type === 'chat.needs_you' && e.data.pending.promptId));
  const bound = events.find(e => e.type === 'chat.needs_you' && e.data.pending.promptId);
  assert.deepEqual(bound.data.pending.options.map(option => option.key), ['1','2','3']);
  assert.equal(bound.data.pending.kind, 'permission');
  assert.ok(!JSON.stringify(bound).includes('npm test'));
  assert.ok(!JSON.stringify(bound).includes('/Users'));
  const native = (await (await fetch(`http://localhost:${port}/api/sessions`)).json()).find(row => row.chatName === 'ck-h-test');
  assert.equal(bound.data.pending.promptId, native.pending.promptId, 'event uses the route-bound fresh pending identity, including wrapped labels');
  const token = await (await fetch(`http://localhost:${port}/api/token`)).text();
  const approved = await fetch(`http://localhost:${port}/api/chats/ck-h-test/approve`, {
    method:'POST', headers:{'content-type':'application/json','x-cockpit-token':token},
    body:JSON.stringify({choice:'1',promptId:bound.data.pending.promptId}),
  });
  assert.equal(approved.status,200,JSON.stringify(await approved.json()));
  hook('PostToolUse'); hook('Stop');
  await until(events => events.filter(e => e.type === 'chat.finished').length === 2);
  hook('SessionEnd');
  await until(events => events.some(e => e.type === 'chat.ended'));
  await stopServer(server);
  const before = read();
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: 'ignore' });
  await waitForServer(`http://localhost:${port}`, server);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.deepEqual(read(), before, 'restart does not replay observed cycles or prompt failures');
  assert.equal(fs.statSync(path.join(state, 'events-hermes.jsonl')).mode & 0o777, 0o600);
});

test('observer logs a recurring error again after a successful sweep', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-events-recovery-'));
  const port = await freePort();
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: 'mini' }));
  const policy = path.join(state, 'hermes-policy.json');
  fs.writeFileSync(policy, '{invalid');
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: state, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  server.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => { await stopServer(server); fs.rmSync(state, { recursive: true, force: true }); });
  const until = async predicate => {
    const deadline = Date.now() + 15000;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'observer recovery timed out: ' + errors);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const failures = () => (errors.match(/Hermes event observation failed: SyntaxError/g) || []).length;
  await waitForServer(`http://localhost:${port}`, server);
  await until(() => failures() === 1);
  await new Promise(resolve => setTimeout(resolve, 2200));
  assert.equal(failures(), 1, 'retries suppress duplicate errors within one failure episode');
  fs.writeFileSync(policy, JSON.stringify({ notify: { quietHours: null } }));
  await until(() => {
    try { return JSON.parse(fs.readFileSync(path.join(state, 'events-hermes-state.json'))).observerInitialized; } catch { return false; }
  });
  fs.writeFileSync(policy, '{invalid');
  await until(() => failures() === 2);
});
