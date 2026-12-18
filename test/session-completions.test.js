'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { HermesEvents } = require('../events-hermes');
const transport = require('../session-completions');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-sweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'sessions'));
  const options = { stateDir: dir, policy: { quietHours: null, maxPerHour: 10000 } };
  const events = new HermesEvents(options);
  events.observe([]);
  const file = path.join(dir, 'sessions', 'one.json');
  const session = { sessionId: 'one', chatName: 'ck-h-one', state: 'idle', completionLog: true };
  fs.writeFileSync(file, JSON.stringify(session));
  return { dir, file, session, events, options };
}
const lines = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);

test('reused live PID locks expire at 30 seconds; recent live locks remain owned', t => {
  const { file } = fixture(t);
  const lock = file + '.lock';
  fs.writeFileSync(lock, String(process.pid));
  let old = new Date(Date.now() - 6000);
  fs.utimesSync(lock, old, old);
  assert.equal(transport.lockSession(file, 0), null);
  old = new Date(Date.now() - 31000);
  fs.utimesSync(lock, old, old);
  const release = transport.lockSession(file, 0);
  assert.equal(typeof release, 'function');
  release();
  assert.equal(fs.existsSync(lock), false);
});

test('sweeps list once, never reread unchanged logs, and serialize state once', t => {
  const f = fixture(t);
  transport.appendCompletion(f.file, { id: 'a', at: 1 });
  transport.appendPrompt(f.file, { id: 'p', at: 1 });
  f.events.observe([f.session]);
  const readdir = fs.readdirSync, read = fs.readSync, readFile = fs.readFileSync, stringify = JSON.stringify;
  let listings = 0, reads = 0, serializations = 0;
  fs.readdirSync = function(...args) { listings++; return readdir.apply(this, args); };
  fs.readSync = function(...args) { reads++; return read.apply(this, args); };
  fs.readFileSync = function(file, ...args) {
    if (String(file).includes('.jsonl')) reads++;
    return readFile.call(this, file, ...args);
  };
  JSON.stringify = function(value, ...args) {
    if (value === f.events.state) serializations++;
    return stringify.call(this, value, ...args);
  };
  try { f.events.observe([f.session]); }
  finally { fs.readdirSync = readdir; fs.readSync = read; fs.readFileSync = readFile; JSON.stringify = stringify; }
  assert.equal(listings, 1);
  assert.equal(reads, 0);
  assert.equal(serializations, 1);
  transport.appendCompletion(f.file, { id: 'b', at: 2 });
  f.events.observe([f.session]);
  assert.deepEqual(f.events._records().map(e => e.data.gap || e.type), ['chat.finished', 'chat.finished']);
});

test('compacted cursor IDs shrink to the retained tail, survive restart and deduplicate copies', t => {
  const f = fixture(t);
  for (let batch = 0; batch < 5; batch++) {
    for (let i = 0; i < 220; i++) transport.appendCompletion(f.file, { id: `${batch}-${i}`, at: i });
    for (let i = 0; i < 3; i++) f.events.observe([f.session]);
    assert.equal(Object.keys(f.events.state.episodes.one.completionCursor.ids).length, 100);
    assert.equal(f.events._records().length, (batch + 1) * 220);
  }
  const restarted = new HermesEvents(f.options);
  restarted.observe([f.session]);
  transport.appendCompletion(f.file, { id: '4-219', at: 219 });
  restarted.observe([f.session]);
  assert.equal(restarted._records().length, 1100);
});

test('late retired completion IDs stay deduplicated after the retired inode is removed', t => {
  const f = fixture(t), log = transport.logPath(f.file);
  for (let i = 0; i < 220; i++) transport.appendCompletion(f.file, { id: 'done-' + i, at: i });
  const lease = log + '.writer-' + process.pid + '-paused';
  fs.writeFileSync(lease, '');
  const fd = fs.openSync(log, 'a');
  f.events.observe([f.session]);
  fs.writeSync(fd, JSON.stringify({ id: 'late', at: 999 }) + '\n');
  fs.closeSync(fd); fs.unlinkSync(lease);
  f.events.observe([f.session]);
  f.events.observe([f.session]);
  assert.equal(f.events._records().length, 221);
  const restarted = new HermesEvents(f.options);
  transport.appendCompletion(f.file, { id: 'late', at: 1000 });
  restarted.observe([f.session]);
  assert.equal(restarted._records().length, 221);
});

test('rename-only completion crash retains recent IDs for repeated Stop retries', t => {
  const f = fixture(t), log = transport.logPath(f.file);
  transport.appendCompletion(f.file, { id: 'latest-turn', at: 1 });
  f.events.observe([f.session]);
  fs.renameSync(log, log + '.retired-crash');
  f.events.observe([f.session]);
  f.events.observe([f.session]);
  transport.appendCompletion(f.file, { id: 'latest-turn', at: 2 });
  const restarted = new HermesEvents(f.options);
  restarted.observe([f.session]);
  assert.equal(restarted._records().length, 1);
});

test('upgrade prunes historical boolean IDs without replaying the retained log', t => {
  const f = fixture(t);
  transport.appendCompletion(f.file, { id: 'retained', at: 1 });
  const old = transport.readCompletions(f.file).cursor;
  delete old.idSeq;
  old.ids = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['old-' + i, true]));
  old.ids.retained = true;
  const read = transport.readCompletions(f.file, old);
  assert.deepEqual(read.records, []);
  assert.deepEqual(Object.keys(read.cursor.ids), ['retained']);
  assert.equal(typeof read.cursor.ids.retained, 'number');
});

test('compaction cache invalidates for size, mtime and equal-size inode replacement', t => {
  const f = fixture(t), log = transport.promptsPath(f.file);
  transport.appendPrompt(f.file, { id: 'first', at: 1 });
  f.events.observe([f.session]);
  const readFile = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function(file, ...args) {
    if (file === log) reads++;
    return readFile.call(this, file, ...args);
  };
  try {
    f.events.observe([f.session]);
    assert.equal(reads, 0);
    const stat = fs.statSync(log);
    fs.utimesSync(log, stat.atime, new Date(stat.mtimeMs + 1000));
    f.events.observe([f.session]);
    assert.equal(reads, 1);
    transport.appendPrompt(f.file, { id: 'second', at: 2 });
    f.events.observe([f.session]);
    assert.equal(reads, 2);
    const bytes = readFile(log), previous = fs.statSync(log);
    fs.renameSync(log, log + '.external');
    fs.writeFileSync(log, bytes);
    fs.utimesSync(log, previous.atime, previous.mtime);
    f.events.observe([f.session]);
    assert.equal(reads, 3);
  } finally { fs.readFileSync = readFile; }
});

test('prompt compaction keeps the unmatched prompt plus margin and real Stop finishes it once', t => {
  const f = fixture(t);
  for (let i = 0; i < 230; i++) transport.appendPrompt(f.file, { id: 'prompt-' + i, at: i });
  f.events.observe([f.session]);
  f.events.observe([f.session]);
  const log = transport.promptsPath(f.file);
  assert.equal(lines(log).length, 10);
  assert.equal(fs.statSync(log).mode & 0o777, 0o600);
  assert.equal(transport.lastPrompt(f.file).id, 'prompt-229');
  assert.equal(fs.readdirSync(path.dirname(log)).filter(n => n.includes('.retired-')).length, 0);
  for (let i = 0; i < 2; i++) execFileSync(process.execPath, [path.join(__dirname, '../session-hook.js')], {
    input: JSON.stringify({ session_id: 'one', hook_event_name: 'Stop', last_assistant_message: 'Done' }),
    env: { ...process.env, COCKPIT_DIR: f.dir, CK_CHAT: 'ck-h-one' },
  });
  const restarted = new HermesEvents(f.options);
  restarted.observe([JSON.parse(fs.readFileSync(f.file))]);
  assert.deepEqual(restarted._records().map(e => e.data.output), ['Done']);
});

test('prompt compaction preserves late retired writers and never overwrites a new submission', t => {
  for (const newSubmission of [false, true]) {
    const f = fixture(t), log = transport.promptsPath(f.file);
    for (let i = 0; i < 210; i++) transport.appendPrompt(f.file, { id: 'prompt-' + i, at: i });
    const lease = log + '.writer-' + process.pid + '-paused';
    let fd;
    const rename = fs.renameSync;
    fs.renameSync = function(from, to) {
      // Register after the sweep's directory snapshot, just before retirement.
      if (from === log) { fs.writeFileSync(lease, ''); fd = fs.openSync(log, 'a'); }
      const result = rename.call(this, from, to);
      if (from === log && newSubmission) transport.appendPrompt(f.file, { id: 'current', at: 1 });
      return result;
    };
    try { f.events.observe([f.session]); }
    finally { fs.renameSync = rename; }
    fs.writeSync(fd, JSON.stringify({ id: 'late', at: 999 }) + '\n');
    assert.equal(transport.lastPrompt(f.file).id, newSubmission ? 'current' : 'late');
    f.events.observe([f.session]);
    assert.equal(fs.readdirSync(path.dirname(log)).filter(n => n.includes('.retired-')).length, 1);
    fs.closeSync(fd); fs.unlinkSync(lease);
    const restarted = new HermesEvents(f.options);
    restarted.observe([f.session]);
    assert.equal(transport.lastPrompt(f.file).id, newSubmission ? 'current' : 'late');
    assert.equal(fs.readdirSync(path.dirname(log)).filter(n => n.includes('.retired-')).length, 0);
  }
});

test('prompt retirement recovers a crash after rename before tail publication', t => {
  const f = fixture(t), log = transport.promptsPath(f.file);
  transport.appendPrompt(f.file, { id: 'unmatched', at: 1 });
  fs.renameSync(log, log + '.retired-crash');
  assert.equal(transport.lastPrompt(f.file).id, 'unmatched');
  new HermesEvents(f.options).observe([f.session]);
  assert.equal(transport.lastPrompt(f.file).id, 'unmatched');
  assert.equal(lines(log).length, 1);
});

test('300-session steady sweep stays below 30ms', t => {
  const f = fixture(t);
  const sessions = Array.from({ length: 300 }, (_, i) => ({ ...f.session, sessionId: 'bench-' + i }));
  for (const session of sessions) {
    const file = path.join(f.dir, 'sessions', session.sessionId + '.json');
    fs.writeFileSync(file, JSON.stringify(session));
    for (let i = 0; i < 10; i++) {
      transport.appendCompletion(file, { id: 'done-' + i, at: i });
      transport.appendPrompt(file, { id: 'prompt-' + i, at: i });
    }
  }
  f.events.observe(sessions);
  const samples = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    f.events.observe(sessions);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  t.diagnostic(`300 sessions, 10 completions/prompts each; sweep median=${median.toFixed(2)}ms max=${samples.at(-1).toFixed(2)}ms loadavg=${os.loadavg().join(' ')}`);
  assert.ok(median < 30, `300-session sweep median ${median.toFixed(2)}ms exceeds 30ms`);
});
