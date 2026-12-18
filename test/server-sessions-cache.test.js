const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-sessions-cache-'));
const sessionsDir = path.join(state, 'sessions');
fs.mkdirSync(sessionsDir);
fs.writeFileSync(path.join(sessionsDir, 'one.json'), JSON.stringify({
  sessionId: 'one',
  state: 'running',
  lastActivityAt: Date.now(),
}));
fs.writeFileSync(path.join(sessionsDir, 'waiting.json'), JSON.stringify({
  sessionId: 'waiting', chatName: 'ck-waiting', state: 'needs_you',
  needsYou: { at: 123 }, lastActivityAt: Date.now(),
}));

const originalCreateServer = http.createServer;
const originalReaddirSync = fs.readdirSync;
const originalReadFileSync = fs.readFileSync;
const originalSetInterval = global.setInterval;
let handler;
let sessionReads = 0;
let sessionFileReads = 0;
let captures = 0;

process.env.COCKPIT_DIR = state;
process.env.AGENT_DASHBOARD_PORT = '4953';
process.env.CK_CCUSAGE_CMD = '/usr/bin/false';

fs.readdirSync = (...args) => {
  if (args[0] === sessionsDir) sessionReads++;
  return originalReaddirSync(...args);
};
fs.readFileSync = (...args) => {
  if (typeof args[0] === 'string' && path.dirname(args[0]) === sessionsDir) sessionFileReads++;
  return originalReadFileSync(...args);
};
const chats = require('../chats.js');
const originalScreen = chats.screen, originalScreenAsync = chats.screenAsync, originalListChats = chats.listChats;
// ck-waiting is a live, open chat unless a test says otherwise.
let liveChats = [{ name: 'ck-waiting', alive: true }];
chats.listChats = () => liveChats;
const pane = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
chats.screen = () => { captures++; syncCaptures++; return pane; };
chats.screenAsync = async () => { captures++; return pane; };
let syncCaptures = 0;
http.createServer = callback => {
  handler = callback;
  return { listening: false, on() { return this; }, listen() { return this; } };
};
global.setInterval = (callback, delay, ...args) => {
  const timer = originalSetInterval(callback, delay, ...args);
  timer.unref();
  return timer;
};

// Route-only harness: model the successful bind's configuration phase without
// starting background jobs, transport, or PID ownership in this unit process.
const Module = require('module');
const serverFile = require.resolve('../server.js');
const serverModule = new Module(serverFile, module);
serverModule.filename = serverFile;
serverModule.paths = Module._nodeModulePaths(path.dirname(serverFile));
serverModule._compile(fs.readFileSync(serverFile, 'utf8') + '\ninitializeConfig();\n', serverFile);
http.createServer = originalCreateServer;
global.setInterval = originalSetInterval;

after(() => {
  fs.readdirSync = originalReaddirSync;
  fs.readFileSync = originalReadFileSync;
  chats.screen = originalScreen;
  chats.screenAsync = originalScreenAsync;
  chats.listChats = originalListChats;
  http.createServer = originalCreateServer;
  global.setInterval = originalSetInterval;
  fs.rmSync(state, { recursive: true, force: true });
});

function requestSessions(url = '/api/sessions') {
  const response = { status: 0, body: '' };
  const req = {
    socket: { localPort: 4953 },
    url,
    method: 'GET',
    httpVersion: '1.1',
    headers: { host: 'localhost:4953' },
  };
  const res = {
    setHeader() {},
    writeHead(status) { response.status = status; },
    end(body = '') { response.body = String(body); },
  };
  return Promise.resolve(handler(req, res)).then(() => response);
}

test('binding reselects across an off-loop capture while a second buildSessions request reuses the TTL cache', async () => {
  sessionReads = 0;
  sessionFileReads = 0;
  captures = 0;
  syncCaptures = 0;
  const first = await requestSessions();
  assert.equal(sessionReads, 6, 'warm-up listing, selection before and after capture, build stamp and listing, cache check');
  // Listings (warm-up, build) reuse stat-validated parses; every binding read re-reads both files.
  assert.equal(sessionFileReads, 8, 'two listing parses plus three uncached binding reads of both files');
  assert.equal(captures, 1);
  assert.equal(syncCaptures, 0, 'the build never captures a pane synchronously');
  const second = await requestSessions();

  assert.equal(first.status, 200);
  assert.ok(JSON.parse(first.body).some(session => session.sessionId === 'one'));
  assert.equal(second.body, first.body);
  assert.equal(sessionReads, 7, 'a cached request only lists (and stats) the session files to check its stamp');
  assert.equal(sessionFileReads, 8, 'cached request adds no session file reads');
  assert.equal(captures, 1);
  assert.equal(JSON.parse(first.body).find(session => session.sessionId === 'waiting').pending.kind, 'permission');
});

test('a session file written inside the cache window is never answered from the older build', async () => {
  const before = JSON.parse((await requestSessions()).body).find(session => session.sessionId === 'one');
  assert.equal(before.state, 'running');
  fs.writeFileSync(path.join(sessionsDir, 'one.json'), JSON.stringify({ sessionId: 'one', state: 'idle', lastActivityAt: Date.now() + 5 }));
  const after = JSON.parse((await requestSessions()).body).find(session => session.sessionId === 'one');
  assert.equal(after.state, 'idle', 'the hook write that the stream announced is in the very next read');
});

test('the stream and the sessions cache share one stamp, Codex attention included', () => {
  // A broadcast for an attention change must never be answered from a build cached before it.
  const source = fs.readFileSync(serverFile, 'utf8');
  assert.match(source, /sessions: \(\) => \{.*return sessionsStamp\(\); \},/);
  assert.match(source, /const filesStamp = \(\) => sessionFiles\(\)[^;]*_codexAttention/);
  assert.match(source, /const sessionsStamp = \(\) => filesStamp\(\)/);
  assert.match(source, /_sessionsCache\.stamp === sessionsStamp\(\)/);
});

test('a waiting chat whose pane capture failed is never served from cache as "no card"', async () => {
  // Under load the first capture can time out (1.5 s). That read cannot show the card, but the next one must.
  fs.writeFileSync(path.join(sessionsDir, 'waiting.json'), JSON.stringify({
    sessionId: 'waiting', chatName: 'ck-waiting', state: 'needs_you', needsYou: { at: 456 }, lastActivityAt: Date.now() + 10,
  }));
  chats.screenAsync = async () => { captures++; throw Object.assign(new Error('timed out'), { killed: true, code: null }); };
  const failed = JSON.parse((await requestSessions()).body).find(session => session.sessionId === 'waiting');
  assert.equal(failed.pending, undefined, 'an unreadable pane shows no card');
  chats.screenAsync = async () => { captures++; return pane; };
  const next = JSON.parse((await requestSessions()).body).find(session => session.sessionId === 'waiting');
  assert.equal(next.pending?.kind, 'permission', 'the very next read shows the card');
});

const waitingSession = at => fs.writeFileSync(path.join(sessionsDir, 'waiting.json'), JSON.stringify({
  sessionId: 'waiting', chatName: 'ck-waiting', state: 'needs_you', needsYou: { at }, lastActivityAt: Date.now() + at,
}));
const timedOut = async () => { captures++; throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', code: null }); };
const waitingCard = async url => JSON.parse((await requestSessions(url)).body).find(session => session.sessionId === 'waiting');

test('the request that waited on a slow pane uses its own build; only the next request retries', async () => {
  waitingSession(789);
  chats.screenAsync = timedOut;
  const syncBefore = syncCaptures;
  const events = await requestSessions('/api/events');
  assert.equal(events.status, 200);
  assert.equal(syncCaptures, syncBefore, '/api/events reused the warmed build instead of capturing again synchronously');
  chats.screenAsync = async () => { captures++; return pane; };
  assert.equal((await waitingCard()).pending?.kind, 'permission', 'the next request retried and shows the card');
});

test('a stale needs_you file for a dead chat never keeps panes unverified, so the cache works again', async () => {
  waitingSession(901);
  chats.screenAsync = timedOut;
  assert.equal((await waitingCard()).pending, undefined);
  liveChats = [{ name: 'ck-waiting', alive: false, closed: Date.now() }]; // closed; its leftover file still says needs_you
  await new Promise(resolve => setTimeout(resolve, 2600)); // the server's liveness sample lives 2.5 s
  chats.screen = () => { captures++; syncCaptures++; throw Object.assign(new Error('timed out'), { killed: true, code: 'ETIMEDOUT' }); };
  await waitingCard();
  const before = captures + syncCaptures, body = (await requestSessions()).body;
  assert.equal((await requestSessions()).body, body);
  assert.equal(captures + syncCaptures, before, 'served from cache: no capture loop for a dead chat');
  // A fresh build (the file changed) still never reads the dead chat's pane, in warm-up or in the build.
  waitingSession(902);
  assert.equal((await waitingCard()).pending, undefined);
  assert.equal(captures + syncCaptures, before, 'warm-up and build share one rule: a dead chat gets no capture at all');
  chats.screen = () => { captures++; syncCaptures++; return pane; };
  chats.screenAsync = async () => { captures++; return pane; };
  liveChats = [{ name: 'ck-waiting', alive: true }];
});

test('a tmux non-zero exit (no such pane) is an answer, never an unverified pane', async () => {
  await new Promise(resolve => setTimeout(resolve, 2600));
  waitingSession(1001);
  chats.screenAsync = async () => { captures++; throw Object.assign(new Error("can't find pane"), { code: 1 }); };
  chats.screen = () => { captures++; syncCaptures++; throw Object.assign(new Error("can't find pane"), { status: 1 }); };
  assert.equal((await waitingCard()).pending, undefined);
  const before = captures;
  await waitingCard();
  assert.equal(captures, before, 'the next read is served from cache, not re-captured');
  chats.screen = () => { captures++; syncCaptures++; return pane; };
  chats.screenAsync = async () => { captures++; return pane; };
});

test('a session file written while a build runs is never served from that build', async () => {
  const originalReconcile = chats.reconcileStartup;
  let wrote = false;
  chats.reconcileStartup = (...args) => {
    if (!wrote) { wrote = true; fs.writeFileSync(path.join(sessionsDir, 'one.json'), JSON.stringify({ sessionId: 'one', state: 'idle', lastActivityAt: Date.now() + 50 })); }
    return originalReconcile(...args);
  };
  try {
    fs.writeFileSync(path.join(sessionsDir, 'one.json'), JSON.stringify({ sessionId: 'one', state: 'running', lastActivityAt: Date.now() + 40 }));
    await requestSessions();                       // this build read one.json before the write landed
    const next = JSON.parse((await requestSessions()).body).find(session => session.sessionId === 'one');
    assert.equal(next.state, 'idle', 'the write that landed mid-build is in the next read');
  } finally { chats.reconcileStartup = originalReconcile; }
});
