const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

// Pinned from master:src/chats.js createChat/listChats, including the established
// pendingPrompt + promptUndelivered fields after first-prompt failure.
const CREATED_KEYS = ['createdAt', 'createdBy', 'cwd', 'effort', 'model', 'name', 'profile', 'provider', 'title', 'ultracode'];
const FRESH_KEYS = ['alive', ...CREATED_KEYS].sort();
const UNDELIVERED_KEYS = [...FRESH_KEYS, 'pendingPrompt', 'promptUndelivered'].sort();
const keys = value => Object.keys(value).sort();

test('listChats and HTTP chat responses retain exact master keys while recovery metadata stays internal', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-response-shape-'));
  const stub = path.join(state, 'tmux');
  // An unknown secret-bearing footer forces timeout without typing and exercises diagnostics.
  fs.writeFileSync(stub, '#!/bin/sh\nif [ "$1" = capture-pane ]; then printf \'\\033[31mAPI_TOKEN=sk-ant-api03-diagnostic-secret-diagnostic-secret-diagnostic-secret \' ; printf \'%0300d\\033[0m\\n\' 0; fi\nexit 0\n', { mode: 0o755 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, COCKPIT_DIR: state, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_SETTLE_MAX_TICKS: '1', CK_SETTLE_HARD_MAX_TICKS: '2', AGENT_DASHBOARD_PORT: String(port) };
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
  const previous = { COCKPIT_DIR: process.env.COCKPIT_DIR, CK_TMUX_BIN: process.env.CK_TMUX_BIN };
  t.after(async () => {
    await stopServer(server);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete require.cache[require.resolve('../chats')];
    fs.rmSync(state, { recursive: true, force: true });
  });
  await waitForServer(base, server);
  const token = await (await fetch(base + '/api/token')).text();
  const headers = { 'content-type': 'application/json', 'x-cockpit-token': token };
  async function create(title, prompt) {
    const response = await fetch(base + '/api/chats', { method: 'POST', headers, body: JSON.stringify({ title, prompt, cwd: os.homedir(), model: 'haiku', effort: 'low' }) });
    assert.equal(response.status, 201);
    return response.json();
  }
  const fresh = await create('shape fresh');
  assert.deepEqual(keys(fresh), CREATED_KEYS);
  const failed = await create('shape failed', 'first prompt');
  assert.deepEqual(keys(failed), [...CREATED_KEYS, 'promptPending'].sort());
  const registryFile = path.join(state, 'chats.json');
  let registry;
  for (let i = 0; i < 100; i++) {
    registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    if (registry.find(c => c.name === failed.name).promptUndelivered) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(registry.find(c => c.name === failed.name).promptUndelivered, true);
  // Correlation is nested metadata and must not leak even for Hermes-owned rows.
  for (const row of registry) {
    row.createdBy = { scope: 'hermes', id: 'owner', reservationId: 'internal-reservation' };
    row.lastSubmitAt = 123;
    row.firstPromptRefusals = [{ reason: 'chat is not idle', stage: 'before-paste', capturedAt: 456, pane: '\x1b[2mprivate exact frame\x1b[0m\n' }];
  }
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  process.env.COCKPIT_DIR = state;
  process.env.CK_TMUX_BIN = stub;
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  const httpRows = await (await fetch(base + '/api/chats', { headers })).json();
  for (const rows of [chats.listChats(), httpRows]) {
    assert.deepEqual(keys(rows.find(c => c.name === fresh.name)), FRESH_KEYS);
    assert.deepEqual(keys(rows.find(c => c.name === failed.name)), UNDELIVERED_KEYS);
    for (const row of rows) assert.deepEqual(row.createdBy, { scope: 'hermes', id: 'owner' });
  }
  const raw = chats.loadChatsStrict();
  for (const row of raw) {
    assert.equal(row.envScrubbed, true);
    assert.equal(row.createdBy.reservationId, 'internal-reservation');
    assert.equal(row.lastSubmitAt, 123);
    assert.deepEqual(row.firstPromptRefusals, [{ reason: 'chat is not idle', stage: 'before-paste', capturedAt: 456, pane: '\x1b[2mprivate exact frame\x1b[0m\n' }]);
  }
  const diagnostic = raw.find(c => c.name === failed.name).promptUndeliveredReason;
  assert.match(diagnostic, /REPL footer never appeared.*last footer:.*\[redacted\]/);
  assert.ok(diagnostic.length < 340);
  assert.equal(diagnostic.includes('diagnostic-secret'), false);
  assert.equal(diagnostic.includes('\x1b'), false);
  const rawBefore = JSON.stringify(raw);
  assert.deepEqual(keys(chats.serializeChat(raw.find(c => c.name === failed.name))), UNDELIVERED_KEYS.filter(k => k !== 'alive'));
  assert.equal(JSON.stringify(raw), rawBefore, 'serialization must not mutate recovery records');
});
