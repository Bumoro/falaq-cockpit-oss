// Terminal hot paths (/frame, /screen, /term) run tmux ASYNC: one slow tmux must not freeze the
// server, a repaint is one spawn, and concurrent keystrokes still reach tmux in send order.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper.js');

const DIR = path.join(__dirname, '..');

async function boot(stubBody) {
  const PORT = await freePort();
  const BASE = `http://localhost:${PORT}`;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ckframe-'));
  const log = path.join(state, 'tmux.log');
  const stub = path.join(state, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash\nLOG="${log}"\nSTATE="${state}"\n${stubBody}\n`);
  fs.chmodSync(stub, 0o755);
  const srv = spawn('node', [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(PORT), COCKPIT_DIR: state, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5' },
    stdio: 'ignore',
  });
  await waitForServer(BASE, srv);
  const token = await (await fetch(`${BASE}/api/token`)).text();
  const H = { 'x-cockpit-token': token, 'Content-Type': 'application/json' };
  const created = await fetch(`${BASE}/api/chats`, { method: 'POST', headers: H, body: JSON.stringify({ title: 'frame test', cwd: os.homedir(), model: 'haiku', effort: 'low' }) });
  assert.equal(created.status, 201);
  const chat = await created.json();
  return { BASE, H, srv, state, log, chat };
}

test('/frame returns screen + cursor from ONE tmux invocation', async () => {
  const s = await boot(`
if [ "$1" = "capture-pane" ]; then
  echo "$*" >> "$LOG.frame"
  printf "line one\\n\\033[32mline two\\033[0m\\n"
  for a in "$@"; do [ "$a" = "display-message" ] && printf "1 4 200\\n"; done
fi
exit 0`);
  try {
    const r = await fetch(`${s.BASE}/api/chats/${s.chat.name}/frame`, { headers: s.H });
    assert.equal(r.status, 200);
    const f = await r.json();
    assert.equal(f.cursor, '1 4 200');
    assert.equal(f.screen, 'line one\n\x1b[32mline two\x1b[0m\n');
    // The server's own background prompt reader also runs capture-pane; count only /frame's combined call.
    const calls = fs.readFileSync(s.log + '.frame', 'utf8').trim().split('\n').filter(l => / ; display-message/.test(l));
    assert.equal(calls.length, 1, 'one spawn per frame');
    assert.match(calls[0], /^capture-pane .* ; display-message .*cursor_y/);
  } finally { await stopServer(s.srv); }
});

test('/frame on a dead pane is a 400, and the server keeps answering', async () => {
  const s = await boot(`[ "$1" = "capture-pane" ] && [ -f "$STATE/dead" ] && exit 1; exit 0`);
  try {
    fs.writeFileSync(path.join(s.state, 'dead'), '1');
    assert.equal((await fetch(`${s.BASE}/api/chats/${s.chat.name}/frame`, { headers: s.H })).status, 400);
    assert.equal((await fetch(`${s.BASE}/api/chats/${s.chat.name}/screen`, { headers: s.H })).status, 400);
    assert.equal((await fetch(`${s.BASE}/api/chats`, { headers: s.H })).status, 200);
  } finally { await stopServer(s.srv); }
});

test('a slow tmux capture does not block other requests', async () => {
  const s = await boot(`[ "$1" = "capture-pane" ] && [ -f "$STATE/slow" ] && sleep 1; exit 0`);
  try {
    fs.writeFileSync(path.join(s.state, 'slow'), '1');
    const slow = fetch(`${s.BASE}/api/chats/${s.chat.name}/frame`, { headers: s.H });
    await new Promise(r => setTimeout(r, 150));
    const t0 = Date.now();
    assert.equal((await fetch(`${s.BASE}/api/token`)).status, 200);
    const waited = Date.now() - t0;
    assert.ok(waited < 500, `server stalled ${waited}ms behind a slow tmux capture`);
    assert.equal((await slow).status, 200);
  } finally { await stopServer(s.srv); }
});

test('/term sends are serialized per chat even when tmux is slow', async () => {
  // The first send-keys is slow; without per-chat chaining the second would land first.
  const s = await boot(`
if [ "$1" = "send-keys" ]; then
  last="\${@: -1}"
  [ "$last" = "first" ] && { touch "$STATE/first-started"; sleep 0.6; }
  echo "$last" >> "$LOG.keys"
fi
exit 0`);
  try {
    const post = v => fetch(`${s.BASE}/api/chats/${s.chat.name}/term`, { method: 'POST', headers: s.H, body: JSON.stringify(v) });
    const a = post({ t: 'text', v: 'first' });
    // Wait until 'first' is INSIDE tmux (not a fixed delay): only then is Enter's arrival order defined, and an
    // unchained server would let Enter finish during first's 0.6 s sleep.
    const started = path.join(s.state, 'first-started');
    for (let i = 0; i < 200 && !fs.existsSync(started); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(fs.existsSync(started), 'first send-keys never started');
    const b = post({ t: 'key', v: 'Enter' });
    assert.equal((await a).status, 200);
    assert.equal((await b).status, 200);
    assert.deepEqual(fs.readFileSync(s.log + '.keys', 'utf8').trim().split('\n'), ['first', 'Enter']);
    assert.equal((await post({ t: 'key', v: 'rm -rf' })).status, 400);
    // a JSON null body must still get an answer (was: throw before the promise existed → request hung)
    const nul = await fetch(`${s.BASE}/api/chats/${s.chat.name}/term`, { method: 'POST', headers: s.H, body: 'null' });
    assert.equal(nul.status, 400);
    const hostile = await fetch(`${s.BASE}/api/chats/${s.chat.name}/term`, { method: 'POST', headers: s.H, body: JSON.stringify({ t: 'text', v: { toString: null } }) });
    assert.equal(hostile.status, 400);
  } finally { await stopServer(s.srv); }
});
