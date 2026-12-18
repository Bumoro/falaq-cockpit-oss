const { stopServer } = require('./_server-helper');
// ~/.claude/agent-dashboard/test/server-sessions.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { freePort, waitForServer } = require('./_server-helper.js');

const DIR = path.join(__dirname, '..');

test('/api/sessions returns live sessions, excludes old ended ones', async () => {
  // Isolated state + stub tmux + inert chat command: this server must never reach the real tmux
  // socket or launch a real claude, even if some request strays onto it.
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cksrv-sessions-'));
  const sessionsDir = path.join(state, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(sessionsDir, 'test-live.json'),
    JSON.stringify({ sessionId: 'test-live', state: 'running', lastActivityAt: now }));
  fs.writeFileSync(path.join(sessionsDir, 'test-old-ended.json'),
    JSON.stringify({ sessionId: 'test-old-ended', state: 'ended', endedAt: now - 2 * 3600e3, lastActivityAt: now - 2 * 3600e3 }));

  const port = await freePort();
  const base = `http://localhost:${port}`;
  const srv = spawn('node', [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), COCKPIT_DIR: state, CK_TMUX_BIN: '/usr/bin/false', CK_TEST_CMD: 'sleep 5' },
    stdio: 'ignore',
  });
  try {
    await waitForServer(base, srv);
    const res = await fetch(`${base}/api/sessions`);
    assert.equal(res.status, 200);
    const sessions = await res.json();
    const ids = sessions.map(s => s.sessionId);
    assert.ok(ids.includes('test-live'));
    assert.ok(!ids.includes('test-old-ended'));
    // Browser polls revalidate: an unchanged list is a bodiless 304.
    const etag = res.headers.get('etag');
    assert.match(etag, /^W\/"[\w-]+"$/);
    assert.equal(res.headers.get('cache-control'), 'private, no-cache');
    const again = await fetch(`${base}/api/sessions`, { headers: { 'if-none-match': etag } });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), '');
  } finally {
    await stopServer(srv);
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('/api/sessions correlates Codex rollouts only with an exact unique open Codex chat cwd', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cksrv-codex-session-'));
  const codexRoot = path.join(state, 'codex');
  const rollouts = path.join(codexRoot, 'sessions', '2026', '10', '03');
  fs.mkdirSync(rollouts, { recursive: true });
  const chats = [
    { name: 'ck-codex-managed', provider: 'codex', cwd: path.join(state, 'run-managed') },
    { name: 'ck-codex-closed', provider: 'codex', cwd: path.join(state, 'run-closed'), closed: Date.now() },
    { name: 'ck-claude', provider: 'claude', cwd: path.join(state, 'run-claude') },
    { name: 'ck-codex-duplicate-a', provider: 'codex', cwd: path.join(state, 'run-duplicate') },
    { name: 'ck-codex-duplicate-b', provider: 'codex', cwd: path.join(state, 'run-duplicate') },
    { name: 'ck-codex-missing', provider: 'codex', cwd: path.join(state, 'run-missing') },
  ];
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify(chats));
  const cases = [
    ['managed', chats[0].cwd], ['closed', chats[1].cwd], ['claude', chats[2].cwd],
    ['duplicate', chats[3].cwd], ['nested', path.join(chats[0].cwd, 'nested')],
    ['unmanaged', path.join(state, 'run-unmanaged')],
  ];
  for (const [id, cwd] of cases) {
    fs.writeFileSync(path.join(rollouts, `rollout-${id}.jsonl`), JSON.stringify({
      type: 'session_meta', payload: { id: `codex-${id}`, cwd, originator: 'Codex CLI' },
    }) + '\n');
  }
  const stub = path.join(state, 'tmux-stub');
  const trust = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-codex-trust.txt'), 'utf8');
  fs.writeFileSync(stub, '#!' + process.execPath + '\n' + `const a=process.argv.slice(2);if(a[0]==='list-sessions')process.stdout.write('ck-codex-managed\\nck-codex-missing');if(a[0]==='capture-pane'&&a.join(' ').includes('ck-codex-missing'))process.stdout.write(${JSON.stringify(trust)});`, {mode:0o755});
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', COCKPIT_DIR: state,
      CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_CODEX_DIR: codexRoot }, stdio: 'ignore',
  });
  try {
    await waitForServer(base, srv);
    // Liveness and Codex attention are refreshed off the event loop; both land within a poll or two.
    let rows = [];
    for (let i = 0; i < 40; i++) {
      const response = await fetch(`${base}/api/sessions`);
      assert.equal(response.status, 200);
      rows = (await response.json()).filter(session => session.provider === 'codex');
      if (rows.find(session => session.chatName === 'ck-codex-missing')?.state === 'needs_you' &&
          rows.find(session => session.chatName === 'ck-codex-duplicate-a')?.state === 'ended') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(rows.length, cases.length + 3);
    const managed = rows.find(session => session.sessionId === 'codex-managed');
    assert.equal(managed.chatName, 'ck-codex-managed');
    assert.equal(managed.chatAlive, true);
    assert.equal(managed.cwd, chats[0].cwd);
    assert.equal(managed.transcriptPath, undefined, 'Codex rollout paths do not enter the Claude transcript API');
    assert.equal(rows.find(session => session.sessionId === 'codex-closed').state, 'ended');
    const missing = rows.find(session => session.chatName === 'ck-codex-missing');
    assert.equal(missing.state, 'needs_you');assert.equal(missing.pending.kind, 'attention');assert.deepEqual(missing.pending.options, []);
    assert.equal(missing.rolloutPath, undefined);
    for (const name of ['ck-codex-duplicate-a', 'ck-codex-duplicate-b']) {
      const ambiguous = rows.find(session => session.chatName === name);
      assert.equal(ambiguous.rolloutPath, undefined);assert.equal(ambiguous.state, 'ended');
    }

    for (const session of rows.filter(session => session !== managed && session.sessionId !== 'codex-closed' && !session.sessionId.startsWith('codex-pending-'))) {
      assert.equal(session.chatName, undefined, `${session.sessionId} must remain uncorrelated`);
    }
  } finally {
    await stopServer(srv);
    fs.rmSync(state, { recursive: true, force: true });
  }
});
