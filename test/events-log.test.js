const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createEventsLog } = require('../events-log.js');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

// The pre-cache server implementation: the golden every read is compared against.
function reference(file, since) {
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return [];
    const events = [];
    for (const line of content.split('\n')) {
      try { const evt = JSON.parse(line); if (!since || evt.timestamp > since) events.push(evt); } catch (e) {}
    }
    return events;
  } catch (e) { return []; }
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-events-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'events.jsonl') };
}
const line = (i, extra) => JSON.stringify({ type: 'tool_call', tool: 'Bash', sessionId: 's' + (i % 3), timestamp: 1000 + i, note: 'é'.repeat(i % 5), ...extra }) + '\n';

test('incremental reads match a full parse through appends, partial lines, garbage and since', t => {
  const { file } = fixture(t);
  const log = createEventsLog(file);
  assert.deepEqual(log.read(0), []);
  fs.writeFileSync(file, '');
  assert.deepEqual(log.read(0), reference(file, 0));
  fs.appendFileSync(file, line(1) + line(2) + 'not json\n\n' + 'null\n' + '7\n');
  for (const since of [0, 1001, 5000]) assert.deepEqual(log.read(since), reference(file, since));
  const half = line(3);
  fs.appendFileSync(file, half.slice(0, 20));
  assert.deepEqual(log.read(0), reference(file, 0));
  fs.appendFileSync(file, half.slice(20, -1));
  assert.deepEqual(log.read(0), reference(file, 0), 'an unterminated final line counts once it parses');
  fs.appendFileSync(file, '\n' + line(4));
  for (const since of [0, 1002]) assert.deepEqual(log.read(since), reference(file, since));
  const multibyte = Buffer.from(line(9));
  const split = multibyte.indexOf(Buffer.from('é')) + 1;
  fs.appendFileSync(file, multibyte.subarray(0, split));
  log.read(0);
  fs.appendFileSync(file, multibyte.subarray(split));
  assert.deepEqual(log.read(0), reference(file, 0), 'a UTF-8 sequence split across reads survives');
});

test('only appended bytes are read after the first parse', t => {
  const { file } = fixture(t);
  fs.writeFileSync(file, Array.from({ length: 200 }, (_, i) => line(i)).join(''));
  const log = createEventsLog(file);
  log.read(0);
  const reads = [], readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    reads.push(length);
    return readSync(fd, buffer, offset, length, position);
  });
  log.read(0);
  assert.deepEqual(reads, [], 'an unchanged file is not read');
  fs.appendFileSync(file, line(500));
  assert.equal(log.read(0).length, 201);
  assert.deepEqual(reads, [Buffer.byteLength(line(500))]);
});

test('truncation, in-place rewrite and replacement re-read from the start', t => {
  const { dir, file } = fixture(t);
  const log = createEventsLog(file);
  fs.writeFileSync(file, line(1) + line(2) + line(3));
  log.read(0);
  fs.truncateSync(file, 0);
  assert.deepEqual(log.read(0), reference(file, 0));
  fs.appendFileSync(file, line(7));
  assert.deepEqual(log.read(0), reference(file, 0));
  const sameSize = line(12);
  fs.writeFileSync(file, sameSize);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(log.read(0), reference(file, 0), 'a same-size rewrite is detected by mtime');
  const other = path.join(dir, 'other');
  fs.writeFileSync(other, line(20) + line(21) + line(22) + line(23));
  fs.renameSync(other, file);
  assert.deepEqual(log.read(0), reference(file, 0), 'a replaced file is detected by inode');
  fs.unlinkSync(file);
  assert.deepEqual(log.read(0), []);
});

test('/api/events serves the same events as the full-parse implementation through growth and truncation', async t => {
  const { dir, file } = fixture(t);
  const now = Date.now();
  const write = (n, from) => Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'tool_call', tool: 'Read', sessionId: 'golden', timestamp: now - 1e6 + from + i, pad: 'x'.repeat(400) }) + '\n').join('');
  fs.writeFileSync(file, write(5000, 0));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: '/usr/bin/false' },
    stdio: 'ignore',
  });
  try {
    await waitForServer(base, server);
    const check = async (since, label) => {
      const expected = reference(file, 0).filter(e => !since || e.timestamp > since).slice(-100);
      const body = await (await fetch(`${base}/api/events?since=${since}`)).json();
      assert.deepEqual(body.events, expected, label);
    };
    await check(0, 'first poll');
    assert.ok(!fs.existsSync(file + '.1'), 'the log is never rotated');
    await check(now - 1e6 + 4950, 'since');
    fs.appendFileSync(file, write(5, 6000));
    await check(now - 1e6 + 4990, 'appended');
    fs.truncateSync(file, 0);
    fs.appendFileSync(file, write(3, 9000));
    await check(0, 'after truncation');
  } finally {
    await stopServer(server);
  }
});

test('a long log keeps every task_create across many appends', t => {
  const { file } = fixture(t);
  const log = createEventsLog(file);
  const creates = [];
  for (let batch = 0; batch < 200; batch++) {
    const lines = [];
    for (let i = 0; i < 100; i++) {
      const n = batch * 100 + i;
      if (i === 0) { creates.push(n); lines.push(JSON.stringify({ type: 'task_create', task: 'T' + n, sessionId: 's', timestamp: n }) + '\n'); }
      else lines.push(line(n));
    }
    fs.appendFileSync(file, lines.join(''));
    log.read(0);
  }
  const events = log.read(0);
  assert.equal(events.length, 20000);
  assert.deepEqual(events.filter(e => e.type === 'task_create').map(e => e.timestamp), creates);
  assert.deepEqual(events, reference(file, 0));
});
