const { stopServer } = require('./_server-helper');
// ~/.claude/agent-dashboard/test/server-newchat-defaults.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { waitForServer } = require('./_server-helper.js');

const DIR = path.join(__dirname, '..');
const PORT = 3900;
const BASE = `http://localhost:${PORT}`;

test('POST /api/chats persists provider/effort/ultracode for the next chat; a Claude model pick does not stick', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cknewchat-'));
  const log = path.join(state, 'tmux.log');
  const stub = path.join(state, 'tmux-stub.sh');
  fs.writeFileSync(stub, `#!/bin/bash
echo "$@" >> "${log}"
if [ "$1" = "capture-pane" ]; then echo "────────\n❯ \n────────\n? for shortcuts"; fi
exit 0
`);
  fs.chmodSync(stub, 0o755);
  const srv = spawn('node', [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(PORT), COCKPIT_DIR: state, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_CCUSAGE_CMD: '/usr/bin/false' },
    stdio: 'ignore',
  });
  try {
    await waitForServer(BASE, srv);
    // before any chat is created, defaults are empty (unguarded, no token needed)
    assert.deepEqual(await (await fetch(`${BASE}/api/new-chat-defaults`)).json(), {});
    const token = await (await fetch(`${BASE}/api/token`)).text();
    const H = { 'x-cockpit-token': token, 'Content-Type': 'application/json' };
    const created = await fetch(`${BASE}/api/chats`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ provider: 'claude', title: 'defaults test', cwd: os.homedir(), model: 'haiku', effort: 'high', ultracode: true, prompt: 'hi' }),
    });
    assert.equal(created.status, 201);
    const defaults = await (await fetch(`${BASE}/api/new-chat-defaults`)).json();
    assert.equal(defaults.model, undefined, 'the next chat opens on the registry default');
    assert.equal(defaults.provider, 'claude');
    assert.equal(defaults.effort, 'high');
    assert.equal(defaults.ultracode, true);
    const chats = () => JSON.parse(fs.readFileSync(path.join(state, 'chats.json'), 'utf8'));
    assert.equal(chats()[0].model, 'haiku', 'an explicit model is used');
    for (const [provider, model] of [['claude', 'opus'], ['codex', 'gpt-6-astra']]) {
      const r = await fetch(`${BASE}/api/chats`, { method: 'POST', headers: H, body: JSON.stringify({ provider, title: 'no model ' + provider, cwd: os.homedir() }) });
      assert.equal(r.status, 201);
      const { name } = await r.json();
      assert.equal(chats().find(c => c.name === name).model, model);
    }
    // unguarded: no token required
    const noTok = await fetch(`${BASE}/api/new-chat-defaults`);
    assert.equal(noTok.status, 200);
  } finally {
    await stopServer(srv);
  }
});
