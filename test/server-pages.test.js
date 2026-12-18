const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-pages-route-'));
const originalCreateServer = http.createServer;
const originalSetInterval = global.setInterval;
let handler;

process.env.COCKPIT_DIR = state;
process.env.AGENT_DASHBOARD_PORT = '4988';
process.env.CK_CCUSAGE_CMD = '/usr/bin/false';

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
  http.createServer = originalCreateServer;
  global.setInterval = originalSetInterval;
  fs.rmSync(state, { recursive: true, force: true });
});

function request(pathname) {
  const response = { status: 0, headers: {}, body: '' };
  const req = { socket: { localPort: 4988 }, url: pathname, method: 'GET', headers: { host: 'localhost:4988' } };
  const res = {
    setHeader(name, value) { response.headers[name.toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      response.status = status;
      for (const [name, value] of Object.entries(headers)) response.headers[name.toLowerCase()] = value;
    },
    end(body = '') { response.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body); },
  };
  handler(req, res);
  return response;
}

test('friendly pages are routed while the old dashboard remains at /classic', () => {
  const cases = [
    ['/', 'new.html', /id="ck-nav"/],
    ['/home', 'home.html', /What do you want to do\?/],
    ['/help', 'help.html', /What “Needs you” means/],
    ['/classic', 'index.html', /Falaq Agent Dashboard/],
    ['/index.html', 'index.html', /Falaq Agent Dashboard/],
  ];

  for (const [url, file, marker] of cases) {
    const served = request(url);
    assert.equal(served.status, 200, url);
    assert.match(served.headers['content-type'], /^text\/html/, url);
    assert.equal(served.body, fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), url);
    assert.match(served.body, marker, url);
  }
});

test('notifier exposes read-only status for the live System section', () => {
  const served = request('/api/notify');
  assert.equal(served.status, 200);
  assert.match(served.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(served.body), { enabled: true, idleReason: 'missing-channel', lastSentAt: null, lastError: null });
});

test('chat page is served without a stale browser cache', () => {
  const served = request('/chat');
  assert.equal(served.status, 200);
  assert.match(served.headers['content-type'], /^text\/html/);
  assert.equal(served.headers['cache-control'], 'no-store');
  assert.match(served.body, /id="chatSidebar"/);
});
