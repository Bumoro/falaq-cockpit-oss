const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HermesPusher, signPayload, loopbackTarget } = require('../events-push');
const { eventsTool } = require('../events-tool');
const { freePort } = require('./_server-helper');
const secret = '0123456789abcdef0123456789abcdef';
function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'events-push-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(stateDir, 'hermes-webhook.secret'), secret + '\n', { mode: 0o600 });
  const rows = [{ seq: 1, host: 'mini', type: 'chat.finished', data: { output: 'private' } }];
  const events = { latestSeq: () => 1, read: ({ since }) => ({ events: rows.filter(x => x.seq > since), cursor: 1 }) };
  return { stateDir, events, wrap: () => '[untrusted redacted]', now: () => 1700000000000 };
}
async function receiver(t, handler) {
  const port = await freePort();
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    handler(req, res, body);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${port}/webhooks/cockpit-events`;
}
test('Hermes V2 signature matches independently derived known vector', () => {
  assert.equal(signPayload('key', '1700000000', '{"test":true}'), '3699e585cac71ea43577adae8311a0f3d5222619b19622bbc7fcb7f47638df5d');
});
test('loopback only, no credentials or DNS target', () => {
  for (const url of ['http://example.com/x', 'http://localhost/x', 'http://192.168.1.2/x', 'http://127.0.0.1.example.com/x', 'ftp://127.0.0.1', 'http://x:y@127.0.0.1']) assert.throws(() => loopbackTarget(url), /loopback/);
  assert.equal(loopbackTarget('http://[::1]:8644/x'), 'http://[::1]:8644/x');
});
test('receiver validates signature, retry backoff and stable id; restart avoids push replay', async t => {
  const ctx = fixture(t); const requests = []; const delays = [];
  const target = await receiver(t, (req, res, body) => {
    requests.push({ headers: req.headers, body });
    const expected = crypto.createHmac('sha256', secret).update(req.headers['x-webhook-timestamp'] + '.' + body).digest('hex');
    if (req.headers['x-webhook-signature-v2'] !== expected) { res.writeHead(401); res.end(); return; }
    res.writeHead(requests.length < 3 ? 503 : 202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'accepted' }));
  });
  const options = { ...ctx, target, sleep: async ms => delays.push(ms) };
  const pusher = new HermesPusher(options);
  const [result, simultaneous] = await Promise.all([pusher.runOnce(), pusher.runOnce()]);
  assert.deepEqual(result, simultaneous);
  assert.equal(result.delivered, 1); assert.equal(requests.length, 3);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(new Set(requests.map(x => x.headers['x-request-id'])).size, 1);
  assert.deepEqual(JSON.parse(requests[0].body), { event_type: 'cockpit.events', host: 'mini', latest_seq: 1, count: 1 });
  assert.ok(!requests[0].body.includes('private'));
  assert.equal((await new HermesPusher(options).runOnce()).delivered, 0);
  assert.equal(fs.statSync(path.join(ctx.stateDir, 'events-hermes-push.json')).mode & 0o777, 0o600);
  assert.equal((await eventsTool({}, { ...ctx, tokenId: 'pull-token' })).events.length, 1);
});
test('failed push never consumes pull events; later push recovers', async t => {
  const ctx = fixture(t); let accepting = false;
  const target = await receiver(t, (req, res) => { res.writeHead(accepting ? 202 : 500); res.end('{"status":"accepted"}'); });
  const pusher = new HermesPusher({ ...ctx, target, maxAttempts: 2, sleep: async () => {} });
  assert.equal((await pusher.runOnce()).delivered, 0);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'events-hermes-push.json')), false);
  assert.equal((await eventsTool({}, { ...ctx, tokenId: 'pull' })).events.length, 1);
  accepting = true;
  assert.equal((await pusher.runOnce()).delivered, 1);
});
test('redirects and ignored events fail without consuming cursor', async t => {
  const ctx = fixture(t); let mode = 'redirect'; let calls = 0;
  const target = await receiver(t, (req, res) => { calls++; res.writeHead(mode === 'redirect' ? 302 : 200, { Location: 'http://127.0.0.1:1/elsewhere' }); res.end('{"status":"ignored"}'); });
  const pusher = new HermesPusher({ ...ctx, target, maxAttempts: 1 });
  assert.equal((await pusher.runOnce()).delivered, 0);
  mode = 'ignored'; assert.equal((await pusher.runOnce()).delivered, 0);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'events-hermes-push.json')), false);
});
test('push needs no wrapper and rejects unsafe secret mode', async t => {
  const ctx = fixture(t); const target = 'http://127.0.0.1:1/webhooks/test';
  assert.ok(new HermesPusher({ ...ctx, target, wrap: undefined }));
  const file = path.join(ctx.stateDir, 'hermes-webhook.secret');
  fs.chmodSync(file, 0o644);
  await assert.rejects(new HermesPusher({ ...ctx, target }).runOnce(), /0600/);
  fs.chmodSync(file, 0o600);
  const result = await new HermesPusher({ ...ctx, target, wrap: () => { throw new Error('unused'); }, fetch: async () => ({ ok: true, json: async () => ({ status: 'accepted' }) }) }).runOnce();
  assert.equal(result.delivered, 1);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'events-hermes-push.json')), true);
});
