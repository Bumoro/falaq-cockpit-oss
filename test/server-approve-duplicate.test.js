const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');

const menu = command => `────────────────────────\n Bash command\n ${command}\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n`;
async function fixture(t, forwarded) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-duplicate-'));
  const children = [];
  t.after(async () => { for (const child of children.reverse()) await stopServer(child); fs.rmSync(root, { recursive: true, force: true }); });
  async function start(label, peers = []) {
    const home = path.join(root, label);
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
    fs.mkdirSync(path.join(home, 'projects'));
    const config = path.join(home, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ hostId: label.toLowerCase(), alwaysOn: true, notify: { enabled: false }, peers }));
    const stub = path.join(home, 'tmux');
    fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in\n list-sessions) echo ck-duplicate;;\n capture-pane) cat '${home}/pane';;\n send-keys) printf '%s\\n' "$*" >> '${home}/keys';;\nesac\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'chats.json'), JSON.stringify([{ name: 'ck-duplicate', provider: 'claude' }]));
    fs.writeFileSync(path.join(home, 'pane'), '❯ \n? for shortcuts\n');
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env = { ...process.env, HOME: home, COCKPIT_DIR: home, CK_CONFIG: config, CK_PROJECTS_DIR: path.join(home, 'projects'), CK_TMUX_BIN: stub, CK_REMOTE_PORT: '0', AGENT_DASHBOARD_PORT: String(port) };
    delete env.TMUX; delete env.TMUX_PANE;
    const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(proc);
    await waitForServer(base, proc);
    return { home, base, token: await (await fetch(base + '/api/token')).text() };
  }
  const b = await start('B');
  const episode = Date.now() - 1000;
  const session = changes => fs.writeFileSync(path.join(b.home, 'sessions', 'one.json'), JSON.stringify({ sessionId: 'one', chatName: 'ck-duplicate', provider: 'claude', state: 'needs_you', needsYou: { at: episode }, lastActivityAt: Date.now(), transcriptPath: path.join(b.home, 'projects', 'one.jsonl'), ...changes }));
  const prompt = (command, id) => {
    fs.writeFileSync(path.join(b.home, 'pane'), menu(command));
    fs.writeFileSync(path.join(b.home, 'projects', 'one.jsonl'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }) + '\n');
  };
  prompt('printf first', 'tool-first'); session({});
  let a = b;
  if (forwarded) {
    const peer = new TokenStore(b.home).mint('peer', 'duplicate-fixture').token;
    fs.mkdirSync(path.join(root, 'A'), { recursive: true });
    fs.writeFileSync(path.join(root, 'A', 'B.token'), peer, { mode: 0o600 });
    const tokenFile = 'B.token';
    a = await start('A', [{ alias: 'target', url: b.base, tokenFile }]);
  }
  let requestNumber = 0;
  const prefix = forwarded ? '/api/peers/target' : '/api';
  const request = async (route, body) => {
    const response = await fetch(a.base + prefix + route, { method: body ? 'POST' : 'GET', headers: { 'x-cockpit-token': a.token, 'content-type': 'application/json', 'Idempotency-Key': `duplicate-${++requestNumber}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  return { request, session, prompt, episode, movedOn: () => { const { appendEvidence } = require('../hook-evidence'); const file = path.join(b.home, 'sessions', 'one.json'); appendEvidence(file, { hook_event_name: 'PreToolUse', tool_use_id: 'tool-first', tool_name: 'Bash', tool_input: { command: 'printf first' } }); appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: 'tool-first' }); }, unavailable: () => fs.unlinkSync(path.join(b.home, 'pane')), unknown: () => fs.writeFileSync(path.join(b.home, 'pane'), 'Unknown action\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n'), close: state => { fs.writeFileSync(path.join(b.home, 'pane'), '❯ \n? for shortcuts\n'); session({ state, ...(state === 'needs_you' ? {} : { needsYou: undefined }) }); }, keys: () => fs.existsSync(path.join(b.home, 'keys')) ? fs.readFileSync(path.join(b.home, 'keys'), 'utf8').trim().split('\n') : [] };
}
for (const forwarded of [false, true]) for (const state of ['running', 'idle', 'needs_you']) {
  test(`${forwarded ? 'forwarded' : 'local'} duplicate approval after dialog closes (${state}) preserves answer and refuses a new prompt`, async t => {
    const f = await fixture(t, forwarded);
    const sessions = await f.request('/sessions');
    assert.equal(sessions.status, 200);
    const promptId = sessions.body.find(s => s.sessionId === 'one').pending.promptId;
    assert.ok(promptId);
    const body = { choice: '1', promptId };
    assert.deepEqual(await f.request('/chats/ck-duplicate/approve', body), { status: 200, body: { ok: true } });
    assert.equal(f.keys().length, 1);
    const answered = (await f.request('/sessions')).body.find(s => s.sessionId === 'one').answered;
    assert.deepEqual(Object.keys(answered).sort(), ['at', 'promptId']);
    f.close(state);
    const duplicate = await f.request('/chats/ck-duplicate/approve', body);
    console.log(JSON.stringify({ forwarded, state, duplicate, keys: f.keys().length }));
    assert.equal(f.keys().length, 1, 'duplicate never sends another key');
    assert.deepEqual(duplicate, { status: 409, body: { error: 'already answered' } });
    f.unavailable();
    assert.equal((await f.request('/chats/ck-duplicate/approve', body)).body.error, 'prompt changed');
    f.close(state);
    f.session({ sessionId: 'replacement', state, needsYou: undefined });
    assert.deepEqual(await f.request('/chats/ck-duplicate/approve', body), { status: 409, body: { error: 'prompt changed' } });
    f.close(state);
    // A new hook tool can arrive before its dialog is drawn, in the same episode.
    f.prompt('printf second', 'tool-second');
    f.close(state);
    assert.equal((await f.request('/chats/ck-duplicate/approve', body)).body.error, 'prompt changed');
    f.unknown();
    assert.equal((await f.request('/chats/ck-duplicate/approve', body)).body.error, 'prompt changed');
    f.prompt('printf second', 'tool-second');
    f.session({ needsYou: { at: f.episode + 500 } });
    const changed = await f.request('/chats/ck-duplicate/approve', body);
    assert.equal(changed.status, 409);
    assert.equal(changed.body.error, 'prompt changed');
    assert.equal(f.keys().length, 1, 'old approval never answers a new prompt');
    assert.ok(changed.body.pending.promptId);
    assert.deepEqual(await f.request('/chats/ck-duplicate/approve', { choice: '1', promptId: changed.body.pending.promptId }), { status: 200, body: { ok: true } });
    assert.equal(f.keys().length, 2, 'fresh approval can answer the new prompt');
  });
}

for (const forwarded of [false, true]) test(`${forwarded ? 'forwarded' : 'local'} completed hook tool refuses recovery without empty pending`, async t => {
  const f = await fixture(t, forwarded);
  const promptId = (await f.request('/sessions')).body.find(s => s.sessionId === 'one').pending.promptId;
  const body = { choice: '1', promptId };
  assert.equal((await f.request('/chats/ck-duplicate/approve', body)).status, 200);
  f.close('running');
  f.movedOn();
  assert.deepEqual(await f.request('/chats/ck-duplicate/approve', body), { status: 409, body: { error: 'prompt changed' } });
  assert.equal(f.keys().length, 1);
});
