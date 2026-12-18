'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { eventTestOptions } = require('../event-test-options');
const { TokenStore } = require('../security');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const NIGHT = Date.parse('2030-01-01T01:00:00Z');
function read(file, fallback) { try { return JSON.parse(fs.readFileSync(file)); } catch { return fallback; } }
async function until(predicate) {
  const end = Date.now() + 15000;
  while (Date.now() < end) { const value = predicate(); if (value) return value; await sleep(100); }
  assert.fail('event observation timed out');
}
async function fixture(t, { mode = '1', notify = { quietHours: null }, peer = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-event-env-'));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  const clock = path.join(dir, 'clock'); fs.writeFileSync(clock, String(NIGHT));
  fs.mkdirSync(path.join(dir, 'sessions'));
  const port = await freePort();
  const config = { hostId: 'mini', alwaysOn: true, peerPolicy: { workspaces: { cockpit: dir } } };
  const peerToken = new TokenStore(dir).mint('peer', 'clock-fixture').token;
  if (peer) {
    config.peers = [{ alias: 'laptop', url: `http://127.0.0.1:${await freePort()}`, tokenFile: 'peer.token' }];
    fs.writeFileSync(path.join(dir, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
    write('events-hermes-sources.json', { approvals: {}, approvalSeen: {}, approvalsInitialized: true,
      peers: { laptop: { announced: 'online', candidate: null } }, queue: {} });
  }
  write('config.json', config); write('hermes-policy.json', { notify }); write('chats.json', []);
  const proc = spawn(process.execPath, [path.join(__dirname, '../server.js')], {
    env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0',
      CK_TMUX_BIN: '/usr/bin/false', CK_CCUSAGE_CMD: '/usr/bin/false', CK_PROJECTS_DIR: path.join(dir, 'projects'),
      CK_TEST_MODE: mode, CK_TEST_CLOCK_FILE: clock, CK_TEST_PEER_DEBOUNCE_MS: '1000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = ''; proc.stderr.on('data', data => { errors += data; });
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  const state = () => read(path.join(dir, 'events-hermes-state.json'), {});
  await until(() => state().observerInitialized);
  const events = () => {
    try { return fs.readFileSync(path.join(dir, 'events-hermes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; }
  };
  const setClock = value => fs.writeFileSync(clock, String(value));
  const approval = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/chats`, { method: 'POST',
      headers: { Authorization: 'Bearer ' + peerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: 'cockpit', profile: 'dev', prompt: 'Disposable approval; do not launch' }) });
    assert.equal(response.status, 202, JSON.stringify(await response.json()));
  };
  return { dir, write, clock, state, events, setClock, approval, errors: () => errors };
}

test('test options gate, clock rereads/fallback, and debounce bounds', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-clock-options-')), clock = path.join(dir, 'clock');
  try {
    const logs = [];
    assert.deepEqual(eventTestOptions({ CK_TEST_MODE: 'true', CK_TEST_CLOCK_FILE: clock, CK_TEST_PEER_DEBOUNCE_MS: '1000' }, x => logs.push(x)), {});
    assert.equal(logs.length, 1);
    const options = eventTestOptions({ CK_TEST_MODE: '1', CK_TEST_CLOCK_FILE: clock });
    for (const value of [1234, 5678]) { fs.writeFileSync(clock, String(value)); assert.equal(options.now(), value); }
    for (const value of ['', '123ms', '1.5', 'NaN', '8640000000000001']) {
      fs.writeFileSync(clock, value); const before = Date.now(); assert.ok(options.now() >= before && options.now() <= Date.now());
    }
    fs.unlinkSync(clock); assert.ok(Math.abs(options.now() - Date.now()) < 1000);
    for (const [value, expected] of [['0', 1000], ['1001', 1001], ['999999', 600000], ['invalid', undefined]]) {
      assert.equal(eventTestOptions({ CK_TEST_MODE: '1', CK_TEST_PEER_DEBOUNCE_MS: value }).peerDebounceMs, expected);
    }
    assert.deepEqual(eventTestOptions({ CK_TEST_MODE: '1' }), {});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('real server ignores both env overrides without test mode and warns once', async t => {
  const f = await fixture(t, { mode: '', peer: true });
  f.write('chats.json', [{ name: 'ck-h-ignored', promptUndelivered: true }]);
  await until(() => f.events().some(e => e.type === 'chat.prompt_undelivered'));
  const event = f.events().find(e => e.type === 'chat.prompt_undelivered');
  assert.ok(Math.abs(Date.parse(event.ts) - Date.now()) < 15000);
  await sleep(2500);
  assert.equal(f.events().filter(e => e.type === 'peer.offline').length, 0, '1000 ms override must remain inert');
  assert.equal((f.errors().match(/EVENTS_TEST_ENV_IGNORED/g) || []).length, 1);
});

test('real server clock drives quiet digest, urgent bypass, and bypass after maxPerHour', async t => {
  const f = await fixture(t, { notify: { quietHours: { tz: 'UTC', from: '00:00', to: '08:00' }, maxPerHour: 2 } });
  const chats = [{ name: 'ck-h-ordinary', promptUndelivered: true }, { name: 'ck-h-urgent', createdBy: { scope: 'hermes' } }];
  f.write('chats.json', chats);
  await until(() => f.state().buffer?.some(e => e.type === 'chat.prompt_undelivered'));
  assert.equal(f.events().length, 0);
  const urgent = at => f.write('sessions/urgent.json', { sessionId: 'urgent', chatName: 'ck-h-urgent', state: 'needs_you',
    lastActivityAt: Date.now(), needsYou: { notification_type: 'permission_prompt', message: 'Proceed?', at } });
  urgent(1);
  await until(() => f.events().some(e => e.type === 'chat.needs_you'));
  assert.equal(f.events()[0].ts, new Date(NIGHT).toISOString(), 'urgent event bypasses quiet hours with env clock');
  await f.approval();
  await until(() => f.events().some(e => e.type === 'approval.pending'));
  assert.equal(f.events().find(e => e.type === 'approval.pending').ts, new Date(NIGHT).toISOString());
  const morning = Date.parse('2030-01-01T09:00:00Z'); f.setClock(morning);
  await until(() => f.events().some(e => e.type === 'digest'));
  const digest = f.events().find(e => e.type === 'digest');
  assert.equal(digest.ts, new Date(morning).toISOString());
  assert.equal(digest.data.events.length, 1);
  assert.equal(digest.data.events[0].type, 'chat.prompt_undelivered');
  chats.push({ name: 'ck-h-second', promptUndelivered: true }); f.write('chats.json', chats);
  await until(() => f.events().some(e => e.chat === 'ck-h-second'));
  chats.push({ name: 'ck-h-limited', promptUndelivered: true }); f.write('chats.json', chats);
  await until(() => f.state().buffer?.some(e => e.chat === 'ck-h-limited'));
  assert.equal(f.events().filter(e => e.chat === 'ck-h-limited').length, 0);
  urgent(2);
  await until(() => f.events().filter(e => e.type === 'chat.needs_you').length === 2);
  assert.equal(f.events().at(-1).ts, new Date(morning).toISOString(), 'urgent bypass survives the ordinary rate cap');
  assert.equal(f.events().filter(e => e.type === 'digest').length, 1);
  assert.equal(f.errors().includes('EVENTS_TEST_ENV_IGNORED'), false);
});

test('real server passes test clock and shortened debounce to EventSources', async t => {
  const f = await fixture(t, { peer: true });
  const source = () => read(path.join(f.dir, 'events-hermes-sources.json'), {});
  await until(() => source().peers?.laptop?.candidate);
  assert.equal(source().peers.laptop.candidate.since, NIGHT);
  f.setClock(NIGHT + 999); await sleep(1200);
  assert.equal(f.events().filter(e => e.type === 'peer.offline').length, 0);
  f.setClock(NIGHT + 1001);
  await until(() => f.events().some(e => e.type === 'peer.offline'));
  assert.equal(f.events().find(e => e.type === 'peer.offline').ts, new Date(NIGHT + 1001).toISOString());
  f.setClock(NIGHT + 10000); await sleep(1200);
  assert.equal(f.events().filter(e => e.type === 'peer.offline').length, 1);
});
