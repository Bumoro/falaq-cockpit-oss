'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');

test('status bearer is confined to the summary, revoked immediately, and cannot change approvals', { timeout: 35000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-'));
  let proc;
  t.after(async () => {
    try { await stopServer(proc); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: 'mini', alwaysOn: true, update: { check: false, auto: false } }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: 'ignore', timeout: 30000, killSignal: 'SIGKILL' });
  await waitForServer(base, proc);
  const ui = await (await fetch(base + '/api/token')).text();
  const tokens = new TokenStore(dir);
  const status = tokens.mint('status', 'phone-test');
  const hermes = tokens.mint('hermes', 'hermes-test');
  const approver = tokens.mint('approver', 'approver-test');
  const peer = tokens.mint('peer', 'peer-test');
  const request = (route, token, options = {}) => fetch(base + route, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) } });
  const approvalFile = path.join(dir, 'approvals.json');
  const before = fs.existsSync(approvalFile) ? fs.readFileSync(approvalFile) : null;
  for (const token of [hermes, approver, peer]) assert.equal((await request('/api/status/summary', token.token)).status, 403);
  const response = await request('/api/status/summary', status.token);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ['agents', 'approvals', 'generatedAt', 'hosts', 'partial', 'v']);
  assert.deepEqual(body.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  assert.deepEqual(body.hosts.map(h => h.host), ['mini', 'laptop']);
  assert.equal(body.partial, true);
  assert.equal(JSON.stringify(body).includes(status.token), false);
  assert.equal((await request('/api/status/summary', status.token, { method: 'POST' })).status, 405);
  for (const route of ['/api/whoami', '/api/chats', '/api/approvals', '/api/hermes/activity', '/mcp', '/api/status/summary/']) {
    assert.equal((await request(route, status.token)).status, 403, route);
  }
  assert.equal((await request('/api/chats', status.token, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await request('/api/status/summary', status.token, { headers: { Cookie: 'ck_device=fake', 'x-cockpit-token': 'fake' } })).status, 403);
  assert.equal((await request('/api/chats', status.token, { headers: { 'x-cockpit-token': ui } })).status, 403);
  for (let i = 1; i < 30; i++) assert.equal((await request('/api/status/summary', status.token)).status, 200);
  assert.equal((await request('/api/status/summary', status.token)).status, 429);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'tokens.json'))).find(row => row.id === status.id).lastUsedAt, null,
    'status GETs must not write token telemetry');
  tokens.revoke(status.id);
  assert.equal((await request('/api/status/summary', status.token)).status, 403);
  assert.deepEqual(fs.existsSync(approvalFile) ? fs.readFileSync(approvalFile) : null, before);
});

test('route counts identified permissions and leaves unverified panes unknown', { timeout: 35000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-pending-'));
  let proc;
  t.after(async () => {
    try { await stopServer(proc); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: 'laptop', alwaysOn: true, update: { check: false, auto: false } }));
  fs.writeFileSync(path.join(dir, 'status-id.key'), Buffer.alloc(32, 8), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-pending', provider: 'claude', createdAt: Date.now() }]));
  const tmuxStub = path.join(dir, 'tmux-stub');
  const paneFile = path.join(dir, 'pane.txt');
  fs.writeFileSync(paneFile, fs.readFileSync(path.join(__dirname, 'fixtures/labelled-composer/dialog.txt')));
  fs.writeFileSync(tmuxStub, `#!/bin/sh\ncase "$1" in\n  list-sessions) printf "ck-pending\\n" ;;\n  capture-pane) cat '${paneFile}' ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'sessions'));
  const sessionFile = path.join(dir, 'sessions', 'pending.json');
  const session = { sessionId: 'pending', chatName: 'ck-pending', state: 'needs_you', provider: 'claude', needsYou: { at: Date.now() }, lastActivityAt: Date.now() };
  fs.writeFileSync(sessionFile, JSON.stringify(session));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_CCUSAGE_CMD: '/usr/bin/false', CK_TMUX_BIN: tmuxStub }, stdio: 'ignore', timeout: 30000, killSignal: 'SIGKILL' });
  await waitForServer(base, proc);
  const ui = await (await fetch(base + '/api/token')).text();
  const token = new TokenStore(dir).mint('status', 'phone-test').token;
  // A session-file change reaches the shared session projection within its one-second cache.
  const settle = () => new Promise(resolve => setTimeout(resolve, 1100));
  const get = async () => {
    const response = await fetch(base + '/api/status/summary', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const unknown = await get();
  assert.equal(unknown.partial, true);
  assert.deepEqual(unknown.agents.map(agent => agent.state), ['needs_you']);
  assert.deepEqual(unknown.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  fs.writeFileSync(paneFile, fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-prose-ghost-before.txt')));
  const noDialog = await get();
  assert.equal(noDialog.partial, false);
  assert.equal(noDialog.approvals.prompt, 0);
  const questionPane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/ask-single-v2.1.304.txt'), 'utf8');
  fs.writeFileSync(paneFile, questionPane.replace('Mango', 'Allow'));
  const conflicting = await get();
  assert.equal(conflicting.partial, true, 'permission text plus question dialog shape is unresolved');
  assert.deepEqual(conflicting.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  const clipped = fs.readFileSync(path.join(__dirname, 'fixtures/labelled-composer/dialog.txt'));
  fs.writeFileSync(paneFile, clipped);
  const unbound = await get();
  assert.equal(unbound.partial, true, 'clipped Bash dialog without tool identity stays unknown');
  assert.equal(unbound.approvals.prompt, null);
  const permissionPane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/bash-v2.1.288.txt'));
  fs.writeFileSync(paneFile, permissionPane);
  // /api/sessions is a cached projection (about a second); wait for it to show the new pane.
  let current;
  for (let tries = 0; tries < 30; tries++) {
    const sessionsResponse = await fetch(base + '/api/sessions', { headers: { 'x-cockpit-token': ui } });
    assert.equal(sessionsResponse.status, 200);
    current = (await sessionsResponse.json()).find(row => row.chatName === 'ck-pending')?.pending;
    if (current?.menuHash || current?.promptId) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(current?.kind, 'permission', 'the server must recognize the fixture as a permission');
  assert.match(current?.menuHash || current?.promptId || '', /^[a-f0-9]{16}$/, 'the current permission must have a usable identity');
  const beforeAnswer = await get();
  assert.equal(beforeAnswer.partial, false, 'the identified permission is actionable before an answer');
  assert.equal(beforeAnswer.approvals.prompt, 1);
  assert.equal(beforeAnswer.approvals.items?.length, 1);
  assert.match(beforeAnswer.approvals.items[0].id, /^[a-f0-9]{32}$/);
  assert.deepEqual(Object.keys(beforeAnswer.approvals.items[0]).sort(), ['expiresAt', 'host', 'id', 'kind']);
  session.sessionId = 'answered-episode';
  session.needsYou.at = Date.now() - 10000;
  fs.writeFileSync(sessionFile, JSON.stringify(session));
  await settle();
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-pending', provider: 'claude', createdAt: Date.now(),
    permissionAnswer: { sessionId: 'answered-episode', episodeAt: session.needsYou.at, promptId: 'abcdef0123456789',
      answeredAt: session.needsYou.at + 1000, kind: 'deny' } }]));
  const afterAnswerSessions = await fetch(base + '/api/sessions', { headers: { 'x-cockpit-token': ui } });
  assert.equal(afterAnswerSessions.status, 200);
  const visible = (await afterAnswerSessions.json()).find(row => row.chatName === 'ck-pending')?.pending;
  assert.equal(visible?.kind, 'permission');
  assert.match(visible?.menuHash || visible?.promptId || '', /^[a-f0-9]{16}$/);
  assert.notEqual(visible.menuHash || visible.promptId, 'abcdef0123456789', 'the visible permission differs from the recorded answer');
  const answered = await get();
  assert.equal(answered.partial, false, 'a different identified visible prompt remains actionable');
  assert.equal(answered.approvals.prompt, 1);
  fs.rmSync(paneFile);
  const failedCapture = await get();
  assert.equal(failedCapture.partial, true, 'durable answer cannot prove zero after capture failure');
  assert.deepEqual(failedCapture.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  fs.writeFileSync(paneFile, fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-prose-ghost-before.txt')));
  const answeredNoDialog = await get();
  assert.equal(answeredNoDialog.partial, false, 'stable pane without a dialog proves zero after answer');
  assert.equal(answeredNoDialog.approvals.prompt, 0);
  session.needsYou.notification_type = 'idle_prompt';
  fs.writeFileSync(sessionFile, JSON.stringify(session));
  await settle();
  const idle = await get();
  assert.equal(idle.partial, false);
  assert.equal(idle.approvals.prompt, 0);
  fs.writeFileSync(paneFile, permissionPane);
  const staleIdle = await get();
  assert.equal(staleIdle.partial, false, 'stale idle hook cannot hide a different visible dialog');
  assert.equal(staleIdle.approvals.prompt, 1);
  session.needsYou.notification_type = 'elicitation_dialog';
  fs.writeFileSync(sessionFile, JSON.stringify(session));
  await settle();
  const staleElicitation = await get();
  assert.equal(staleElicitation.partial, false, 'stale elicitation hook cannot hide a different visible dialog');
  assert.equal(staleElicitation.approvals.prompt, 1);
});

test('summary covers Claude, Codex and Ollama chats with known counts', { timeout: 35000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-providers-'));
  let proc;
  t.after(async () => {
    try { await stopServer(proc); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const now = Date.now();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: 'laptop', alwaysOn: true, update: { check: false, auto: false } }));
  fs.writeFileSync(path.join(dir, 'status-id.key'), Buffer.alloc(32, 8), { mode: 0o600 });
  fs.mkdirSync(path.join(dir, 'codex-cwd'));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    { name: 'ck-claude', provider: 'claude', createdAt: now },
    { name: 'ck-codex', provider: 'codex', cwd: path.join(dir, 'codex-cwd'), createdAt: now },
    { name: 'ck-ollama', provider: 'ollama', model: 'llama3', mediated: true, createdAt: now },
    { name: 'ck-gone', provider: 'claude', closed: true, createdAt: now },
  ]));
  const captureLog = path.join(dir, 'captures.log');
  const tmuxStub = path.join(dir, 'tmux-stub');
  fs.writeFileSync(tmuxStub, `#!/bin/sh\ncase "$1" in\n  list-sessions) printf "ck-claude\\nck-codex\\n" ;;\n  capture-pane) echo "$*" >> '${captureLog}'; printf "codex ready\\n" ;;\n  *) exit 1 ;;\nesac\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions', 'claude.json'), JSON.stringify({ sessionId: 'claude', chatName: 'ck-claude', state: 'idle', provider: 'claude', lastActivityAt: now }));
  // Superseded and closed-chat needs_you sessions must not cost a pane capture.
  // idle_prompt keeps the background Hermes sweep from capturing the live chat itself.
  fs.writeFileSync(path.join(dir, 'sessions', 'older.json'), JSON.stringify({ sessionId: 'older', chatName: 'ck-claude', state: 'needs_you', provider: 'claude', needsYou: { at: now - 5000, notification_type: 'idle_prompt' }, lastActivityAt: now - 5000 }));
  fs.writeFileSync(path.join(dir, 'sessions', 'gone.json'), JSON.stringify({ sessionId: 'gone', chatName: 'ck-gone', state: 'needs_you', provider: 'claude', needsYou: { at: now }, lastActivityAt: now }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_CCUSAGE_CMD: '/usr/bin/false', CK_TMUX_BIN: tmuxStub, CK_CODEX_DIR: path.join(dir, 'codex-home'), CK_ANTIGRAVITY_DIR: path.join(dir, 'agy-home') }, stdio: 'ignore', timeout: 30000, killSignal: 'SIGKILL' });
  await waitForServer(base, proc);
  const token = new TokenStore(dir).mint('status', 'phone-test').token;
  const response = await fetch(base + '/api/status/summary', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.agents.map(agent => [agent.provider, agent.state]).sort(), [['claude', 'idle'], ['codex', 'running'], ['ollama', 'idle']]);
  assert.equal(body.partial, false);
  assert.deepEqual(body.approvals, { pending: 0, launch: 0, prompt: 0, oldestAgeSec: null, items: [] });
  const captured = fs.existsSync(captureLog) ? fs.readFileSync(captureLog, 'utf8') : '';
  assert.doesNotMatch(captured, /ck-claude|ck-gone/, 'only the latest needs_you session of an open chat is captured');
  fs.writeFileSync(path.join(dir, 'chats.json'), '{ not json');
  const broken = await (await fetch(base + '/api/status/summary', { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(broken.partial, true, 'an unreadable registry is never an all-clear');
  assert.deepEqual(broken.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  assert.deepEqual(broken.agents, []);
});
