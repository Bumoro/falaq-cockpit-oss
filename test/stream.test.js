'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createStream } = require('../stream.js');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function counted(initial = 'a') {
  const source = async () => { source.calls++; return source.value; };
  source.calls = 0;
  source.value = initial;
  return source;
}

async function serve(t, options) {
  const stream = createStream({ mac: () => 'laptop', ...options });
  const server = http.createServer((req, res) => stream.handle(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { stream.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { stream, port: server.address().port };
}

function listen(port, query = '') {
  const client = { events: [], comments: [], status: 0 };
  client.ready = new Promise((resolve, reject) => {
    client.request = http.get({ host: '127.0.0.1', port, path: '/api/stream' + query }, res => {
      client.status = res.statusCode;
      client.headers = res.headers;
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (block.startsWith(':')) { client.comments.push(block); continue; }
          const event = /^event: (.+)$/m.exec(block), data = /^data: (.+)$/m.exec(block);
          if (event) client.events.push({ event: event[1], data: JSON.parse(data[1]), at: Date.now() });
        }
      });
      resolve(client);
    });
    client.request.on('error', reject);
  });
  client.close = () => client.request.destroy();
  return client.ready;
}

async function until(check, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!check()) { if (Date.now() > deadline) throw new Error('timed out'); await sleep(10); }
}

test('stream sends hello then a change within 500 ms of a chat list change', async t => {
  const chats = counted();
  const { port } = await serve(t, { sources: { chats } });
  const client = await listen(port);
  assert.equal(client.status, 200);
  assert.match(client.headers['content-type'], /^text\/event-stream/);
  await until(() => client.events.length && chats.calls > 0);
  assert.deepEqual(client.events[0].event, 'hello');
  assert.deepEqual(Object.keys(client.events[0].data).sort(), ['mac', 'v']);
  assert.equal(client.events[0].data.mac, 'laptop');
  const flipped = Date.now();
  chats.value = 'b';
  await until(() => client.events.some(e => e.event === 'change'));
  const change = client.events.find(e => e.event === 'change');
  assert.equal(change.data.topic, 'chats');
  assert.ok(change.data.v > client.events[0].data.v);
  assert.ok(change.at - flipped <= 500, `${change.at - flipped} ms`);
  client.close();
});

test('no change event when the fingerprint is unchanged', async t => {
  const chats = counted(), approvals = counted();
  const { port } = await serve(t, { sources: { chats, approvals } });
  const client = await listen(port);
  await sleep(1000);
  assert.ok(chats.calls >= 3, `checked ${chats.calls} times`);
  assert.deepEqual(client.events.map(e => e.event), ['hello']);
  client.close();
});

test('loop stops when the last client disconnects and never runs without one', async t => {
  const chats = counted();
  const { stream, port } = await serve(t, { sources: { chats } });
  await sleep(400);
  assert.equal(chats.calls, 0, 'no client, no checks');
  const one = await listen(port), two = await listen(port);
  await until(() => stream.clients() === 2 && chats.calls > 1);
  one.close();
  await sleep(300);
  assert.ok(chats.calls > 2, 'still checking for the remaining client');
  two.close();
  await until(() => stream.clients() === 0);
  await sleep(300);
  const settled = chats.calls;
  await sleep(1000);
  assert.equal(chats.calls, settled, 'call count flat after the last close');
});

test('a client whose socket died does not stop events to the others', async () => {
  const chats = counted();
  const stream = createStream({ sources: { chats }, intervalMs: 20, mac: () => 'laptop' });
  const fake = (dies = false) => {
    const res = { written: [], handlers: {}, writableEnded: false, destroyed: false,
      writeHead() {}, end() { this.writableEnded = true; }, on(type, fn) { this.handlers[type] = fn; },
      write(text) { if (dies && this.written.length) throw new Error('EPIPE'); this.written.push(text); return true; } };
    return res;
  };
  const dead = fake(true), alive = fake(), gone = fake();
  for (const res of [dead, alive, gone]) await stream.handle({ url: '/api/stream' }, res);
  gone.destroyed = true;
  await until(() => chats.calls > 1);
  chats.value = 'b';
  await until(() => alive.written.some(text => text.includes('"topic":"chats"')));
  assert.equal(stream.clients(), 1, 'the dead and destroyed clients are dropped');
  chats.value = 'c';
  await until(() => alive.written.filter(text => text.includes('"topic":"chats"')).length === 2);
  assert.equal(gone.written.length, 1, 'nothing written to a destroyed response');
  stream.stop();
});

test('a client that dies on hello leaves no loop or ping running', async () => {
  const chats = counted();
  const stream = createStream({ sources: { chats }, intervalMs: 20, pingMs: 20, mac: () => 'laptop' });
  const res = { writableEnded: false, destroyed: false, writeHead() {}, end() {}, on() {}, write() { throw new Error('EPIPE'); } };
  await stream.handle({ url: '/api/stream' }, res);
  assert.equal(stream.clients(), 0);
  const calls = chats.calls;
  await sleep(200);
  assert.equal(chats.calls, calls, 'no check loop without clients');
  stream.stop();
});

test('a check still in flight when the last client leaves cannot seed a stale baseline for the next one', async () => {
  const chats = async () => { const value = chats.value; await sleep(100); return value; };
  chats.value = 'a';
  const stream = createStream({ sources: { chats }, intervalMs: 10, mac: () => 'laptop' });
  const fake = () => ({ written: [], handlers: {}, writableEnded: false, destroyed: false,
    writeHead() {}, end() {}, on(type, fn) { this.handlers[type] = fn; }, write(text) { this.written.push(text); } });
  const one = fake();
  await stream.handle({ url: '/api/stream' }, one);
  await sleep(30);
  one.handlers.close();
  chats.value = 'b';
  const two = fake();
  await stream.handle({ url: '/api/stream' }, two);
  await sleep(400);
  assert.deepEqual(two.written.filter(text => text.includes('event: change')), [], 'nothing changed after it connected');
  assert.ok(two.written[0].includes('event: hello'));
  stream.stop();
});

test('a broadcast that drops the last client leaves no baseline behind for the next one', async () => {
  const chats = counted(), approvals = counted('x');
  const stream = createStream({ sources: { chats, approvals }, intervalMs: 20, mac: () => 'laptop' });
  const fake = (diesOnChange = false) => ({ written: [], handlers: {}, writableEnded: false, destroyed: false,
    writeHead() {}, end() {}, on(type, fn) { this.handlers[type] = fn; },
    write(text) { if (diesOnChange && text.includes('event: change')) throw new Error('EPIPE'); this.written.push(text); } });
  await stream.handle({ url: '/api/stream' }, fake(true));
  chats.value = 'b';
  await until(() => stream.clients() === 0);
  approvals.value = 'y';
  const next = fake();
  await stream.handle({ url: '/api/stream' }, next);
  await sleep(300);
  assert.deepEqual(next.written.filter(text => text.includes('event: change')), []);
  stream.stop();
});

test('21st connection is refused with 503', async t => {
  const { stream, port } = await serve(t, { sources: { chats: counted() } });
  const clients = [];
  for (let i = 0; i < 20; i++) clients.push(await listen(port));
  assert.ok(clients.every(c => c.status === 200));
  const refused = await listen(port);
  assert.equal(refused.status, 503);
  assert.equal(stream.clients(), 20);
  clients[0].close();
  await until(() => stream.clients() === 19);
  const again = await listen(port);
  assert.equal(again.status, 200);
});

test('chat topics are checked only for chats a client asked for', async t => {
  const asked = [];
  const chat = async name => { asked.push(name); return chat.values[name] || ''; };
  chat.values = {};
  const { port } = await serve(t, { sources: { chats: counted() }, chatSource: chat });
  const plain = await listen(port);
  await sleep(300);
  assert.deepEqual(asked, []);
  const watcher = await listen(port, '?chat=ck-watched');
  const bogus = await listen(port, '?chat=../../etc');
  await until(() => asked.length > 1);
  assert.deepEqual([...new Set(asked)], ['ck-watched']);
  chat.values['ck-watched'] = 'grew';
  await until(() => watcher.events.some(e => e.event === 'change'));
  assert.deepEqual(watcher.events.filter(e => e.event === 'change').map(e => e.data.topic), ['chat:ck-watched']);
  await sleep(300);
  assert.deepEqual(plain.events.map(e => e.event), ['hello'], 'others are not told about a chat they did not ask for');
  assert.deepEqual(bogus.events.map(e => e.event), ['hello']);
  watcher.close();
  await sleep(400);
  const count = asked.length;
  await sleep(500);
  assert.equal(asked.length, count, 'chat check stops when its watcher leaves');
});

test('a failing source skips its topic and keeps the others alive', async t => {
  const chats = counted();
  const { port } = await serve(t, { sources: { chats, approvals: async () => { throw new Error('boom'); } } });
  const client = await listen(port);
  chats.value = 'b';
  await until(() => client.events.some(e => e.event === 'change'));
  assert.deepEqual(client.events.filter(e => e.event === 'change').map(e => e.data.topic), ['chats']);
});

test('ping comment keeps an idle stream open', async t => {
  const { port } = await serve(t, { sources: { chats: counted() }, pingMs: 100 });
  const client = await listen(port);
  await until(() => client.comments.length >= 2);
  assert.ok(client.comments.every(line => line === ': ping'));
});

test('default ping interval is 15 s', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'stream.js'), 'utf8');
  assert.match(source, /pingMs = 15000/);
});

test('server guards /api/stream like /m and streams a real change', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-stream-'));
  const port = await freePort(), remotePort = await freePort();
  const peer = new TokenStore(stateDir).mint('peer', 'stream-peer').token;
  fs.writeFileSync(path.join(stateDir, 'chats.json'), '[]');
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: stateDir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort),
      CK_ALLOWED_HOSTS: 'test.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false', CK_TMUX_BIN: '/bin/echo' },
    stdio: 'ignore',
  });
  t.after(async () => { await stopServer(proc); fs.rmSync(stateDir, { recursive: true, force: true }); });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  const get = (remote, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: remote ? remotePort : port, path: '/api/stream', headers: { Host: remote ? 'test.ts.net' : `localhost:${port}`, ...headers } }, res => {
      let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
  const unpaired = await get(true);
  assert.equal(unpaired.status, 401);
  assert.match(unpaired.headers['content-type'], /application\/json/);
  assert.match(unpaired.body, /pair this device/);
  for (const remote of [false, true]) {
    const denied = await get(remote, { authorization: `Bearer ${peer}` });
    assert.ok([401, 403].includes(denied.status), `peer remote=${remote} got ${denied.status}`);
  }
  const client = await listen(port);
  assert.equal(client.status, 200);
  await until(() => client.events.length === 1);
  fs.writeFileSync(path.join(stateDir, 'chats.json'), JSON.stringify([{ name: 'ck-new', cwd: stateDir, model: 'haiku', effort: 'low', provider: 'ollama', mediated: true }]));
  const wrote = Date.now();
  await until(() => client.events.some(e => e.event === 'change' && e.data.topic === 'chats'));
  const change = client.events.find(e => e.event === 'change' && e.data.topic === 'chats');
  assert.ok(change.at - wrote <= 500, `${change.at - wrote} ms`);
  client.close();
  const transcript = path.join(stateDir, 'linked.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  fs.mkdirSync(path.join(stateDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'sessions', 'linked.json'), JSON.stringify({ sessionId: 'linked', chatName: 'ck-linked', transcriptPath: transcript, lastActivityAt: Date.now() }));
  fs.writeFileSync(path.join(stateDir, 'chats.json'), JSON.stringify([{ name: 'ck-linked', cwd: stateDir, model: 'haiku', effort: 'low', provider: 'claude' }]));
  const watcher = await listen(port, '?chat=ck-linked');
  await until(() => watcher.events.length === 1);
  fs.appendFileSync(transcript, '{"more":1}\n');
  await until(() => watcher.events.some(e => e.data.topic === 'chat:ck-linked'));
  watcher.close();
});

test('a change after hello is broadcast even when the baseline read failed', async t => {
  let fail = true, value = 'a';
  const sessions = async () => { if (fail) throw new Error('busy'); return value; };
  const { port } = await serve(t, { sources: { sessions }, intervalMs: 50 });
  const client = await listen(port);
  await until(() => client.events.some(e => e.event === 'hello'));
  fail = false; value = 'b';   // lands between hello and the first successful read
  await until(() => client.events.some(e => e.event === 'change' && e.data.topic === 'sessions'), 1000);
  client.close();
});
