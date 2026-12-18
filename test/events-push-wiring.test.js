'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const block = source.split('// --- Phase 5b event delivery ---')[1].split('// --- End Phase 5b event delivery ---')[0];
function wiring(config, events, stateDir, Pusher, clock = () => 10000) {
  const errors = [];
  const real = require('../events-push');
  const context = vm.createContext({ CONFIG: config, STATE_DIR: stateDir, approvals: { list: () => [] }, console: { error: (...x) => errors.push(x.join(' ')) }, Date: { now: clock }, require: name => name === './events-push' ? { ...real, HermesPusher: Pusher || real.HermesPusher } : require(name.replace('./', '../')) });
  vm.runInContext(block, context); context.events = events;
  vm.runInContext('hermesEvents = events', context);
  return { push: safety => vm.runInContext(`phase5bPush(${Boolean(safety)})`, context), errors };
}
const settle = () => new Promise(r => setImmediate(r));
test('push is opt-in, mini-only, loopback-only and errors contain only codes', async () => {
  let constructed = 0;
  class Pusher { constructor() { constructed++; } runOnce() { return Promise.resolve({}); } }
  const events = { latestSeq: () => 1 };
  for (const config of [{ hostId: 'mini' }, { hostId: 'laptop', hermesPush: { target: 'http://127.0.0.1:1' } }]) wiring(config, events, '/tmp/unused', Pusher).push();
  assert.equal(constructed, 0);
  const bad = wiring({ hostId: 'mini', hermesPush: { target: 'https://untrusted.example/secret' } }, events, '/tmp/unused', Pusher);
  bad.push(); bad.push(true); assert.equal(constructed, 0); assert.deepEqual(bad.errors, ['Hermes event delivery failed: EVENTS_PUSH_TARGET_INVALID']);
});
test('changed sweeps throttle at five seconds and safety retries; failures leave pull intact', async () => {
  let now = 10000, seq = 1, calls = 0;
  const events = { latestSeq: () => seq, read: () => ({ events: [{ seq }], cursor: seq }) };
  class Pusher { async runOnce() { calls++; throw Object.assign(new Error('private error'), { code: 'ENOENT' }); } }
  const f = wiring({ hostId: 'mini', hermesPush: { target: 'http://127.0.0.1:1' } }, events, '/tmp/unused', Pusher, () => now);
  f.push(); await settle(); seq++; now++; f.push(); await settle(); assert.equal(calls, 1);
  now += 5000; f.push(); await settle(); assert.equal(calls, 2);
  now += 60000; f.push(true); await settle(); assert.equal(calls, 3);
  assert.equal(events.read().events.length, 1);
  assert.deepEqual(f.errors, ['Hermes event delivery failed: EVENTS_PUSH_SECRET_MISSING']);
  assert.match(source, /setInterval\(phase5bSweep, 1000\)\.unref\(\)/);
  assert.match(source, /60000\)\.unref\(\);\n  \/\/ --- End Phase 5b sweep/);
});
test('wired real pusher sends a signed four-field body to a loopback receiver', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-push-wire-'));
  const secret = 'fixture-secret-not-production-000000';
  fs.writeFileSync(path.join(dir, 'hermes-webhook.secret'), secret, { mode: 0o600 });
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(req.headers['x-webhook-signature-v2'], crypto.createHmac('sha256', secret).update(req.headers['x-webhook-timestamp'] + '.' + body).digest('hex'));
    assert.deepEqual(JSON.parse(body), { event_type: 'cockpit.events', host: 'mini', latest_seq: 1, count: 1 });
    res.writeHead(202); res.end('{"status":"accepted"}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise(r => { server.close(r); server.closeAllConnections(); }); fs.rmSync(dir, { recursive: true, force: true }); });
  const events = { host: 'mini', latestSeq: () => 1, epoch: () => 'test', read: () => ({ events: [{ seq: 1, data: { output: 'private' } }], cursor: 1 }) };
  const f = wiring({ hostId: 'mini', hermesPush: { target: `http://127.0.0.1:${server.address().port}/hook` } }, events, dir);
  f.push();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(path.join(dir, 'events-hermes-push.json'))) { assert.ok(Date.now() < deadline, f.errors.join('\n')); await new Promise(r => setTimeout(r, 20)); }
});
