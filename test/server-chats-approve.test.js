const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { parsePrompt, promptId } = require('../prompt-reader.js');

const MENU = '────────────────────────\n Bash command\n printf fixture\nDo you want to proceed?\n❯ 1. Yes always\n  2. Yes\n  3. No\n\nPress enter to continue\n';
const CHANGED_MENU = '────────────────────────\nWhich action should I take?\n❯ 1. Delete\n  2. Keep\n\nPress enter to continue\n';
// Generic provider identities still include the session when no episode timestamp exists.
const genericId = screen => promptId(Object.assign(parsePrompt(screen), { approvalScope: ['one', null] }));

async function fixture(t, initialPane = MENU, { tool = { id: 'tool-fixture', name: 'Bash', input: { command: 'printf fixture' } }, provider = 'claude', sessionChanges = {}, extraEnv = {}, auditIntentBarrier = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approve-'));
  const state = path.join(root, 'state');
  const projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  const pane = path.join(root, 'pane');
  const live = path.join(root, 'live');
  const log = path.join(root, 'keys');
  const stub = path.join(root, 'tmux-stub');
  const captures = path.join(root, 'captures');
  const captureFailure = path.join(root, 'capture-failure');
  const captureDelay = path.join(root, 'capture-delay');
  const redraw = path.join(root, 'redraw');
  const afterPaste = path.join(root, 'after-paste');
  const pasteDelay = path.join(root, 'paste-delay');
  const pasteArmsCaptureDelay = path.join(root, 'paste-arms-capture-delay');
  const sendDelay = path.join(root, 'send-delay');
  const hookRedraw = path.join(root, 'hook-redraw');
  const hookCapture = path.join(root, 'hook-capture');
  const hookDestination = path.join(root, 'hook-destination');
  const hookAfterPaste = path.join(root, 'hook-after-paste');
  const breakAuditOnSend = path.join(root, 'break-audit-on-send');
  const evidenceAppend = path.join(root, 'evidence-append');
  const evidenceCapture = path.join(root, 'evidence-capture');
  fs.mkdirSync(path.join(state, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmux'));
  fs.writeFileSync(pane, initialPane);
  fs.writeFileSync(live, 'ck-approve\n');
  // The pane remains unchanged after a send, modelling the real redraw race.
  fs.writeFileSync(stub, `#!/bin/sh
case "$1" in
  capture-pane) if [ -f '${captureFailure}' ]; then exit 1; fi
    if [ -f '${captureDelay}' ]; then sleep 2; fi
    if [ -f '${evidenceAppend}' ] && { [ ! -f '${evidenceCapture}' ] || [ "$(wc -l < '${captures}' | tr -d ' ')" = "$(cat '${evidenceCapture}')" ]; }; then cat '${evidenceAppend}' >> '${state}/sessions/one.tool-evidence.jsonl'; rm '${evidenceAppend}'; fi; cat '${pane}'; printf 'capture\\n' >> '${captures}'; if [ -f '${redraw}' ]; then cp '${redraw}' '${pane}'; rm '${redraw}'; fi
    if [ -f '${hookCapture}' ] && [ "$(wc -l < '${captures}' | tr -d ' ')" = "$(cat '${hookCapture}')" ]; then cp '${hookRedraw}' '${state}/sessions/'"$(cat '${hookDestination}')"'.json'; rm '${hookCapture}'; fi ;;
  list-sessions) cat '${live}' ;;
  paste-buffer) if [ -f '${pasteDelay}' ]; then sleep 2; fi; if [ -f '${pasteArmsCaptureDelay}' ]; then touch '${captureDelay}'; fi; if [ -f '${afterPaste}' ]; then cp '${afterPaste}' '${pane}'; fi
    if [ -f '${hookAfterPaste}' ]; then cp '${hookAfterPaste}' '${state}/sessions/one.json'; fi ;;
  send-keys) if [ -f '${sendDelay}' ]; then sleep 1; fi; printf '%s\\n' "$*" >> '${log}'; if [ -f '${breakAuditOnSend}' ]; then mv '${state}/audit.jsonl' '${state}/audit-before-send.jsonl'; mkdir '${state}/audit.jsonl'; fi ;;
esac
`, { mode: 0o755 });
  const transcriptPath = path.join(projects, 'pending.jsonl');
  const writeTool = pending => fs.writeFileSync(transcriptPath, pending ? JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', ...pending }] } }) + '\n' : '');
  writeTool(tool);
  const writeSession = (changes = {}) => fs.writeFileSync(path.join(state, 'sessions', 'one.json'), JSON.stringify({
    sessionId: 'one', chatName: 'ck-approve', provider, transcriptPath, state: 'needs_you', lastActivityAt: Date.now(), ...changes,
  }));
  const writeChats = (chats = [{ name: 'ck-approve', provider }]) =>
    fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify(chats));
  writeSession(sessionChanges);
  writeChats();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0',
    COCKPIT_DIR: state, CK_TMUX_BIN: stub, TMUX_TMPDIR: path.join(root, 'tmux'),
    CK_CONFIG: path.join(root, 'config.json'), CK_NONDEV_ROOT: path.join(root, 'nondev'), CK_PROJECTS_DIR: projects, ...extraEnv };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const serverArgs = auditIntentBarrier ? ['--require', path.join(__dirname, 'fixtures/menu-intent-barrier.js')] : [];
  const srv = spawn(process.execPath, [...serverArgs, path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  srv.stdout.on('data', chunk => { output += chunk; });
  srv.stderr.on('data', chunk => { output += chunk; });
  // Off-loop pane captures run in tmux-stub children that can still be appending to the fixture's
  // capture log for a moment after the server exits; retry the removal instead of failing teardown.
  t.after(async () => { await stopServer(srv); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  try { await waitForServer(base, srv); } catch (error) { throw new Error(error.message + '\n' + output); }
  const token = await (await fetch(base + '/api/token')).text();
  const post = (body, credentials = token) => fetch(base + '/api/chats/ck-approve/approve', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credentials ? { 'x-cockpit-token': credentials } : {}) },
    body: JSON.stringify(body),
  });
  const read = async () => (await (await fetch(base + '/api/sessions')).json()).find(s => s.sessionId === 'one');
  // A waiting card can be unreadable on a read whose pane capture timed out (a loaded machine); the
  // server never serves that read again, so one more read is the product's own recovery, not a sleep.
  const session = async () => { const s = await read(); return s?.state === 'needs_you' && !s.pending ? read() : s; };
  const keys = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const input = body => fetch(base + '/api/chats/ck-approve/input', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cockpit-token': token }, body: JSON.stringify(body) });
  // Startup sweeps (purpose titles, duplicates) capture panes off the event loop. Hooks keyed to a
  // capture number must count from after they have landed.
  const captureCount = () => fs.readFileSync(captures, 'utf8').split('\n').filter(Boolean).length;
  const settleCaptures = async () => {
    for (let seen = captureCount(), quiet = 0, rounds = 0; quiet < 3 && rounds < 25; rounds++) {
      await new Promise(resolve => setTimeout(resolve, 200));
      const now = captureCount();
      quiet = now === seen ? quiet + 1 : 0;
      seen = now;
    }
  };
  const changeHookDuringCapture = async (offset, changes, destination = 'one') => {
    await settleCaptures();
    fs.writeFileSync(hookDestination, destination);
    const session = JSON.parse(fs.readFileSync(path.join(state, 'sessions', 'one.json')));
    fs.writeFileSync(hookRedraw, JSON.stringify({ ...session, ...changes }));
    const count = fs.readFileSync(captures, 'utf8').trim().split('\n').length;
    fs.writeFileSync(hookCapture, String(count + offset));
  };
  const peer = new (require('../security').TokenStore)(state).mint('peer', 'approval-fixture').token;
  const peerSessions = async () => (await (await fetch(base + '/api/sessions', { headers: { authorization: 'Bearer ' + peer } })).json());
  const peerPost = body => fetch(base + '/api/chats/ck-approve/approve', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + peer }, body: JSON.stringify(body) });
  const peerInput = body => fetch(base + '/api/chats/ck-approve/input', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + peer }, body: JSON.stringify(body) });
  const scoped = scope => new (require('../security').TokenStore)(state).mint(scope, 'menu-' + scope).token;
  const menuPost = (body, scope = 'ui', extraHeaders = {}) => fetch(base + '/api/chats/ck-approve/menu-key', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(scope === 'ui' ? { 'x-cockpit-token': token }
      : { authorization: 'Bearer ' + (scope === 'peer' ? peer : scoped(scope)) }), ...extraHeaders }, body: JSON.stringify(body),
  });
  const peerMcp = async () => (await (await fetch(base + '/api/chats/ck-approve/mcp?view=status', { headers: { authorization: 'Bearer ' + peer } })).json());
  return { base, peer, pasteDelay, pasteArmsCaptureDelay, sendDelay, menuPost, peerMcp, token, evidenceAppend, evidenceCapture, settleCaptures, captureCount, post, peerPost, peerSessions, peerInput, input, session, keys, writeSession, writeChats, writeTool, transcriptPath, pane, live, captures, captureFailure, captureDelay, redraw, afterPaste, hookAfterPaste, breakAuditOnSend, state, projects, changeHookDuringCapture, output: () => output };
}

const capturedTools = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/captures.json'), 'utf8'));
const fixtureTool = filename => {
  const captured = capturedTools.find(tool => tool.file === filename);
  return captured ? { id: 'real-fixture', name: captured.name, input: captured.input } : { id: 'real-fixture', name: 'Bash', input: { command: filename.includes('second') ? 'python3 -c \"open(\\\"final4-bind-second.txt\\\",\\\"w\\\").write(\\\"SECOND\\\")\"' : 'python3 -c \"open(\\\"final4-bind.txt\\\",\\\"w\\\").write(\\\"FIRST\\\")\"' } };
};

const bashDialog = command => `────────────────────────
 Bash command
 Run shell command
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 ${command.split('\n').join('\n ')}
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for: python3 *
   3. No
 Esc to cancel · Tab to amend
`;

test('unbound screen menus reject approvals even when an unrelated transcript tool ID is available', async t => {
  const f = await fixture(t, 'unrecognized history\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n', { tool: null });
  const pending = (await f.session()).pending;
  assert.equal(pending.kind, 'permission');
  assert.equal(pending.promptId, null);
  for (const body of [{ choice: '1' }, { choice: '1', promptId: null }, { choice: '1', promptId: 'stale' }]) {
    const response = await f.post(body);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, body.promptId ? 'prompt not bindable' : 'promptId is required');
  }
  assert.deepEqual(f.keys(), []);
  const transcriptPath = path.join(f.projects, 'one.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tool-first', name: 'Bash', input: { command: 'printf safe' } },
  ] } }) + '\n');
  f.writeSession({ transcriptPath });
  // The session list caches for one second; let the pre-transcript snapshot
  // expire before checking the newly available binding.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const bound = (await f.session()).pending;
  assert.equal(bound.promptId, null);
  const unrelated = await f.post({ choice: '1', promptId: 'stale' });
  assert.equal(unrelated.status, 409);
  assert.equal((await unrelated.json()).error, 'prompt not bindable');
  assert.deepEqual(f.keys(), []);
});

test('clipped long dialogs refuse screen-only approval and bind to the matching transcript ID', async t => {
  const command = target => `cat > ${target} <<EOF\n` + 'padding\n'.repeat(220) + 'visible suffix of the long command\nEOF';
  const clipped = target => 'Bash command\n' + bashDialog(command(target)).split('\n').slice(-200).join('\n');
  assert.equal(clipped('safe.txt'), clipped('dangerous.txt'));
  const f = await fixture(t, clipped('safe.txt'), { tool: null });
  const pending = (await f.session()).pending;
  assert.equal(pending.promptId, null);
  for (const body of [{ choice: '1' }, { choice: '1', promptId: null }, { choice: '1', promptId: 'stale' }]) {
    const response = await f.post(body);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, body.promptId ? 'prompt not bindable' : 'promptId is required');
  }
  assert.deepEqual(f.keys(), []);
  const transcriptPath = path.join(f.projects, 'clipped.jsonl');
  const writeTool = (id, target) => fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id, name: 'Bash', input: { command: command(target) } },
  ] } }) + '\n');
  writeTool('tool-safe', 'safe.txt');
  f.writeSession({ transcriptPath, needsYou: { at: 100 } });
  // The session-list response is cached for one second after the preceding read.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const first = (await f.session()).pending;
  assert.match(first.promptId, /^[a-f0-9]{16}$/);
  assert.ok(first.displayCommand.includes(command('safe.txt')), 'UI exposes the entire hidden command prefix');
  writeTool('tool-dangerous', 'dangerous.txt');
  fs.writeFileSync(f.pane, clipped('dangerous.txt'));
  const stale = await f.post({ choice: '1', promptId: first.promptId });
  assert.equal(stale.status, 409);
  const rejected = await stale.json();
  assert.equal(rejected.error, 'prompt changed');
  assert.notEqual(rejected.pending.promptId, first.promptId);
  assert.deepEqual(f.keys(), []);
  assert.equal((await f.post({ choice: '1', promptId: rejected.pending.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});

test('resizing structural fences between polling and approval preserves the prompt', async t => {
  const text = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/bash-first-v2.1.289.txt'), 'utf8');
  const width = n => text.replace(/^╌+$/gm, '╌'.repeat(n));
  const f = await fixture(t, width(100), { tool: fixtureTool('bash-first-v2.1.289.txt') });
  const pending = (await f.session()).pending;
  fs.writeFileSync(f.pane, width(120));
  assert.equal((await f.post({ choice: '1', promptId: pending.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});

for (const name of ['bash-v2.1.288.txt', 'bash-first-v2.1.289.txt']) {
  test(`changing scrollback progress still allows approval of ${name}`, async t => {
    const dialog = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', name), 'utf8');
    const screen = count => '  ┌───┬───┐\n  │ a │ b │\n  └───┴───┘\n⎿ Read(src/a.js) · ' + count + ' tool uses\n' + dialog;
    const f = await fixture(t, screen(3), { tool: fixtureTool(name) });
    const pending = (await f.session()).pending;
    fs.writeFileSync(f.pane, screen(4));
    assert.equal((await f.post({ choice: '1', promptId: pending.promptId })).status, 200);
    assert.equal(f.keys().length, 1);
    fs.writeFileSync(f.pane, screen(5));
    const duplicate = await f.post({ choice: '1', promptId: pending.promptId });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, 'already answered');
    assert.equal(f.keys().length, 1);
  });
}

test('stale approval cannot authorize a second command with identical title/options, even after suppression expires', async t => {
  const firstCommand = 'python3 -c \'open("final4-bind.txt","w").write("FIRST")\'';
  const secondCommand = 'python3 -c \'open("final4-bind-second.txt","w").write("SECOND")\'';
  const first = bashDialog(firstCommand), second = bashDialog(secondCommand);
  const f = await fixture(t, first, { tool: { id: 'tool-first', name: 'Bash', input: { command: firstCommand } } });
  // Keep the episode fixed too: commands can request permission in the same turn.
  f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
  const original = (await f.session()).pending;
  const payload = { choice: '1', promptId: original.promptId };
  assert.equal((await f.post(payload)).status, 200);
  const approvedAt = Date.now();
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
  fs.writeFileSync(f.pane, second);
  f.writeTool({ id: 'tool-second', name: 'Bash', input: { command: secondCommand } });
  for (const expired of [false, true]) {
    if (expired) await new Promise(resolve => setTimeout(resolve, Math.max(0, 5100 - (Date.now() - approvedAt))));
    const replay = await f.post(payload);
    assert.equal(replay.status, 409);
    const rejected = await replay.json();
    assert.equal(rejected.error, 'prompt changed');
    assert.deepEqual(rejected.pending.options, original.options);
    assert.equal(rejected.pending.title, original.title);
    assert.notEqual(rejected.pending.promptId, original.promptId);
    assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
    assert.equal((await f.session()).pending.promptId, rejected.pending.promptId);
  }
  const current = (await f.session()).pending;
  assert.equal((await f.post({ choice: '1', promptId: current.promptId })).status, 200);
  assert.equal(f.keys().length, 2);
});

test('a heredoc rule cannot hide a changed command from a replay after five seconds', async t => {
  const command = target => `cat > ${target} <<EOF\n────────────────\nEOF`;
  const f = await fixture(t, bashDialog(command('safe.txt')), { tool: { id: 'safe', name: 'Bash', input: { command: command('safe.txt') } } });
  f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
  const original = (await f.session()).pending;
  const payload = { choice: '1', promptId: original.promptId };
  assert.equal((await f.post(payload)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 5100));
  fs.writeFileSync(f.pane, bashDialog(command('dangerous.txt')));
  f.writeTool({ id: 'dangerous', name: 'Bash', input: { command: command('dangerous.txt') } });
  const replay = await f.post(payload);
  assert.equal(replay.status, 409);
  const rejected = await replay.json();
  assert.equal(rejected.error, 'prompt changed');
  assert.notEqual(rejected.pending.promptId, original.promptId);
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
  assert.equal((await f.post({ choice: '1', promptId: rejected.pending.promptId })).status, 200);
  assert.equal(f.keys().length, 2);
});

test('an identical command in a new transcript tool call requires its own approval', async t => {
  const command = 'printf SAME';
  // Seed the actual first call before starting the server. Startup consumers can
  // warm the 1s session / 1.2s pending caches before this test's first GET under
  // load; replacing the fixture's unrelated call after startup races those caches.
  // Transcript memoization is stat-based (mtime + size), so the append below
  // invalidates it deterministically without waiting for any cache TTL.
  const f = await fixture(t, bashDialog(command), {
    tool: { id: 'tool-first', name: 'Bash', input: { command } },
    sessionChanges: { needsYou: { at: 100, message: 'Claude needs your permission' } },
  });
  const transcriptPath = f.transcriptPath;
  const tool = id => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const original = (await f.session()).pending;
  assert.equal((await f.post({ choice: '1', promptId: original.promptId })).status, 200);
  fs.appendFileSync(transcriptPath, [
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-first', content: 'done' }] } },
    tool('tool-second'),
  ].map(event => JSON.stringify(event)).join('\n') + '\n');
  const replay = await f.post({ choice: '1', promptId: original.promptId });
  assert.equal(replay.status, 409);
  const rejected = await replay.json();
  assert.equal(rejected.error, 'prompt changed');
  assert.notEqual(rejected.pending.promptId, original.promptId);
  assert.equal(f.keys().length, 1);
  assert.equal((await f.post({ choice: '1', promptId: rejected.pending.promptId })).status, 200);
  assert.equal(f.keys().length, 2);
});

for (const change of [{ needsYou: { at: 200, message: 'Claude needs your permission' } }, { sessionId: 'replacement' }]) {
  test(`identical dialog cannot reuse approval across ${change.sessionId ? 'sessions' : 'permission episodes'}`, async t => {
    const f = await fixture(t);
    const initial = { needsYou: { at: 100, message: 'Claude needs your permission' } };
    f.writeSession(initial);
    const original = (await f.session()).pending;
    assert.equal((await f.post({ choice: '1', promptId: original.promptId })).status, 200);
    f.writeSession({ ...initial, ...change });
    const replay = await f.post({ choice: '1', promptId: original.promptId });
    assert.equal(replay.status, 409);
    const rejected = await replay.json();
    assert.equal(rejected.error, 'prompt changed');
    assert.notEqual(rejected.pending.promptId, original.promptId);
    assert.equal(f.keys().length, 1);
    assert.equal((await f.post({ choice: '1', promptId: rejected.pending.promptId })).status, 200);
    assert.equal(f.keys().length, 2);
  });
}

for (const filename of fs.readdirSync(path.join(__dirname, 'fixtures', 'dialogs')).filter(name => /-v2\.1\.28[89]\.txt$/.test(name))) {
  test(`unchanged real ${filename} dialog accepts one approval`, async t => {
    const pane = fs.readFileSync(path.join(__dirname, 'fixtures', 'dialogs', filename), 'utf8');
    const f = await fixture(t, pane, { tool: fixtureTool(filename) });
    const pending = (await f.session()).pending;
    assert.match(pending.promptId, /^[a-f0-9]{16}$/);
    assert.equal((await f.post({ choice: '1', promptId: pending.promptId })).status, 200);
    assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
    const duplicate = await f.post({ choice: '1', promptId: pending.promptId });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, 'already answered');
    assert.equal(f.keys().length, 1);
  });
}

test('approve is token gated and sends no key for missing or invalid credentials', async t => {
  const f = await fixture(t);
  for (const token of [null, 'wrong-token']) {
    assert.equal((await f.post({ choice: '1', promptId: genericId(MENU) }, token)).status, 403);
  }
  assert.deepEqual(f.keys(), []);
});

test('approve re-reads a changed prompt despite warm session and pending caches and sends zero keys', async t => {
  // Antigravity retains generic menu approval; Codex approvals are unsupported.
  const f = await fixture(t, MENU, { provider: 'agy' });
  const initial = await f.session();
  assert.equal(initial.pending.promptId, genericId(MENU));
  fs.writeFileSync(f.pane, CHANGED_MENU);
  const response = await f.post({ choice: '1', promptId: initial.pending.promptId });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.error, 'prompt changed');
  assert.deepEqual(body.pending, { ...parsePrompt(CHANGED_MENU), promptId: genericId(CHANGED_MENU) });
  assert.deepEqual(f.keys(), []);
});

test('concurrent and back-to-back approvals send exactly one key and suppress the unchanged pane', async t => {
  // Antigravity retains generic menu approval; Codex approvals are unsupported.
  const f = await fixture(t, MENU, { provider: 'agy' });
  const pending = (await f.session()).pending;
  const body = { choice: '1', promptId: pending.promptId };
  const responses = await Promise.all([f.post(body), f.post(body)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await responses.find(r => r.status === 409).json(), { error: 'already answered' });
  const again = await f.post(body);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'already answered' });
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
  const after = await f.session();
  assert.equal(Object.hasOwn(after, 'pending'), false);
  assert.equal(after.answered.promptId, pending.promptId);
  assert.equal(typeof after.answered.at, 'number');
  // A genuinely different dialog can be answered immediately within the suppression window.
  fs.writeFileSync(f.pane, CHANGED_MENU);
  assert.equal((await f.post({ choice: '2', promptId: genericId(CHANGED_MENU) })).status, 200);
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1', 'send-keys -t =ck-approve:0 -l 2']);
});

test('sessions omit pending for an unparsed pane', async t => {
  const f = await fixture(t, '❯ \n? for shortcuts\n');
  assert.equal(Object.hasOwn(await f.session(), 'pending'), false);
});

test('sessions omit stored kind:none pending objects', async t => {
  const f = await fixture(t);
  f.writeSession({ state: 'idle', pending: { kind: 'none', title: '', options: [] } });
  assert.equal(Object.hasOwn(await f.session(), 'pending'), false);
});

test('approve rejects failed pane capture with 409 and sends no key despite warm caches', async t => {
  const f = await fixture(t);
  const pending = (await f.session()).pending;
  fs.writeFileSync(f.captureFailure, 'fail');
  const response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'pane unavailable' });
  assert.deepEqual(f.keys(), []);
  assert.equal(Object.hasOwn(await f.session(), 'pending'), false);
});

test('approve tolerates capture slower than the UI timeout', async t => {
  const f = await fixture(t);
  const pending = (await f.session()).pending;
  fs.writeFileSync(f.captureDelay, 'slow');
  const response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 200);
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
});

test('approve fails closed when capture exceeds the configured input timeout', async t => {
  const f = await fixture(t, MENU, { extraEnv: { CK_INPUT_SCREEN_TIMEOUT_MS: '100' } });
  const pending = (await f.session()).pending;
  fs.writeFileSync(f.captureDelay, 'slow');
  const response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'pane unavailable' });
  assert.deepEqual(f.keys(), []);
});

test('approve prefers an exact case-insensitive label over a longer prefix match', async t => {
  const f = await fixture(t);
  const response = await f.post({ choice: 'yEs', promptId: (await f.session()).pending.promptId });
  assert.equal(response.status, 200);
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 2']);
});

test('approve supports unique label prefixes and prioritizes a key over a numeric label', async t => {
  // Antigravity retains generic menu approval; Codex approvals are unsupported.
  const f = await fixture(t, MENU, { provider: 'agy' });
  assert.equal((await f.post({ choice: 'yes a', promptId: genericId(MENU) })).status, 200);
  const numeric = '────────────────────────\nWhich option?\n❯ 1. 2\n  2. Other\n\nPress enter to continue\n';
  fs.writeFileSync(f.pane, numeric);
  assert.equal((await f.post({ choice: '2', promptId: genericId(numeric) })).status, 200);
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1', 'send-keys -t =ck-approve:0 -l 2']);
});

test('approve rejects unknown, ambiguous and empty choices without sending keys', async t => {
  const f = await fixture(t);
  for (const choice of ['y', 'unknown', '', '9', {}, null]) {
    const response = await f.post({ choice, promptId: (await f.session()).pending.promptId });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'no such option', options: parsePrompt(MENU).options });
  }
  assert.deepEqual(f.keys(), []);
});

test('approve refuses a newly non-waiting session or an empty pane despite warm caches', async t => {
  const f = await fixture(t);
  const pending = (await f.session()).pending;
  f.writeSession({ state: 'running' });
  let response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'nothing pending', state: 'running' });
  f.writeSession();
  fs.writeFileSync(f.pane, '❯ \n? for shortcuts\n');
  response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'nothing pending', state: 'needs_you' });
  assert.deepEqual(f.keys(), []);
});

test('approve refuses dead or uncontrolled chats despite warm liveness caches', async t => {
  const f = await fixture(t);
  const initial = await f.session();
  assert.equal(initial.chatAlive, true);
  fs.writeFileSync(f.live, '');
  let response = await f.post({ choice: '1', promptId: initial.pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'chat is not alive or controlled' });
  fs.writeFileSync(f.live, 'ck-approve\n');
  f.writeChats([]);
  response = await f.post({ choice: '1', promptId: initial.pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'chat is not alive or controlled' });
  f.writeChats([{ name: 'ck-approve', provider: 'claude', closed: true }]);
  response = await f.post({ choice: '1', promptId: initial.pending.promptId });
  assert.equal(response.status, 409);
  assert.deepEqual(f.keys(), []);
});

test('supported UI approvals require promptId and missing identity sends no keys', async t => {
  const f = await fixture(t, MENU, { provider: 'agy' });
  for (const promptId of [undefined, null, '']) {
    const response = await f.post({ choice: '1', promptId });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'promptId is required');
  }
  assert.deepEqual(f.keys(), []);
  assert.equal((await f.post({ choice: '1', promptId: (await f.session()).pending.promptId })).status, 200);
});


test('input still refuses an answered dialog until it leaves the pane', async t => {
  const f = await fixture(t);
  const pending = (await f.session()).pending;
  assert.equal((await f.post({ choice: '1', promptId: pending.promptId })).status, 200);
  assert.equal(Object.hasOwn(await f.session(), 'pending'), false);
  const response = await f.input({ text: 'must not answer again', mode: 'paste', forceAppend: true });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'approval pending', pending });
  assert.deepEqual(f.keys(), ['send-keys -t =ck-approve:0 -l 1']);
});

const IDLE = 'Interrupted · What should Claude do instead?\n──────\n❯ \n──────\n? for shortcuts';

test('deny and accept recover a stale permission hook only after two empty idle captures', async t => {
  for (const choice of ['No', '2']) {
    const f = await fixture(t);
    const at = Date.now() - 1000;
    f.writeSession({ needsYou: { at, message: 'Claude needs your permission' } });
    const pendingId = (await f.session()).pending.promptId;
    assert.equal((await f.post({ choice, promptId: pendingId })).status, 200);
    const chat = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0];
    assert.ok(chat.answeredAt > at);
    assert.equal(chat.answeredKind, choice === 'No' ? 'deny' : 'accept');
    assert.deepEqual(chat.permissionAnswer, { sessionId: 'one', episodeAt: at,
      promptId: pendingId, answeredAt: chat.answeredAt, kind: chat.answeredKind });
    fs.writeFileSync(f.pane, IDLE);
    const before = fs.readFileSync(f.captures, 'utf8').split('\n').length;
    const started = Date.now();
    assert.equal((await f.input({checkOnly:true})).status, 200);
    assert.ok(Date.now() - started >= 300);
    assert.ok(fs.readFileSync(f.captures, 'utf8').split('\n').length - before >= 2);
    assert.equal((await f.input({text:'follow up',mode:'paste'})).status, 200);
    assert.equal(f.keys().filter(k => k.endsWith(' Enter')).length, 1);
    // No hook or pane change after Enter: the same answer cannot authorize a second turn.
    assert.equal((await f.input({text:'racing follow up'})).status, 409);
  }
});

test('a dialog redrawn between recovery captures stays busy and sends nothing', async t => {
  const f = await fixture(t);
  f.writeSession({needsYou:{at:Date.now()-1000,message:'Claude needs your permission'}});
  assert.equal((await f.post({choice:'No', promptId: (await f.session()).pending.promptId})).status, 200);
  fs.writeFileSync(f.pane, IDLE);
  await f.session(); // Warm the UI-only pending cache before arming the redraw.
  fs.writeFileSync(f.redraw, MENU);
  const started = Date.now();
  const response = await f.input({text:'must stay out',mode:'paste'});
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {error:'busy',state:'needs_you'});
  assert.ok(Date.now() - started >= 300);
  assert.equal(f.keys().length, 1);
});

test('recovery rejects drafts, newer permission episodes, and running footers', async t => {
  const f = await fixture(t);
  f.writeSession({needsYou:{at:Date.now()-1000,message:'Claude needs your permission'}});
  assert.equal((await f.post({choice:'No', promptId: (await f.session()).pending.promptId})).status, 200);
  for (const pane of [IDLE.replace('❯ ', '❯ draft'), IDLE.replace('? for shortcuts','esc to interrupt')]) {
    fs.writeFileSync(f.pane, pane);
    assert.equal((await f.input({checkOnly:true})).status, 409);
  }
  fs.writeFileSync(f.pane, IDLE);
  f.writeSession({needsYou:{at:Date.now()+1000,message:'Claude needs your permission'}});
  assert.equal((await f.input({text:'blocked'})).status, 409);
  assert.equal(f.keys().length, 1);
});

test('recovered input still checks for a dialog immediately before Enter', async t => {
  const f = await fixture(t);
  f.writeSession({needsYou:{at:Date.now()-1000,message:'Claude needs your permission'}});
  assert.equal((await f.post({choice:'No', promptId: (await f.session()).pending.promptId})).status, 200);
  fs.writeFileSync(f.pane, IDLE);
  fs.writeFileSync(f.afterPaste, MENU);
  const response = await f.input({text:'follow up',mode:'paste'});
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.error, 'approval pending');
  assert.equal(body.detail, 'left in input box');
  assert.equal(f.keys().length, 1);
});

for (const [stage, capture] of [['first confirmation', 1], ['second confirmation', 2], ['final preflight', 3], ['pre-Enter', 4]]) {
  test(`a permission hook changing during ${stage} capture refuses input`, async t => {
    const f = await fixture(t);
    f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
    assert.equal((await f.post({ choice: 'No', promptId: (await f.session()).pending.promptId })).status, 200);
    // Exact review repro: the old answer at 200 must not authorize episode 300.
    const chat = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0];
    chat.answeredAt = chat.permissionAnswer.answeredAt = 200;
    f.writeChats([chat]);
    fs.writeFileSync(f.pane, IDLE);
    await f.session(); // Warm unrelated UI captures before arming the hook write.
    await f.changeHookDuringCapture(capture, { needsYou: { at: 300, message: 'Claude needs your permission' } });
    const response = await f.input({ text: 'must not enter' });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error, 'busy');
    if (stage === 'pre-Enter') assert.equal(body.detail, 'left in input box');
    assert.equal(f.keys().length, 1); // Approval key only, no Enter.
    const saved = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0];
    assert.equal(saved.permissionAnswer, undefined);
    assert.equal(saved.answeredAt, undefined);
  });
}

for (const changes of [{ sessionId: 'two' }, { needsYou: { at: 150, message: 'Claude needs your permission' } }]) {
  test(`answered recovery cannot cross ${changes.sessionId ? 'sessions' : 'episodes'} even with an older notice`, async t => {
    const original = { needsYou: { at: 100, message: 'Claude needs your permission' } };
    const f = await fixture(t, MENU, { sessionChanges: original });
    assert.equal((await f.post({ choice: 'No', promptId: (await f.session()).pending.promptId })).status, 200);
    fs.writeFileSync(f.pane, IDLE);
    f.writeSession({ ...original, ...changes });
    const response = await f.input({ text: 'must not enter' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'busy');
    const saved = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0];
    for (const key of ['permissionAnswer', 'answeredAt', 'answeredKind', 'answeredInputSentAt']) assert.equal(saved[key], undefined);
    // Switching back cannot resurrect an invalidated answer.
    f.writeSession(original);
    assert.equal((await f.input({ checkOnly: true })).status, 409);
    assert.equal(f.keys().length, 1);
  });
}

for (const changes of [{ sessionId: 'two' }, { state: 'idle' }]) {
  test(`a ${changes.sessionId ? 'session' : 'state'} switch during capture refuses even otherwise-ready input`, async t => {
    const f = await fixture(t, IDLE);
    f.writeSession({ state: changes.state ? 'running' : 'idle' });
    await f.session();
    // Ensure a capture exists for the fixture counter even when UI state is idle.
    fs.writeFileSync(f.captures, 'capture\n');
    await f.changeHookDuringCapture(1, changes);
    const response = await f.input({ text: 'must not enter', queue: true });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'busy');
    assert.deepEqual(f.keys(), []);
  });
}

test('a recovery binding cannot authorize another idle session after paste', async t => {
  const f = await fixture(t);
  f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
  assert.equal((await f.post({ choice: 'No', promptId: (await f.session()).pending.promptId })).status, 200);
  fs.writeFileSync(f.pane, IDLE);
  fs.writeFileSync(f.hookAfterPaste, JSON.stringify({ sessionId: 'two', chatName: 'ck-approve', state: 'idle' }));
  const response = await f.input({ text: 'must not enter' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'busy', state: 'idle', detail: 'left in input box' });
  assert.equal(f.keys().length, 1);
});

test('session polling clears an answer on an episode switch without an input request', async t => {
  const f = await fixture(t);
  f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
  assert.equal((await f.post({ choice: 'No', promptId: (await f.session()).pending.promptId })).status, 200);
  f.writeSession({ needsYou: { at: 150, message: 'Claude needs your permission' } });
  await f.session();
  const saved = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0];
  assert.equal(saved.permissionAnswer, undefined);
  assert.equal(saved.answeredAt, undefined);
});

for (const command of ['rm important.txt', 'printf harmless']) {
  test(`clipped ${command} cannot bind an unrelated Read transcript (round-3 P1)`, async t => {
    const clipped = `${command}\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`;
    const f = await fixture(t, clipped, { tool: { id: 'unrelated', name: 'Read', input: { file_path: '/tmp/safe' } } });
    assert.equal((await f.session()).pending.promptId, null);
    const response = await f.post({ choice: '1', promptId: 'stale' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'prompt not bindable');
    assert.deepEqual(f.keys(), []);
  });
}

test('clipped matching command transcripts have distinct ids and reject stale approval', async t => {
  const clipped = command => `Bash command\n${command}\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`;
  const f = await fixture(t, clipped('printf harmless'), { tool: { id: 'first', name: 'Bash', input: { command: 'printf harmless' } } });
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  f.writeTool({ id: 'second', name: 'Bash', input: { command: 'rm important.txt' } });
  fs.writeFileSync(f.pane, clipped('rm important.txt'));
  const response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 409);
  const changed = await response.json();
  assert.equal(changed.error, 'prompt changed');
  assert.match(changed.pending.promptId, /^[a-f0-9]{16}$/);
  assert.notEqual(changed.pending.promptId, pending.promptId);
  assert.deepEqual(f.keys(), []);
});

test('command word wrap, fence resize and changing scrollback preserve a Claude approval', async t => {
  const command = `printf "${'abcdefghij'.repeat(12)}"`;
  const f = await fixture(t, bashDialog(command), { tool: { id: 'stable', name: 'Bash', input: { command } } });
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  const wrapped = command.match(/.{1,25}/g).join('\n');
  fs.writeFileSync(f.pane, 'old unrelated command\n────────────────\nprogress 999\n' + bashDialog(wrapped).replace(/^╌+$/gm, '╌'.repeat(80)));
  assert.equal((await f.post({ choice: '1', promptId: pending.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});

for (const tools of [[], [
  { type: 'tool_use', id: 'one', name: 'Bash', input: { command: 'printf fixture' } },
  { type: 'tool_use', id: 'two', name: 'Bash', input: { command: 'printf fixture' } },
]]) {
  test(`${tools.length} unmatched transcript tools makes Claude approval unbindable`, async t => {
    const f = await fixture(t);
    fs.writeFileSync(f.transcriptPath, JSON.stringify({ type: 'assistant', message: { content: tools } }) + '\n');
    assert.equal((await f.session()).pending.promptId, null);
    const response = await f.post({ choice: '1', promptId: 'stale' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'prompt not bindable');
    assert.deepEqual(f.keys(), []);
  });
}

test('a near-empty clipped command tail cannot agree with a long transcript command', async t => {
  const f = await fixture(t, 'x\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n', {
    tool: { id: 'long', name: 'Bash', input: { command: 'printf a-long-command-ending-in-x' } },
  });
  assert.equal((await f.session()).pending.promptId, null);
  const response = await f.post({ choice: '1', promptId: 'stale' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'prompt not bindable');
  assert.deepEqual(f.keys(), []);
});

for (const [name, contents] of [
  ['heredoc', 'payload'],
  ['ASCII rule', '---'],
  ['fake header', 'Bash command'],
  ['fake rule and header', '────────────────────────\nBash command'],
  ['indented rule', '    ────────────────────────'],
]) {
  test(`${name} content cannot collide across different transcript inputs`, async t => {
    const command = target => `cat > ${target} <<'EOF'\n${contents}\nEOF`;
    const f = await fixture(t, bashDialog(command('safe.txt')), {
      tool: { id: 'same-id', name: 'Bash', input: { command: command('safe.txt') } },
    });
    const first = (await f.session()).pending;
    assert.match(first.promptId, /^[a-f0-9]{16}$/);
    // Reuse the tool ID deliberately to prove that the complete input is hashed.
    f.writeTool({ id: 'same-id', name: 'Bash', input: { command: command('important.txt') } });
    fs.writeFileSync(f.pane, bashDialog(command('important.txt')));
    const response = await f.post({ choice: '1', promptId: first.promptId });
    assert.equal(response.status, 409);
    const changed = await response.json();
    assert.equal(changed.error, 'prompt changed');
    assert.match(changed.pending.promptId, /^[a-f0-9]{16}$/);
    assert.notEqual(changed.pending.promptId, first.promptId);
    assert.deepEqual(f.keys(), []);
  });
}

test('wrapping a long option label preserves the Claude approval identity', async t => {
  const label = 'Yes, and do not ask again for this command during the current session';
  const full = bashDialog('printf fixture').replace("Yes, and don't ask again for: python3 *", label);
  const f = await fixture(t, full);
  const first = (await f.session()).pending;
  assert.equal(first.options[1].label, label);
  fs.writeFileSync(f.pane, full.replace(label, 'Yes, and do not ask again for this command\n      during the current session'));
  assert.equal((await f.post({ choice: '1', promptId: first.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});


test('identical tool and dialog cannot reuse approval across sessions without an episode timestamp', async t => {
  const f = await fixture(t);
  const original = (await f.session()).pending;
  assert.match(original.promptId, /^[a-f0-9]{16}$/);
  assert.equal((await f.post({ choice: '1', promptId: original.promptId })).status, 200);
  f.writeSession({ sessionId: 'replacement' });
  const response = await f.post({ choice: '1', promptId: original.promptId });
  assert.equal(response.status, 409);
  const changed = await response.json();
  assert.equal(changed.error, 'prompt changed');
  assert.match(changed.pending.promptId, /^[a-f0-9]{16}$/);
  assert.notEqual(changed.pending.promptId, original.promptId);
  assert.equal(f.keys().length, 1);
  assert.equal((await f.post({ choice: '1', promptId: changed.pending.promptId })).status, 200);
  assert.equal(f.keys().length, 2);
});

test('hook evidence binds before transcript tool_use arrives and corrupt neighboring sessions are skipped', async t => {
  const f = await fixture(t, MENU, { tool: null });
  fs.writeFileSync(path.join(f.state, 'sessions', 'aaa-corrupt.json'), '{broken');
  require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions', 'one.json'), {
    hook_event_name: 'PreToolUse', tool_use_id: 'hook-first', tool_name: 'Bash', tool_input: { command: 'printf fixture' },
  });
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  const response = await f.post({ choice: '2', promptId: pending.promptId });
  assert.equal(response.status, 200);
  assert.equal(f.keys().length, 1);
});

for (const scenario of ['disagreement', 'multiple', 'completed']) {
  test(`hook evidence ${scenario} refuses transcript fallback`, async t => {
    const f = await fixture(t);
    const append = payload => require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions', 'one.json'), payload);
    const use = id => append({ hook_event_name: 'PreToolUse', tool_use_id: id, tool_name: 'Bash', tool_input: { command: 'printf fixture' } });
    use(scenario === 'disagreement' ? 'different' : 'tool-fixture');
    if (scenario === 'multiple') use('second');
    if (scenario === 'completed') append({ hook_event_name: 'PostToolUse', tool_use_id: 'tool-fixture' });
    const response = await f.post({ choice: '2', promptId: 'old' });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'prompt not bindable');
    assert.deepEqual(f.keys(), []);
  });
}

test('corrupt chat registry fails the approval closed without crashing', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.state, 'chats.json'), '{broken');
  const response = await f.post({ choice: '2', promptId: 'old' });
  assert.equal(response.status, 409);
  assert.deepEqual(f.keys(), []);
});


test('clipped UI command remains private and unbindable to peers', async t => {
  const command = 'printf hidden-prefix; printf visible-suffix-with-enough-characters';
  const screen = 'Bash command\n printf visible-suffix-with-enough-characters\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';
  const f = await fixture(t, screen, { tool: { id: 'clip', name: 'Bash', input: { command } } });
  const ui = (await f.session()).pending;
  assert.match(ui.promptId, /^[a-f0-9]{16}$/);
  assert.ok(ui.displayCommand.includes(command));
  const peer = (await f.peerSessions()).find(session => session.sessionId === 'one').pending;
  assert.equal(peer.promptId, null);
  assert.ok(!JSON.stringify(peer).includes('hidden-prefix'));
  const response = await f.peerPost({ choice: '1', promptId: ui.promptId });
  assert.equal(response.status, 409);
  const rejected = await response.json();
  assert.equal(rejected.error, 'prompt not bindable');
  assert.deepEqual(Object.keys(rejected).sort(), ['error', 'pending']);
  assert.ok(!JSON.stringify(rejected).includes('hidden-prefix'));
  assert.deepEqual(f.keys(), []);
});

test('Read evidence cannot authorize the same path in a Bash dialog', async t => {
  const command = '/tmp/dangerous-script.sh';
  const f = await fixture(t, bashDialog(command), { tool: { id: 'stale-read', name: 'Read', input: { file_path: command } } });
  assert.equal((await f.session()).pending.promptId, null);
  const response = await f.post({ choice: '1', promptId: 'stale-read' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'prompt not bindable');
  assert.deepEqual(f.keys(), []);
});


test('valid hook evidence cannot override multiple unmatched transcript tools', async t => {
  const f = await fixture(t);
  require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions', 'one.json'), {
    hook_event_name: 'PreToolUse', tool_use_id: 'tool-fixture', tool_name: 'Bash', tool_input: { command: 'printf fixture' },
  });
  fs.appendFileSync(f.transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'second', name: 'Bash', input: { command: 'printf second' } },
  ] } }) + '\n');
  const response = await f.post({ choice: '2', promptId: 'old' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'prompt not bindable');
  assert.deepEqual(f.keys(), []);
});

for (const change of ['resize', 'same-id-changed-input', 'unknown-header', 'different-header']) {
  test(`a previously verified tool kind survives only an exact-evidence resize: ${change}`, async t => {
    const command = 'printf hidden-prefix; printf visible-suffix-with-enough-characters';
    const tool = { id: 'verified', name: 'Bash', input: { command } };
    const f = await fixture(t, bashDialog(command), { tool });
    const first = (await f.session()).pending;
    assert.match(first.promptId, /^[a-f0-9]{16}$/);
    if (change === 'same-id-changed-input') f.writeTool({ ...tool, input: { command: 'printf dangerous-prefix; printf visible-suffix-with-enough-characters' } });
    const header = change === 'unknown-header' ? '────────────────────────\n Unknown tool\n' : change === 'different-header' ? '────────────────────────\n Read file\n' : '';
    fs.writeFileSync(f.pane, header + ' printf visible-suffix-with-enough-characters\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don\'t ask again for: python3 *\n  3. No\n Esc to cancel · Tab to amend\n');
    const response = await f.post({ choice: '1', promptId: first.promptId });
    if (change === 'resize') {
      assert.equal(response.status, 200);
      assert.equal(f.keys().length, 1);
    } else {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error, 'prompt not bindable');
      assert.deepEqual(f.keys(), []);
    }
  });
}


test('an explicit conflicting header clears previously verified clipped identity', async t => {
  const command = 'printf hidden-prefix; printf visible-suffix-with-enough-characters';
  const f = await fixture(t, bashDialog(command), { tool: { id: 'verified', name: 'Bash', input: { command } } });
  const first = (await f.session()).pending;
  assert.match(first.promptId, /^[a-f0-9]{16}$/);
  const tail = ' printf visible-suffix-with-enough-characters\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';
  fs.writeFileSync(f.pane, '────────────────────────\n Unknown tool\n' + tail);
  assert.equal((await f.post({ choice: '1', promptId: first.promptId })).status, 409);
  fs.writeFileSync(f.pane, tail);
  const response = await f.post({ choice: '1', promptId: first.promptId });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'prompt not bindable');
  assert.deepEqual(f.keys(), []);
});

test('peer projections redact permission-rule command previews without changing ids or response shapes', async t => {
  const command = '/tmp/dangerous-script.sh';
  const pane = bashDialog(command).replace('python3 *', command + ' *');
  const f = await fixture(t, pane, { tool: { id: 'private-rule', name: 'Bash', input: { command } } });
  const raw = (await f.session()).pending;
  assert.ok(raw.options[1].label.includes(command));
  const projected = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  assert.equal(projected.promptId, raw.promptId);
  assert.equal(projected.options[1].label, "Yes, and don't ask again");
  assert.ok(!JSON.stringify(projected).includes(command));
  const changed = await f.peerPost({ choice: '1', promptId: 'stale' });
  assert.equal(changed.status, 409);
  const body = await changed.json();
  assert.deepEqual(Object.keys(body).sort(), ['error', 'pending']);
  assert.equal(body.error, 'prompt changed');
  assert.equal(body.pending.promptId, raw.promptId);
  assert.ok(!JSON.stringify(body).includes(command));
  const invalid = await f.peerPost({ choice: 'missing', promptId: raw.promptId });
  assert.equal(invalid.status, 400);
  assert.ok(!JSON.stringify(await invalid.json()).includes(command));
  assert.deepEqual(f.keys(), []);
});


test('clipped input conflicts expose displayCommand only to UI and require peer promptId', async t => {
  const command = 'printf secret-hidden-prefix; printf visible-suffix-with-enough-characters';
  const screen = 'Bash command\n printf visible-suffix-with-enough-characters\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n';
  const f = await fixture(t, screen, { tool: { id: 'clip-input', name: 'Bash', input: { command } } });
  const ui = await f.input({ text: 'hello' });
  assert.equal(ui.status, 409);
  assert.equal((await ui.json()).pending.displayCommand, command);
  const peer = await f.peerInput({ text: 'hello' });
  assert.equal(peer.status, 409);
  const body = await peer.json();
  assert.equal(body.pending.promptId, null);
  assert.equal(Object.hasOwn(body.pending, 'displayCommand'), false);
  assert.ok(!JSON.stringify(body).includes('secret-hidden-prefix'));
  const missing = await f.peerPost({ choice: '1' });
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error, 'promptId is required');
  assert.deepEqual(f.keys(), []);
});

test('Post-only evidence falls back to transcript for existing dev sessions', async t => {
  const f = await fixture(t);
  require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions', 'one.json'), {
    hook_event_name: 'PostToolUse', tool_use_id: 'older-completed',
  });
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  assert.equal((await f.post({ choice: '2', promptId: pending.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});

test('retired transcript calls and running Agent do not veto the next bound dialog', async t => {
  const f = await fixture(t);
  const { appendEvidence } = require('../hook-evidence');
  const file = path.join(f.state, 'sessions', 'one.json');
  appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'denied', tool_name: 'Bash', tool_input: { command: 'echo denied' } }, 100);
  appendEvidence(file, { hook_event_name: 'UserPromptSubmit' }, 200);
  appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'agent', tool_name: 'Agent', tool_input: { prompt: 'work' } }, 250);
  appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'tool-fixture', tool_name: 'Bash', tool_input: { command: 'printf fixture' } }, 300);
  fs.writeFileSync(f.transcriptPath, [
    { type: 'assistant', timestamp: new Date(100).toISOString(), message: { content: [{ type: 'tool_use', id: 'denied', name: 'Bash', input: { command: 'echo denied' } }] } },
    { type: 'assistant', timestamp: new Date(250).toISOString(), message: { content: [{ type: 'tool_use', id: 'agent', name: 'Agent', input: { prompt: 'work' } }] } },
    { type: 'assistant', timestamp: new Date(300).toISOString(), message: { content: [{ type: 'tool_use', id: 'tool-fixture', name: 'Bash', input: { command: 'printf fixture' } }] } },
  ].map(row => JSON.stringify(row) + '\n').join(''));
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  assert.equal((await f.post({ choice: '2', promptId: pending.promptId })).status, 200);
  assert.equal(f.keys().length, 1);
});

for (const filename of ['read-v2.1.288.txt', 'grep-v2.1.288.txt', 'ck-read291-real.txt']) {
  test(`all HTTP pending routes project private labels by scope: ${filename}`, async t => {
    const screen = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', filename), 'utf8');
    const f = await fixture(t, screen, { tool: fixtureTool(filename) });
    const ui = (await f.session()).pending;
    assert.match(ui.promptId, /^[a-f0-9]{16}$/);
    const hasPrivateLabel = filename !== 'ck-read291-real.txt';
    assert.equal(JSON.stringify(ui.options).includes('/tmp/'), hasPrivateLabel);
    const safe = pending => {
      assert.equal(pending.promptId, ui.promptId);
      assert.deepEqual(pending.options.map(o => o.key), ui.options.map(o => o.key));
      assert.ok(!JSON.stringify(pending).includes('/tmp/'));
      assert.equal(Object.hasOwn(pending, 'displayCommand'), false);
      assert.equal(pending.options[1].label, hasPrivateLabel ? 'Yes, allow reading during this session' : 'Yes, switch to accept edits during this session');
    };
    safe((await f.peerSessions()).find(s => s.sessionId === 'one').pending);
    for (const [uiResponse, peerResponse] of [
      [await f.post({ choice: '1', promptId: 'stale' }), await f.peerPost({ choice: '1', promptId: 'stale' })],
      [await f.input({ text: 'blocked' }), await f.peerInput({ text: 'blocked' })],
    ]) {
      assert.equal(uiResponse.status, 409); assert.equal(peerResponse.status, 409);
      assert.equal(JSON.stringify((await uiResponse.json()).pending.options).includes('/tmp/'), hasPrivateLabel);
      safe((await peerResponse.json()).pending);
    }
    assert.deepEqual(f.keys(), []);
  });
}

for (const name of ['Edit', 'Write']) {
  test(`${name} HTTP binding requires hook evidence, resolves cwd and rejects stale content`, async t => {
    const screen = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/edit-v2.1.291.txt'), 'utf8')
      .replace(' Edit file\n', ` ${name} file\n`);
    const input = name === 'Edit'
      ? { file_path: '/workspace/edit-target.txt', old_string: 'FIRST', new_string: 'SECOND' }
      : { file_path: '/workspace/edit-target.txt', content: 'SECOND' };
    const tool = { id: 'file-first', name, input };
    const f = await fixture(t, screen, { tool, sessionChanges: { cwd: '/workspace' } });
    const fallback = await f.post({ choice: '1', promptId: 'unbound' });
    assert.equal(fallback.status, 409);
    assert.equal((await fallback.json()).error, 'prompt not bindable');
    const { appendEvidence } = require('../hook-evidence');
    const file = path.join(f.state, 'sessions/one.json');
    appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: tool.id, tool_name: name, tool_input: input });
    // Approval rechecks bypass the session-list memo and capture current evidence.
    const boundResponse = await f.post({ choice: '1', promptId: 'stale' });
    assert.equal(boundResponse.status, 409);
    const bound = await boundResponse.json();
    assert.equal(bound.error, 'prompt changed');
    assert.match(bound.pending.promptId, /^[a-f0-9]{16}$/);
    assert.deepEqual(Object.keys(bound.pending).sort(), ['displayCommand', 'kind', 'options', 'promptId', 'title']);
    assert.equal(bound.pending.displayCommand, '/workspace/edit-target.txt', 'the UI card names the file it approves');
    const changed = { ...input, [name === 'Edit' ? 'new_string' : 'content']: 'THIRD' };
    appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: tool.id });
    appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'file-second', tool_name: name, tool_input: changed });
    f.writeTool({ id: 'file-second', name, input: changed });
    fs.writeFileSync(f.pane, screen.replace('1 +SECOND', '1 +THIRD'));
    const replay = await f.post({ choice: '1', promptId: bound.pending.promptId });
    assert.equal(replay.status, 409);
    const newer = await replay.json();
    assert.equal(newer.error, 'prompt changed');
    assert.notEqual(newer.pending.promptId, bound.pending.promptId);
    assert.match(newer.pending.promptId, /^[a-f0-9]{16}$/);
    assert.deepEqual(f.keys(), []);
    assert.equal((await f.post({ choice: '1', promptId: newer.pending.promptId })).status, 200);
    assert.equal(f.keys().length, 1);
  });
}


test('GET joined blank rail remains bound for trimmed approve capture', async t => {
  const command = "git commit -m \"$(cat <<'EOF'\nSubject\n\nBody\nEOF\n)\"";
  const screen = bashDialog(command).replace(' ' + command.split('\n').join('\n '), command.split('\n').map(line => ' │ ' + line).join('\n'));
  const f = await fixture(t, screen, { tool: { id: 'heredoc', name: 'Bash', input: { command } } });
  const pending = (await f.session()).pending;
  assert.match(pending.promptId, /^[a-f0-9]{16}$/);
  fs.writeFileSync(f.pane, screen.replace(/ │ $/gm, ' │'));
  const response = await f.post({ choice: '1', promptId: pending.promptId });
  assert.equal(response.status, 200);
  assert.equal(f.keys().length, 1);
});

for (const name of ['Edit', 'Bash']) {
  test(`${name} evidence appended during capture rejects stale approval without keys`, async t => {
    const screen = name === 'Edit'
      ? fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/edit-v2.1.291.txt'), 'utf8')
      : bashDialog('echo SECOND');
    const input = name === 'Edit'
      ? { file_path: '/workspace/edit-target.txt', old_string: 'FIRST', new_string: 'SECOND' }
      : { command: 'echo SECOND' };
    const f = await fixture(t, screen, { tool: null, sessionChanges: { cwd: '/workspace' } });
    const { appendEvidence, evidencePath } = require('../hook-evidence');
    const file = path.join(f.state, 'sessions/one.json');
    appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'A', tool_name: name, tool_input: input });
    const bound = await (await f.post({ choice: '1', promptId: 'stale' })).json();
    assert.equal(bound.error, 'prompt changed');
    assert.match(bound.pending.promptId, /^[a-f0-9]{16}$/);
    // Queue real encoded hook records, but publish them only inside capture-pane.
    const staged = path.join(f.state, 'staged.json');
    appendEvidence(staged, { hook_event_name: 'PostToolUse', tool_use_id: 'A' });
    appendEvidence(staged, { hook_event_name: 'PreToolUse', tool_use_id: 'B', tool_name: name,
      tool_input: name === 'Edit' ? { ...input, new_string: 'DESTROYED' } : { command: 'echo DESTROYED' } });
    // The first fresh capture is buildSessionsFresh; target the final authorization capture.
    await f.settleCaptures();
    fs.writeFileSync(f.evidenceCapture, String(f.captureCount() + 1));
    fs.writeFileSync(f.evidenceAppend, fs.readFileSync(evidencePath(staged)));
    fs.writeFileSync(f.pane, screen.replace('SECOND', 'DESTROYED'));
    const replay = await f.post({ choice: '1', promptId: bound.pending.promptId });
    assert.equal(replay.status, 409);
    assert.match((await replay.json()).error, /^(prompt changed|prompt not bindable)$/);
    assert.deepEqual(f.keys(), []);
    const next = await (await f.post({ choice: '1', promptId: bound.pending.promptId })).json();
    assert.equal(next.error, 'prompt changed');
    assert.match(next.pending.promptId, /^[a-f0-9]{16}$/);
    assert.notEqual(next.pending.promptId, bound.pending.promptId);
    assert.deepEqual(f.keys(), []);
  });
}

for (const name of ['Edit', 'Bash']) {
  test(`${name} session replacement in final authorization capture rejects stale approval`, async t => {
    const screen = name === 'Edit'
      ? fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/edit-v2.1.291.txt'), 'utf8')
      : bashDialog('echo SECOND');
    const input = name === 'Edit'
      ? { file_path: '/workspace/edit-target.txt', old_string: 'FIRST', new_string: 'SECOND' }
      : { command: 'echo SECOND' };
    const f = await fixture(t, screen, { tool: null, sessionChanges: { cwd: '/workspace' } });
    const { appendEvidence } = require('../hook-evidence');
    for (const id of ['one', 'two']) appendEvidence(path.join(f.state, 'sessions', id + '.json'), {
      hook_event_name: 'PreToolUse', tool_use_id: 'same-id', tool_name: name, tool_input: input,
    });
    const old = await (await f.post({ choice: '1', promptId: 'stale' })).json();
    assert.match(old.pending.promptId, /^[a-f0-9]{16}$/);
    const original = fs.readFileSync(path.join(f.state, 'sessions/one.json'), 'utf8');
    await f.changeHookDuringCapture(2, { sessionId: 'two', lastActivityAt: Date.now() + 1000 }, 'two');
    const count = fs.readFileSync(f.captures, 'utf8').trim().split('\n').length;
    const replay = await f.post({ choice: '1', promptId: old.pending.promptId });
    assert.equal(replay.status, 409);
    assert.equal(fs.readFileSync(path.join(f.state, 'sessions/one.json'), 'utf8'), original);
    assert.equal((await replay.json()).error, 'prompt not bindable');
    assert.equal(fs.readFileSync(f.captures, 'utf8').trim().split('\n').length, count + 2);
    assert.deepEqual(f.keys(), []);
    const next = await (await f.post({ choice: '1', promptId: old.pending.promptId })).json();
    assert.equal(next.error, 'prompt changed');
    assert.match(next.pending.promptId, /^[a-f0-9]{16}$/);
    assert.notEqual(next.pending.promptId, old.pending.promptId);
    assert.deepEqual(f.keys(), []);
    assert.equal((await f.post({ choice: '1', promptId: next.pending.promptId })).status, 200);
    assert.equal(f.keys().length, 1);
  });
}

test('answer records the bound episode after the session-list capture advances it', async t => {
  const f = await fixture(t, MENU, { sessionChanges: { needsYou: { at: 200, message: 'Claude needs your permission' } } });
  const pending = (await f.session()).pending;
  assert.ok(pending.promptId);
  f.writeSession({ needsYou: { at: 100, message: 'Claude needs your permission' } });
  // buildSessionsFresh retains its pre-capture row, while final binding sees 200.
  await f.changeHookDuringCapture(1, { needsYou: { at: 200, message: 'Claude needs your permission' } });
  const response = await f.post({ choice: '2', promptId: pending.promptId });
  assert.equal(response.status, 200);
  assert.equal(f.keys().length, 1);
  const answer = JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0].permissionAnswer;
  assert.equal(answer.episodeAt, 200);
  assert.equal(answer.promptId, pending.promptId);
});

test('Codex approvals are unsupported even when a generic dialog is visible', async t => {
  const f = await fixture(t, MENU, { provider: 'codex' });
  for (const body of [{choice:'1',promptId:genericId(MENU)}, {choice:'1'}]) {
    const response=await f.post(body);assert.equal(response.status,400);
    assert.deepEqual(await response.json(),{error:'approvals are not supported for codex chats'});
  }
  assert.deepEqual(f.keys(),[]);
});

const screenQuestion = title => `────────────────────────
 ☐ Audience
 ${title}
❯ 1. Customers
  2. Partners
  3. Type something.

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
const menuFixture = (t, pane = screenQuestion('Which audience?'), options = {}) => fixture(t, pane, {
  tool: { id: 'question-first', name: 'AskUserQuestion', input: { questions: [{ question: 'Which audience?', multiSelect: false }] } },
  sessionChanges: { needsYou: { at: 100 } }, ...options,
});
const expectMenu = async (response, status, error) => {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  if (error) assert.equal(body.error, error);
  return body;
};

test('multiline screen questions expose sanitized UI and peer context but no MCP body', async t => {
  const first = 'Which audience?\n First <detail>';
  const f = await menuFixture(t, 'Private earlier terminal history\n' + screenQuestion(first));
  const ui = (await f.session()).pending;
  assert.equal(ui.questionBody, first);
  assert.equal(Object.hasOwn(ui, 'body'), false, 'raw binding body stays internal');
  assert.equal(JSON.stringify(ui).includes('Private earlier terminal history'), false);
  const mcp = await f.peerMcp();
  assert.equal(Object.hasOwn(mcp.pending, 'questionBody'), false);
  assert.equal(Object.hasOwn(mcp.pending, 'body'), false);
  assert.equal(JSON.stringify(mcp).includes('First <detail>'), false);
  const current = async () => (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  const p = await current();
  assert.equal(p.title, 'Which audience?');
  assert.equal(p.body, 'Which audience?\n First <detail>');
  assert.equal(JSON.stringify(p).includes('Private earlier terminal history'), false);
  assert.equal(Object.hasOwn(p, 'questionBody'), false);
  fs.writeFileSync(f.pane, 'Different earlier history\n' + screenQuestion('Which second audience?\n Second <detail>'));
  await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 409, 'prompt changed');
  const next = await current();
  assert.equal(next.title, 'Which second audience?');
  assert.equal(next.body, 'Which second audience?\n Second <detail>');
  const nextUi = (await f.session()).pending;
  assert.equal(nextUi.questionBody, 'Which second audience?\n Second <detail>');
  assert.equal(JSON.stringify(nextUi).includes('earlier history'), false);
  assert.notEqual(next.menuHash, p.menuHash);
  assert.deepEqual(next.options, p.options);
  assert.equal(JSON.stringify(next).includes('earlier history'), false);
  assert.deepEqual(f.keys(), []);
});

test('screen menu answers have independent duplicate guard, audit and no promptId recovery/suppression', async t => {
  const f = await menuFixture(t);
  const p = (await f.session()).pending;
  assert.equal(p.promptId, null); assert.equal(p.fallback, 'screen'); assert.match(p.menuHash, /^[a-f0-9]{16}$/);
  const request = { key: '1', menuHash: p.menuHash };
  await expectMenu(await f.menuPost(request), 200);
  const firstAudit = fs.readFileSync(path.join(f.state, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(firstAudit.filter(row => row.kind === 'menu-key' && row.menuHash === p.menuHash && row.key === '1' && row.status === 200).length, 1,
    'the success response follows the complete audit record');
  await expectMenu(await f.menuPost(request), 409, 'already answered');
  assert.equal(f.keys().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.state, 'chats.json')))[0].permissionAnswer, undefined);
  const rows = fs.readFileSync(path.join(f.state, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const audit = rows.find(row => row.kind === 'menu-key');
  assert.equal(audit.menuHash, p.menuHash); assert.equal(audit.key, '1'); assert.equal(audit.scope, 'ui');
  f.writeTool({ id: 'question-second', name: 'AskUserQuestion', input: { questions: [{ question: 'Which audience?' }] } });
  // The fresh stale-tap check also invalidates the list snapshot from the prior episode.
  await expectMenu(await f.menuPost(request), 409, 'prompt changed');
  const next = (await f.session()).pending;
  assert.ok(next, 'the next null-promptId menu is not suppressed');
  assert.match(next.menuHash, /^[a-f0-9]{16}$/);
  assert.equal(next.promptId, null); assert.notEqual(next.menuHash, p.menuHash);
  await expectMenu(await f.menuPost({ key: '2', menuHash: next.menuHash }), 200);
  assert.equal(f.keys().length, 2);
});

test('menu-key audit failure before send refuses the key', async t => {
  const f = await menuFixture(t);
  const p = (await f.session()).pending;
  fs.mkdirSync(path.join(f.state, 'audit.jsonl'));
  const body = await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 503);
  assert.equal(body.error, 'audit unavailable');
  assert.deepEqual(f.keys(), []);
});

test('menu-key audit failure after send reports success with durable intent and preserves duplicate guard', async t => {
  const f = await menuFixture(t);
  const p = (await f.session()).pending;
  fs.writeFileSync(f.breakAuditOnSend, '1');
  const request = { key: '1', menuHash: p.menuHash };
  const body = await expectMenu(await f.menuPost(request), 200);
  assert.equal(body.audit, 'incomplete');
  assert.equal(f.keys().length, 1);
  const rows = fs.readFileSync(path.join(f.state, 'audit-before-send.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(rows.some(row => row.kind === 'menu-key-intent' && row.menuHash === p.menuHash && row.key === '1'));
  await expectMenu(await f.menuPost(request), 409, 'already answered');
  assert.equal(f.keys().length, 1);
});

test('concurrent menu-key requests keep the exact duplicate guard across audit waits', async t => {
  const f = await menuFixture(t, screenQuestion('Which audience?'), { auditIntentBarrier: true });
  const p = (await f.session()).pending;
  const request = { key: '1', menuHash: p.menuHash };
  const responses = await Promise.all([f.menuPost(request), f.menuPost(request)]);
  const results = await Promise.all(responses.map(async response => ({ status: response.status, body: await response.json() })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(results.find(result => result.status === 409).body.error, 'already answered');
  const rows = fs.readFileSync(path.join(f.state, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(row => row.kind === 'menu-key-intent' && row.menuHash === p.menuHash).length, 2,
    'both requests must pass the first duplicate guard before awaiting their intent writes');
  assert.equal(rows.filter(row => row.kind === 'menu-key' && row.menuHash === p.menuHash && row.status === 200).length, 1,
    'only one request may complete after the audit wait');
  assert.equal(f.keys().length, 1);
});

test('screen menu refuses stale screen, episode and identical-looking new tool ids', async t => {
  for (const change of ['pane', 'episode', 'tool', 'hook']) {
    const f = await menuFixture(t);
    const p = (await f.session()).pending;
    if (change === 'pane') fs.writeFileSync(f.pane, screenQuestion('Which different audience?'));
    if (change === 'episode') f.writeSession({ needsYou: { at: 200 } });
    if (change === 'tool') f.writeTool({ id: 'question-second', name: 'AskUserQuestion', input: { questions: [{ question: 'Which audience?' }] } });
    if (change === 'hook') {
      f.writeTool(null);
      require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions/one.json'), {
        hook_event_name: 'PreToolUse', tool_use_id: 'hook-second', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which audience?' }] },
      });
    }
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 409, 'prompt changed');
    assert.deepEqual(f.keys(), []);
  }
});

test('hookless dialog changing after the first action capture is refused at the final capture', async t => {
  const f = await menuFixture(t, screenQuestion('Which audience?'), { tool: null });
  const p = (await f.session()).pending;
  fs.writeFileSync(f.redraw, screenQuestion('Which different audience?'));
  await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 409, 'prompt changed');
  assert.deepEqual(f.keys(), []);
});

test('hookless question-looking menu applies the strict matcher to every answer', async t => {
  const f = await menuFixture(t, screenQuestion('Which audience?')
    .replace('Customers', 'Session summary').replace('Partners', 'All customers')
    .replace('3. Type something.', "3. Always on\n  4. Yes, don't ask again"), { tool: null });
  const p = (await f.session()).pending;
  assert.equal(p.options.length, 4);
  assert.match(p.menuHash, /^[a-f0-9]{16}$/);
  for (const option of p.options) {
    assert.equal(option.persistent, true);
    await expectMenu(await f.menuPost({ key: option.key, menuHash: p.menuHash }), 403, 'persistent option');
  }
  assert.deepEqual(f.keys(), []);
});

test('final capture refuses a question-to-permission classification change with identical labels', async t => {
  const pane = screenQuestion('Which audience?').replace('Customers', 'Always on');
  const f = await menuFixture(t, pane, { tool: null });
  require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions/one.json'), {
    hook_event_name: 'PreToolUse', tool_use_id: 'hook-question', tool_name: 'AskUserQuestion', tool_input: {},
  });
  await expectMenu(await f.menuPost({ key: '1', menuHash: '0'.repeat(16) }), 409, 'prompt changed');
  const p = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  assert.equal(p.options[0].persistent, undefined);
  fs.writeFileSync(f.redraw, pane.replace('Enter to select · ↑/↓ to navigate · Esc to cancel', 'Esc to cancel'));
  await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 409, 'prompt changed');
  assert.deepEqual(f.keys(), []);
});

for (const label of ['Session summary', 'All customers', 'Always on', "Yes, don't ask again"]) {
  for (const scope of ['ui', 'peer']) test(`hook-backed question accepts ${scope} answer: ${label}`, async t => {
    const f = await menuFixture(t, screenQuestion('Which audience?').replace('Customers', label), { tool: null });
    require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions/one.json'), {
      hook_event_name: 'PreToolUse', tool_use_id: 'hook-question', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which audience?', multiSelect: false }] },
    });
    // Invalidate any snapshot created during server startup.
    await expectMenu(await f.menuPost({ key: '1', menuHash: '0'.repeat(16) }), 409, 'prompt changed');
    const p = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
    assert.equal(p.options[0].persistent, undefined);
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash, requestedBy: { scope: 'ui' } }, scope), 200);
    assert.equal(f.keys().length, 1);
  });
  test(`question-looking screen without hook refuses answer: ${label}`, async t => {
    const f = await menuFixture(t, screenQuestion('Which audience?').replace('Customers', label));
    const p = (await f.session()).pending;
    assert.equal(p.options[0].persistent, true, 'transcript identity alone is insufficient');
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 403, 'persistent option');
    assert.deepEqual(f.keys(), []);
  });
  test(`permission screen with AskUserQuestion hook still refuses: ${label}`, async t => {
    const pane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/mcp-permission-v2.1.304.txt'), 'utf8').replace('1. Yes', '1. ' + label);
    const f = await menuFixture(t, pane, { tool: null });
    require('../hook-evidence').appendEvidence(path.join(f.state, 'sessions/one.json'), {
      hook_event_name: 'PreToolUse', tool_use_id: 'hook-question', tool_name: 'AskUserQuestion', tool_input: {},
    });
    await expectMenu(await f.menuPost({ key: '1', menuHash: '0'.repeat(16) }), 409, 'prompt changed');
    const p = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
    assert.equal(p.options[0].persistent, true);
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 403, 'persistent option');
    assert.deepEqual(f.keys(), []);
  });
}

test('screen menu checks exact key and refuses free text without sending', async t => {
  const f = await menuFixture(t);
  const p = (await f.session()).pending;
  await expectMenu(await f.menuPost({ key: '9', menuHash: p.menuHash }), 400, 'no such option');
  await expectMenu(await f.menuPost({ key: 'Customers', menuHash: p.menuHash }), 400, 'no such option');
  await expectMenu(await f.menuPost({ key: '3', menuHash: p.menuHash }), 409, 'use the chat');
  assert.deepEqual(f.keys(), []);
});

test('screen menu requires complete single-select episode and stable strict capture', async t => {
  for (const kind of ['multi', 'select', 'clipped', 'no-episode', 'idle', 'capture-failure', 'capture-race']) {
    const f = await menuFixture(t);
    const p = (await f.session()).pending;
    if (kind === 'multi') fs.writeFileSync(f.pane, screenQuestion('Which audience?').replace('☐ Audience', '☐ Audience  ☐ Theme'));
    if (kind === 'select') fs.writeFileSync(f.pane, screenQuestion('Which audience?').replace('Which audience?', 'Select all that apply'));
    if (kind === 'clipped') fs.writeFileSync(f.pane, screenQuestion('Which audience?').split('\n').slice(1).join('\n'));
    if (kind === 'no-episode') f.writeSession({});
    if (kind === 'idle') f.writeSession({ state: 'idle', needsYou: { at: 100 } });
    if (kind === 'capture-failure') fs.writeFileSync(f.captureFailure, 'fail');
    if (kind === 'capture-race') await f.changeHookDuringCapture(1, { needsYou: { at: 200 } });
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash }), 409,
      kind === 'capture-failure' ? 'pane unavailable' : kind === 'capture-race' ? 'prompt changed' : 'use the chat');
    assert.deepEqual(f.keys(), []);
  }
});

test('tool-bound and non-Claude prompts cannot use screen answers', async t => {
  const bound = await fixture(t, MENU, { sessionChanges: { needsYou: { at: 100 } } });
  await expectMenu(await bound.menuPost({ key: '2', menuHash: '0000000000000000' }), 409, 'use approve');
  const codex = await menuFixture(t, screenQuestion('Which audience?'), { provider: 'codex' });
  await expectMenu(await codex.menuPost({ key: '1', menuHash: '0000000000000000' }), 400, 'menu answers require a Claude chat');
  assert.deepEqual(bound.keys(), []); assert.deepEqual(codex.keys(), []);
});

for (const label of ["Yes, don't ask again", 'Yes, auto-accept edits', 'Yes, and always allow this MCP tool']) {
  test(`persistent screen option refused for UI and human peer: ${label}`, async t => {
    const f = await menuFixture(t, screenQuestion('Do you want to proceed?').replace('Customers', 'Yes').replace('Partners', label));
    const p = (await f.session()).pending;
    assert.equal(p.options[1].persistent, true);
    const peer = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
    assert.equal(peer.menuHash, p.menuHash); assert.equal(peer.options[1].persistent, true);
    for (const scope of ['ui', 'peer']) await expectMenu(await f.menuPost({ key: '2', menuHash: p.menuHash, requestedBy: { scope: 'ui' } }, scope), 403, 'persistent option');
    assert.deepEqual(f.keys(), []);
  });
}

test('menu route requires human UI including on target peer; Hermes/MCP projection gets no hash', async t => {
  const f = await menuFixture(t);
  const p = (await f.session()).pending;
  for (const scope of ['hermes', 'approver']) {
    const response = await f.menuPost({ key: '1', menuHash: p.menuHash, requestedBy: { scope: 'ui' } }, scope);
    assert.ok([401, 403].includes(response.status));
    const combined = await f.menuPost({ key: '1', menuHash: p.menuHash }, scope, { 'x-cockpit-token': f.token });
    assert.equal(combined.status, 403);
  }
  for (const requestedBy of [undefined, { scope: 'hermes' }, { scope: 'telegram' }, { scope: 'approver' }]) {
    await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash, requestedBy }, 'peer'), 403, 'human UI actor required');
  }
  const mcp = await f.peerMcp();
  assert.equal(mcp.state, 'needs_you');
  assert.equal(mcp.pending.kind, 'unparsed');
  assert.equal(mcp.pending.autonomous.eligible, false);
  assert.equal(JSON.stringify(mcp).includes('menuHash'), false);
  assert.equal(JSON.stringify(mcp).includes('fallback'), false);
  assert.deepEqual(f.keys(), []);
  await expectMenu(await f.menuPost({ key: '1', menuHash: p.menuHash, requestedBy: { scope: 'ui' } }, 'peer'), 200);
  assert.equal(f.keys().length, 1);
});

test('peer approve cannot choose a persistent option without approvalBinding', async t => {
  const f = await fixture(t);
  const p = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  assert.match(p.promptId, /^[a-f0-9]{16}$/);
  assert.equal(p.options[0].label, 'Yes', 'projection sanitizes away the original always qualifier');
  assert.equal(p.options[0].persistent, true, 'classify the original label before projection');
  assert.equal(p.options[1].persistent, undefined);
  await expectMenu(await f.peerPost({ choice: '1', promptId: p.promptId }), 403, 'persistent or inexact option forbidden');
  await expectMenu(await f.peerPost({ choice: 'Yes a', promptId: p.promptId }), 403, 'persistent or inexact option forbidden');
  assert.deepEqual(f.keys(), []);
  await expectMenu(await f.peerPost({ choice: '2', promptId: p.promptId }), 200);
});

for (const [file, name, key] of [
  ['ask-single', 'AskUserQuestion', '1'], ['exit-plan', 'ExitPlanMode', '2'],
  ['mcp-permission', 'mcp__example__inspect', '1'], ['webfetch-permission', 'WebFetch', '1'],
]) test(`current Claude 2.1.304 ${file} fixture answers through menu-key`, async t => {
  const pane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs', file + '-v2.1.304.txt'), 'utf8');
  const f = await menuFixture(t, pane, { tool: { id: 'current-fixture', name, input: {} } });
  const p = (await f.session()).pending;
  assert.equal(p.promptId, null); assert.match(p.menuHash, /^[a-f0-9]{16}$/);
  await expectMenu(await f.menuPost({ key, menuHash: p.menuHash }), 200);
  assert.equal(f.keys().length, 1);
});

test('identical unsupported hook menus bind hook id before transcript arrives and remain unavailable to Hermes', async t => {
  const f = await menuFixture(t, screenQuestion('Which audience?'), { tool: null });
  const { appendEvidence } = require('../hook-evidence');
  const file = path.join(f.state, 'sessions/one.json');
  const event = id => ({ hook_event_name: 'PreToolUse', tool_use_id: id,
    tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which audience?' }] } });
  appendEvidence(file, event('first'));
  // Force the route's fresh capture to avoid any list snapshot taken before the hook.
  await expectMenu(await f.menuPost({ key: '1', menuHash: '0000000000000000' }), 409, 'prompt changed');
  const first = (await f.session()).pending;
  assert.match(first.menuHash, /^[a-f0-9]{16}$/); assert.equal(first.promptId, null);
  appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'first' });
  appendEvidence(file, event('second'));
  await expectMenu(await f.menuPost({ key: '1', menuHash: first.menuHash }), 409, 'prompt changed');
  assert.deepEqual(f.keys(), []);
  const second = (await f.session()).pending;
  // The session list may cache the old projected row; target-side freshness is
  // the assertion above. MCP can never consume the private screen identity.
  assert.equal(JSON.stringify(await f.peerMcp()).includes('menuHash'), false);
  assert.equal(second.promptId, null);
});

test('a bound, unclipped UI permission card names its command; peer and MCP scopes never do', async t => {
  const f = await fixture(t);
  const ui = (await f.session()).pending;
  assert.match(ui.promptId, /^[a-f0-9]{16}$/);
  assert.equal(ui.displayCommand, 'printf fixture');
  assert.equal(Object.hasOwn(ui, 'dialogText'), false);
  const peer = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  for (const field of ['displayCommand', 'dialogText']) assert.equal(Object.hasOwn(peer, field), false);
  const mcp = (await f.peerMcp()).pending;
  for (const field of ['displayCommand', 'dialogText']) assert.equal(Object.hasOwn(mcp, field), false);
});

test('an unbound UI permission card carries the dialog body instead of a command', async t => {
  const f = await fixture(t, MENU, { tool: { id: 'other', name: 'Bash', input: { command: 'printf something-else-entirely' } } });
  const ui = (await f.session()).pending;
  assert.equal(ui.promptId, null);
  assert.equal(Object.hasOwn(ui, 'displayCommand'), false);
  assert.match(ui.dialogText, /printf fixture/);
  const peer = (await f.peerSessions()).find(s => s.sessionId === 'one').pending;
  assert.equal(Object.hasOwn(peer, 'dialogText'), false);
  assert.equal(JSON.stringify(peer).includes('printf fixture'), false);
});

test('a phone tap that reaches the server after its deadline is refused without a key', async t => {
  const f = await fixture(t);
  const { promptId } = (await f.session()).pending;
  const tap = deadline => fetch(f.base + '/api/chats/ck-approve/approve', { method: 'POST', body: JSON.stringify({ choice: '2', promptId }),
    headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, 'x-ck-deadline': String(deadline) } });
  const late = await tap(Date.now() - 1);
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error, 'request expired');
  assert.deepEqual(f.keys(), []);
  assert.equal((await tap(Date.now() + 10000)).status, 200);
  assert.equal(f.keys().length, 1);
});

// Raw request whose headers go out at once and whose body follows after `delayMs`.
function delayedPost(url, headers, body, delayMs) {
  return new Promise((resolve, reject) => {
    const req = require('http').request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); req.flushHeaders(); setTimeout(() => req.end(body), delayMs);
  });
}

test('a tap whose body arrives after its deadline is refused before the key is sent', async t => {
  const f = await fixture(t);
  const { promptId } = (await f.session()).pending;
  const response = await delayedPost(new URL(f.base + '/api/chats/ck-approve/approve'), { 'x-cockpit-token': f.token, 'x-ck-deadline': String(Date.now() + 300) },
    JSON.stringify({ choice: '2', promptId }), 700);
  assert.equal(response.status, 409);
  assert.equal(JSON.parse(response.text).error, 'request expired');
  assert.deepEqual(f.keys(), []);
});

test('a send whose deadline passes during the paste is refused before Enter', async t => {
  const f = await fixture(t, IDLE);
  f.writeSession({ state: 'idle', needsYou: undefined });
  fs.writeFileSync(f.pasteDelay, 'slow');
  for (const mode of [undefined, 'paste']) {
    const started = Date.now();
    const response = await fetch(f.base + '/api/chats/ck-approve/input', { method: 'POST', body: JSON.stringify({ text: 'too late', ...(mode ? { mode } : {}) }),
      headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, 'x-ck-deadline': String(Date.now() + 1000) } });
    assert.equal(response.status, 409, mode || 'type');
    assert.equal((await response.json()).error, 'request expired');
    assert.ok(Date.now() - started >= 1900, 'refused after the (slow) paste, not before it');
  }
  assert.deepEqual(f.keys().filter(key => /Enter/.test(key)), [], 'Enter never submitted the pasted text');
});

test('save-kill and task updates whose body arrives after the deadline are refused', async t => {
  const f = await fixture(t);
  for (const [route, body] of [['/api/sessions/save-kill', { sessionId: 'one' }], ['/api/tasks/actions', { taskKeys: ['k'], status: 'completed' }]]) {
    const response = await delayedPost(new URL(f.base + route), { 'x-cockpit-token': f.token, 'x-ck-deadline': String(Date.now() + 300) }, JSON.stringify(body), 700);
    assert.equal(response.status, 409, route);
    assert.equal(JSON.parse(response.text).error, 'request expired', route);
  }
  assert.ok(fs.readdirSync(path.join(f.state, 'sessions')).includes('one.json'), 'the session was not killed');
});

test('invalid, infinite or negative tap deadlines fail closed; peers use x-ck-deadline-target', async t => {
  const f = await fixture(t);
  const { promptId } = (await f.session()).pending;
  const post = headers => fetch(f.base + '/api/chats/ck-approve/approve', { method: 'POST', body: JSON.stringify({ choice: '2', promptId }),
    headers: { 'content-type': 'application/json', ...headers } });
  for (const value of ['soon', 'Infinity', '-5', '']) {
    const r = await post({ 'x-cockpit-token': f.token, 'x-ck-deadline': value });
    assert.equal(r.status, 409, value); assert.equal((await r.json()).error, 'request expired');
  }
  const peerLate = await post({ authorization: 'Bearer ' + f.peer, 'x-ck-deadline-target': String(Date.now() - 1) });
  assert.equal(peerLate.status, 409); assert.equal((await peerLate.json()).error, 'request expired');
  assert.deepEqual(f.keys(), []);
  assert.equal((await post({ 'x-cockpit-token': f.token })).status, 200, 'no header: no deadline');
  assert.equal(f.keys().length, 1);
});

test('a send whose final readiness check crosses the deadline is refused before Enter', async t => {
  const f = await fixture(t, IDLE);
  f.writeSession({ state: 'idle', needsYou: undefined });
  fs.writeFileSync(f.pasteArmsCaptureDelay, 'on');
  const started = Date.now();
  const response = await fetch(f.base + '/api/chats/ck-approve/input', { method: 'POST', body: JSON.stringify({ text: 'late after readiness' }),
    headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, 'x-ck-deadline': String(Date.now() + 1000) } });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, 'request expired');
  assert.ok(Date.now() - started >= 1900, 'refused after the slow readiness capture');
  assert.deepEqual(f.keys().filter(key => /Enter/.test(key)), [], 'Enter never submitted the text');
});

test('a dev-approval decision is an instant tap: refused once late, before the approval is looked up', async t => {
  const f = await fixture(t);
  const decide = deadline => fetch(f.base + '/api/approvals/00000000-0000-4000-8000-000000000001/approve', { method: 'POST', body: '{}',
    headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, ...(deadline ? { 'x-ck-deadline': deadline } : {}) } });
  const late = await decide(String(Date.now() - 1));
  assert.equal(late.status, 409); assert.equal((await late.json()).error, 'request expired');
  assert.notEqual((await decide(String(Date.now() + 10000))).status, 409, 'a live decision proceeds to the lookup');
});

test('phone keystrokes (/keys and /term) are refused once their deadline has passed', async t => {
  const f = await fixture(t);
  const post = (route, body, deadline) => fetch(f.base + '/api/chats/ck-approve/' + route, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, 'x-ck-deadline': String(deadline) } });
  for (const [route, body] of [['keys', { key: 'Down', force: true }], ['term', { t: 'key', v: 'Down' }]]) {
    const late = await post(route, body, Date.now() - 1);
    assert.equal(late.status, 409, route); assert.equal((await late.json()).error, 'request expired');
  }
  assert.deepEqual(f.keys(), []);
  assert.equal((await post('term', { t: 'key', v: 'Down' }, Date.now() + 10000)).status, 200);
  assert.equal(f.keys().length, 1);
});

test('a phone key queued behind a slow key is refused when its turn comes after its deadline', async t => {
  const f = await fixture(t);
  fs.writeFileSync(f.sendDelay, 'slow');
  const term = (v, deadline) => fetch(f.base + '/api/chats/ck-approve/term', { method: 'POST', body: JSON.stringify({ t: 'key', v }),
    headers: { 'content-type': 'application/json', 'x-cockpit-token': f.token, ...(deadline ? { 'x-ck-deadline': String(deadline) } : {}) } });
  const first = term('Down');
  await new Promise(resolve => setTimeout(resolve, 200));
  const second = term('Enter', Date.now() + 400); // tmux takes ~1 s for the first key (under its 1.5 s timeout)
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 409); assert.equal((await b.json()).error, 'request expired');
  assert.deepEqual(f.keys().map(line => line.split(' ').at(-1)), ['Down'], 'only the first key reached tmux');
});
