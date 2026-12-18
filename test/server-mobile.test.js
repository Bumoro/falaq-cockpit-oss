const { after, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mobile-route-'));
const originalCreateServer = http.createServer;
const originalSetInterval = global.setInterval;
let handler;

process.env.COCKPIT_DIR = state;
process.env.AGENT_DASHBOARD_PORT = '4987';
process.env.CK_CCUSAGE_CMD = '/usr/bin/false';

http.createServer = callback => {
  handler = callback;
  return {
    listening: false,
    on() { return this; },
    listen() { return this; },
  };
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

function request(pathname, headers = {}) {
  const response = { status: 0, headers: {}, body: '', raw: null };
  const req = { socket: { localPort: 4987 }, url: pathname, method: 'GET', headers: { host: 'localhost:4987', ...headers } };
  const res = {
    setHeader(name, value) { response.headers[name.toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      response.status = status;
      for (const [name, value] of Object.entries(headers)) response.headers[name.toLowerCase()] = value;
    },
    end(body = '') { response.raw = body; response.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body); },
  };
  return Promise.resolve(handler(req, res)).then(() => response);
}

test('/m serves mobile.html and returns 404 when the file is missing', async () => {
  const mobileFile = path.join(__dirname, '..', 'mobile.html');
  const served = await request('/m');
  assert.equal(served.status, 200);
  assert.match(served.headers['content-type'], /^text\/html/);
  assert.equal(served.body, fs.readFileSync(mobileFile, 'utf8'));

  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = (file, ...args) => {
    if (file === mobileFile) {
      const error = new Error('mobile.html not installed');
      error.code = 'ENOENT';
      throw error;
    }
    return originalReadFileSync(file, ...args);
  };
  let missing;
  try {
    missing = await request('/m');
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
  assert.equal(missing.status, 404);
  assert.equal(missing.body, 'mobile.html not installed');
});

test('/m is gzip-compressed with an ETag and revalidates with 304', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'mobile.html'));
  const gzipped = await request('/m', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(gzipped.status, 200);
  assert.match(gzipped.headers.etag, /^W\/"[\w-]+"$/);
  assert.equal(gzipped.headers['cache-control'], 'private, no-cache');
  assert.equal(gzipped.headers['content-encoding'], 'gzip');
  assert.ok(require('zlib').gunzipSync(gzipped.raw).equals(html));
  assert.ok(gzipped.raw.length < html.length / 3, 'compressed page is under a third of the original');
  assert.equal((await request('/m')).headers['content-encoding'], undefined, 'a client without gzip gets the plain page');
  assert.equal((await request('/m', { 'accept-encoding': 'gzip;q=0, deflate' })).headers['content-encoding'], undefined, 'q=0 refuses gzip');
  assert.equal((await request('/m', { 'accept-encoding': 'GZIP' })).headers['content-encoding'], 'gzip', 'codings are case-insensitive');
  const strong = gzipped.headers.etag.slice(2);
  for (const header of [gzipped.headers.etag, strong, '"other", ' + gzipped.headers.etag, '*']) {
    const revalidated = await request('/m', { 'if-none-match': header });
    assert.equal(revalidated.status, 304, header);
    assert.equal(revalidated.body, '');
  }
  assert.equal((await request('/m', { 'if-none-match': '"other"' })).status, 200);
});
