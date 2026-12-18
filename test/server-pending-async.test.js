const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

// Waiting chats' pane captures are slow here (1 s each). The sessions build and the Hermes event
// sweep must take them off the event loop: other requests keep answering while they run.
test('slow needs-you pane captures never block the server, and cards still carry the dialog', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pending-async-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const pane = path.join(__dirname, 'fixtures', 'dialogs', 'bash-v2.1.289.txt');
  const names = ['ck-wait-a', 'ck-wait-b', 'ck-wait-c'];
  const stub = path.join(dir, 'tmux-stub');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = list-sessions ]; then printf '%s\\n' ${names.join(' ')}; exit 0; fi\n` +
    `case "$*" in *capture-pane*) sleep 1; cat '${pane}';; esac\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: 'laptop', update: { check: false, auto: false } }));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(names.map(name => ({ name, provider: 'claude', cwd: os.homedir(), model: 'opus', effort: 'medium' }))));
  fs.mkdirSync(path.join(dir, 'sessions'));
  names.forEach((chatName, i) => fs.writeFileSync(path.join(dir, 'sessions', `w${i}.json`), JSON.stringify({
    sessionId: 'w' + i, chatName, state: 'needs_you', lastActivityAt: Date.now(),
    needsYou: { notification_type: 'permission_prompt', at: Date.now(), message: 'Claude needs your permission to use Bash' },
  })));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0' },
    stdio: 'ignore',
  });
  let stop = false, probe = Promise.resolve();
  try {
    await waitForServer(base, server);
    let worst = 0;
    probe = (async () => {
      while (!stop) {
        const started = Date.now();
        await fetch(`${base}/api/token`).catch(() => {});
        worst = Math.max(worst, Date.now() - started);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })();
    let cards = [];
    for (let i = 0; i < 6; i++) {
      cards = (await (await fetch(`${base}/api/sessions`)).json()).filter(row => names.includes(row.chatName));
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    stop = true;
    await probe;
    // One synchronous capture alone would hold a request for a full second.
    assert.ok(worst < 700, `a trivial request waited ${worst} ms behind pane captures`);
    assert.equal(cards.length, names.length);
    for (const card of cards) {
      assert.equal(card.state, 'needs_you');
      assert.equal(card.pending?.kind, 'permission', 'the card still carries the captured dialog');
      assert.ok(card.pending.options.length > 0);
    }
  } finally {
    stop = true;
    await probe;
    await stopServer(server);
  }
});

// Codex review repro: one pane answers at once, another takes 1.4 s (screenAsync allows 1.5 s). The warm-up
// must hand its results to the build; a TTL-based cache would let the fast one expire and be re-captured
// synchronously by the build.
test('a warm-up with mixed capture latency is consumed by the build without re-capturing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pending-mixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const pane = path.join(__dirname, 'fixtures', 'dialogs', 'bash-v2.1.289.txt');
  const log = path.join(dir, 'captures');
  const stub = path.join(dir, 'tmux-stub');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = list-sessions ]; then printf 'ck-fast\\nck-slow\\n'; exit 0; fi\n` +
    `case "$*" in *capture-pane*ck-slow*) echo slow >> '${log}'; sleep 1.4; cat '${pane}';; *capture-pane*) echo fast >> '${log}'; cat '${pane}';; esac\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(['ck-fast', 'ck-slow'].map(name => ({ name, provider: 'claude', cwd: os.homedir(), model: 'opus', effort: 'medium' }))));
  fs.mkdirSync(path.join(dir, 'sessions'));
  for (const chatName of ['ck-fast', 'ck-slow']) fs.writeFileSync(path.join(dir, 'sessions', chatName + '.json'), JSON.stringify({
    sessionId: chatName, chatName, state: 'needs_you', lastActivityAt: Date.now(),
    needsYou: { notification_type: 'permission_prompt', at: 1, message: 'Claude needs your permission to use Bash' },
  }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0' },
    stdio: 'ignore',
  });
  try {
    await waitForServer(base, server);
    const captures = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    // Let the startup purpose/duplicate sweeps finish, and their cache entries expire.
    for (let seen = -1; seen !== captures().length; ) { seen = captures().length; await new Promise(resolve => setTimeout(resolve, 2000)); }
    const before = captures().length;
    const cards = (await (await fetch(`${base}/api/sessions`)).json()).filter(row => row.chatName);
    assert.deepEqual(captures().slice(before).sort(), ['fast', 'slow'], 'one capture per waiting chat');
    assert.deepEqual(cards.map(card => card.pending?.kind), ['permission', 'permission']);
  } finally {
    await stopServer(server);
  }
});

// Codex review repro: chat A's warm capture lands, then A is approved while chat B's warm capture is
// still pending. The approval clears A's cache slot and records the answer; the build must not
// republish A's answered prompt from the warm-up.
test('a prompt answered while the warm-up is still running is not republished', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pending-answered-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const menu = path.join(dir, 'menu');
  fs.writeFileSync(menu, '────────────────────────\n Bash command\n printf fixture\nDo you want to proceed?\n❯ 1. Yes always\n  2. Yes\n  3. No\n\nPress enter to continue\n');
  const stub = path.join(dir, 'tmux-stub');
  fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in list-sessions) printf 'ck-a\\nck-b\\n'; exit 0;; esac\n` +
    `case "$*" in *capture-pane*ck-b*) sleep 1.4; cat '${menu}';; *capture-pane*) cat '${menu}';; esac\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(['ck-a', 'ck-b'].map(name => ({ name, provider: 'claude', cwd: os.homedir(), model: 'opus', effort: 'medium' }))));
  fs.mkdirSync(path.join(dir, 'sessions'));
  for (const chatName of ['ck-a', 'ck-b']) {
    const transcriptPath = path.join(projects, chatName + '.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tool-' + chatName, name: 'Bash', input: { command: 'printf fixture' } }] } }) + '\n');
    fs.writeFileSync(path.join(dir, 'sessions', chatName + '.json'), JSON.stringify({
      sessionId: 'session-' + chatName, chatName, provider: 'claude', transcriptPath, state: 'needs_you', lastActivityAt: Date.now(),
    }));
  }
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_PROJECTS_DIR: projects },
    stdio: 'ignore',
  });
  try {
    await waitForServer(base, server);
    const token = await (await fetch(`${base}/api/token`)).text();
    const cardA = rows => rows.find(row => row.chatName === 'ck-a');
    const sessions = async () => (await (await fetch(`${base}/api/sessions`)).json());
    const promptIdA = cardA(await sessions()).pending?.promptId;
    assert.match(promptIdA || '', /^[a-f0-9]{16}$/, 'chat A shows a bindable prompt');
    // Let the build cache and capture slots expire, then start a warm-up and answer A inside it.
    await new Promise(resolve => setTimeout(resolve, 1500));
    const inFlight = sessions();
    await new Promise(resolve => setTimeout(resolve, 400));
    const approval = await fetch(`${base}/api/chats/ck-a/approve`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cockpit-token': token }, body: JSON.stringify({ choice: '2', promptId: promptIdA }) });
    assert.equal(approval.status, 200, await approval.clone().text());
    assert.equal(cardA(await inFlight).pending, undefined, 'the answered prompt is not shown again');
  } finally {
    await stopServer(server);
  }
});

// A failed warm capture is what the build would have read itself: it must not be retried synchronously.
test('a failed warm capture is consumed by the build without a synchronous retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pending-failed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  const log = path.join(dir, 'captures');
  const stub = path.join(dir, 'tmux-stub');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = list-sessions ]; then echo ck-broken; exit 0; fi\n` +
    `case "$*" in *capture-pane*) echo broken >> '${log}'; exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-broken', provider: 'claude', cwd: os.homedir(), model: 'opus', effort: 'medium' }]));
  fs.mkdirSync(path.join(dir, 'sessions'));
  fs.writeFileSync(path.join(dir, 'sessions', 'broken.json'), JSON.stringify({ sessionId: 'broken', chatName: 'ck-broken', state: 'needs_you', lastActivityAt: Date.now() }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0' },
    stdio: 'ignore',
  });
  try {
    await waitForServer(base, server);
    const captures = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    for (let seen = -1; seen !== captures(); ) { seen = captures(); await new Promise(resolve => setTimeout(resolve, 2000)); }
    const before = captures();
    const card = (await (await fetch(`${base}/api/sessions`)).json()).find(row => row.chatName === 'ck-broken');
    assert.equal(captures() - before, 1, 'one capture attempt per build');
    assert.equal(card.state, 'needs_you');
    assert.equal(card.pending, undefined);
  } finally {
    await stopServer(server);
  }
});
