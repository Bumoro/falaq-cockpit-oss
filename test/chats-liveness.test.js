const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-liveness-'));
  const stub = path.join(dir, 'tmux-stub');
  const log = path.join(dir, 'calls');
  const originalEnv = { COCKPIT_DIR: process.env.COCKPIT_DIR, CK_TMUX_BIN: process.env.CK_TMUX_BIN };
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  delete require.cache[require.resolve('../chats.js')];
  const chats = require('../chats.js');
  const setStub = body => fs.writeFileSync(stub,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\n${body}\n`, { mode: 0o755 });
  const register = records => fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify(records));
  const cleanups = [];
  t.after(() => {
    for (const cleanup of cleanups) cleanup();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, stub, log, chats, setStub, register, cleanups };
}

test('a slow tmux after success preserves live names and listChats alive booleans', async t => {
  const { chats, setStub, register } = fixture(t);
  register([{ name: 'ck-live' }]);
  setStub('echo ck-live');
  assert.equal((await chats.refreshLiveSessions()).has('ck-live'), true);
  // exec replaces the shell, so the timeout kills the sleeper without orphaning it.
  setStub('exec sleep 2');
  assert.equal(chats.isAlive('ck-live', { fresh: true }), true);
  assert.equal(chats.liveSessionNames().has('ck-live'), true);
  assert.equal(chats.listChats()[0].alive, true);
});

for (const message of [
  'no server running on /tmp/tmux-test/default',
  'error connecting to /tmp/tmux-test/default (No such file or directory)',
]) {
  test(`confirmed missing tmux server produces an empty set: ${message}`, async t => {
    const { chats, setStub, register } = fixture(t);
    register([{ name: 'ck-live' }]);
    setStub('echo ck-live');
    assert.equal((await chats.refreshLiveSessions()).has('ck-live'), true);
    setStub(`echo '${message}' >&2\nexit 1`);
    assert.equal(chats.isAlive('ck-live', { fresh: true }), false);
    assert.deepEqual([...chats.liveSessionNames()], []);
    assert.equal(chats.listChats()[0].alive, false);
    setStub('echo ck-live');
    await chats.refreshLiveSessions();
    setStub(`echo '${message}' >&2\nexit 1`);
    assert.deepEqual([...await chats.refreshLiveSessions()], [], 'the async probe classifies it the same way');
  });
}

for (const [label, body] of [
  ['timeout', 'exec sleep 2'],
  ['unexplained exit 1', 'exit 1'],
  ['permission error', "echo 'error connecting to /tmp/tmux-test/default (Permission denied)' >&2\nexit 1"],
  ['no-server text with wrong exit status', "echo 'no server running on /tmp/tmux-test/default' >&2\nexit 2"],
]) {
  test(`cold ${label} leaves liveness unknown`, async t => {
    const { chats, setStub } = fixture(t);
    setStub(body);
    assert.equal(chats.liveSessionNames({ fresh: true }), null);
    const other = fixture(t);
    other.setStub(body);
    assert.equal(await other.chats.refreshLiveSessions(), null);
    assert.equal(other.chats.liveSessionNames(), null);
  });
}

test('unknown cold liveness keeps the always-present alive boolean for registered chats', t => {
  const { chats, setStub, register } = fixture(t);
  register([{ name: 'ck-open' }, { name: 'ck-closed', closed: Date.now() }]);
  setStub('exit 1');
  assert.deepEqual(chats.listChats().map(chat => chat.alive), [true, false]);
});

test('resume refuses unknown cold liveness without launching another pane', async t => {
  const { chats, setStub, register, log } = fixture(t);
  register([{ name: 'ck-live', provider: 'claude' }]);
  setStub('exit 1');
  const error = await new Promise(resolve => chats.resumeChat('ck-live', resolve));
  assert.equal(error.status, 503);
  assert.match(error.message, /liveness unavailable/);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['list-sessions']);
});

test('failed refresh retains successful names until backoff permits recovery', t => {
  const { chats, setStub } = fixture(t);
  const originalNow = Date.now;
  let now = 10000;
  Date.now = () => now;
  try {
    setStub('echo ck-live');
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-live']);
    now += 1001;
    setStub('exit 1');
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-live']);
    setStub('echo ck-recovered');
    now += 1999;
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-live']);
    now += 1;
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-recovered']);
  } finally {
    Date.now = originalNow;
  }
});

for (const warm of [false, true]) {
  test(`/api/sessions preserves registered chat liveness during a ${warm ? 'warm' : 'cold'} tmux timeout`, async t => {
    const { dir, stub, log, setStub, register } = fixture(t);
    register([{ name: 'ck-live', provider: 'claude' }]);
    fs.mkdirSync(path.join(dir, 'sessions'));
    fs.writeFileSync(path.join(dir, 'sessions', 'live.json'), JSON.stringify({
      sessionId: 'live', chatName: 'ck-live', state: 'idle', lastActivityAt: Date.now(),
    }));
    setStub(warm ? 'echo ck-live' : 'exec sleep 2');
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, COCKPIT_DIR: dir, CK_TMUX_BIN: stub,
        AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TEST_CMD: 'sleep 5' },
      stdio: 'ignore',
    });
    try {
      await waitForServer(base, server);
      async function readSession() {
        const response = await fetch(`${base}/api/sessions`);
        assert.equal(response.status, 200);
        const session = (await response.json()).find(row => row.sessionId === 'live');
        assert.ok(session, 'registered session is included');
        assert.equal(session.chatAlive, true, 'chatAlive remains an always-present boolean');
      }
      const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0;
      // Cold: startup already probes, so any logged probe counts. Warm: only probes after the stub change.
      let callsBefore = 0;
      if (warm) {
        await readSession();
        setStub('exec sleep 2');
        callsBefore = calls();
        // Expire both the 1 s tmux cache and the server's 2.5 s cache.
        await new Promise(resolve => setTimeout(resolve, 2700));
      }
      await readSession();
      for (let i = 0; i < 40 && calls() <= callsBefore; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(calls() > callsBefore, 'the slow tmux stub was actually probed');
      const token = await (await fetch(`${base}/api/token`)).text();
      const response = await fetch(`${base}/api/chats`, { headers: { 'x-cockpit-token': token } });
      assert.equal(response.status, 200);
      const chat = (await response.json()).find(row => row.name === 'ck-live');
      assert.ok(chat);
      assert.equal(chat.alive, true);
    } finally {
      await stopServer(server);
    }
  });
}

test('rapid fresh callers share one slow probe per backoff window', t => {
  const { chats, setStub, log } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  setStub('exec sleep 2');
  assert.equal(chats.liveSessionNames({ fresh: true }), null);
  for (let i = 0; i < 20; i++) {
    assert.equal(chats.isAlive('ck-live', { fresh: true }), true);
    assert.equal(chats.liveSessionNames(), null);
  }
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['list-sessions']);
  now += 2000;
  assert.equal(chats.isAlive('ck-live', { fresh: true }), true);
  assert.equal(chats.liveSessionNames(), null);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['list-sessions', 'list-sessions']);
});

test('retry delays grow to 10s, reset on success, and stale names become unknown after 60s', t => {
  const { chats, setStub, log, register } = fixture(t);
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  register([{ name: 'ck-missing' }]);
  setStub('echo ck-live');
  chats.liveSessionNames({ fresh: true });
  now += 1000;
  setStub('exit 1');
  for (const delay of [2000, 4000, 8000, 10000, 10000]) {
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-live']);
    const count = fs.readFileSync(log, 'utf8').length;
    now += delay - 1;
    assert.equal(chats.isAlive('ck-missing', { fresh: true }), false);
    assert.equal(fs.readFileSync(log, 'utf8').length, count);
    now++;
  }
  now = 69000;
  assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-live']);
  const count = fs.readFileSync(log, 'utf8').length;
  now = 70000;
  assert.equal(chats.liveSessionNames({ fresh: true }), null);
  assert.equal(chats.isAlive('ck-missing', { fresh: true }), true);
  assert.equal(chats.listChats()[0].alive, true);
  assert.equal(fs.readFileSync(log, 'utf8').length, count, 'staleness expires even during backoff');
  now = 79000;
  setStub('echo ck-recovered');
  assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-recovered']);
  now += 1000;
  setStub('exit 1');
  chats.liveSessionNames({ fresh: true });
  now += 2000;
  setStub('echo ck-reset');
  assert.deepEqual([...chats.liveSessionNames({ fresh: true })], ['ck-reset'], 'success resets retry delay to 2s');
});

for (const launch of ['create', 'resume']) {
  test(`${launch}: absent then successful launch remains alive through a slow probe; successful kill removes it`, async t => {
    const { chats, setStub, register, dir, cleanups } = fixture(t);
    const name = 'ck-resume';
    const transcriptPath = path.join(dir, '0f2c1a4e-7b3d-4c55-9a10-1234567890ab.jsonl');
    fs.writeFileSync(transcriptPath, '{}\n');
    register(launch === 'resume' ? [{ name, provider: 'claude', model: 'opus', effort: 'medium', cwd: os.homedir(), transcriptPath }] : []);
    setStub('exit 0');
    assert.deepEqual([...chats.liveSessionNames({ fresh: true })], []);
    const chat = await new Promise((resolve, reject) => {
      const cb = (err, value) => err ? reject(err) : resolve(value);
      if (launch === 'resume') chats.resumeChat(name, cb);
      else chats.createChat({ cwd: os.homedir(), model: 'opus', effort: 'medium' }, cb);
    });
    cleanups.push(() => { setStub('exit 0'); chats.killChat(chat.name); });
    setStub('if [ "$1" = list-sessions ]; then exec sleep 2; fi\nexit 0');
    assert.equal(chats.isAlive(chat.name, { fresh: true }), true);
    assert.equal(chats.liveSessionNames().has(chat.name), true);
    assert.equal(chats.listChats().find(c => c.name === chat.name).alive, true);
    // A failed kill must not erase the known live name.
    setStub('exit 1');
    chats.killChat(chat.name);
    assert.equal(chats.isAlive(chat.name), true);
    setStub('exit 0');
    chats.killChat(chat.name);
    assert.equal(chats.isAlive(chat.name), false);
  });
}

test('an expired sample is served at once while one async probe refreshes it', async t => {
  const { chats, setStub, register, log } = fixture(t);
  register([{ name: 'ck-live' }]);
  setStub('echo ck-live');
  await chats.refreshLiveSessions();
  setStub('sleep 0.4\necho ck-next');
  await new Promise(resolve => setTimeout(resolve, 1050));
  const callsBefore = fs.readFileSync(log, 'utf8').trim().split('\n').length;
  const started = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) {
    assert.deepEqual([...chats.liveSessionNames()], ['ck-live']);
    assert.equal(chats.listChats()[0].alive, true);
  }
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 100, 'polls never wait for tmux');
  assert.deepEqual([...await chats.refreshLiveSessions()], ['ck-next']);
  assert.deepEqual([...chats.liveSessionNames()], ['ck-next']);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, callsBefore + 1, 'one probe for twenty polls');
});

test('a launch or synchronous probe during an async probe discards the older sample', async t => {
  const { chats, setStub, dir } = fixture(t);
  const names = path.join(dir, 'names');
  fs.writeFileSync(names, 'ck-a\n');
  setStub(`n=$(cat '${names}')\nsleep 0.3\nprintf '%s\\n' "$n"`);
  const inFlight = chats.refreshLiveSessions();
  await new Promise(resolve => setTimeout(resolve, 100));
  fs.writeFileSync(names, 'ck-a\nck-b\n');
  assert.equal(chats.isAlive('ck-b', { fresh: true }), true);
  assert.deepEqual([...await inFlight].sort(), ['ck-a', 'ck-b']);
  assert.deepEqual([...chats.liveSessionNames()].sort(), ['ck-a', 'ck-b']);
});

test('an async probe overtaken by a failed synchronous probe respects its backoff', async t => {
  const { chats, setStub, log } = fixture(t);
  setStub('echo ck-live');
  await chats.refreshLiveSessions();
  setStub('sleep 0.3\nexit 1');
  const inFlight = chats.refreshLiveSessions();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(chats.isAlive('ck-live', { fresh: true }), true, 'unknown keeps the last sample');
  const failedAt = Date.now();
  assert.deepEqual([...await inFlight], ['ck-live']);
  await new Promise(resolve => setTimeout(resolve, 200));
  const probes = () => fs.readFileSync(log, 'utf8').trim().split('\n').length;
  assert.equal(probes(), 3, 'no extra probe during backoff');
  await new Promise(resolve => setTimeout(resolve, Math.max(0, failedAt + 2100 - Date.now())));
  chats.liveSessionNames();
  await chats.refreshLiveSessions();
  assert.equal(probes(), 4, 'the retry delay stayed at 2 s instead of escalating twice');
});
