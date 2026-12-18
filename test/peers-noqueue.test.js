const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPeers } = require(process.env.CK_REPO_ROOT ? '../peers' : '../src/peers');
const hermes = { scope: 'hermes', id: 'h1' }, token = 'a'.repeat(64);
function setup(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peers-'));
  fs.writeFileSync(path.join(stateDir, 'peer.token'), token, { mode: 0o600 });
  let handler;
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] };
  handler = (url) => ({ body: url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' } : [] });
  const peers = createPeers({ stateDir, config, now: () => 1000, fetchImpl: async (url, opts) => {
    if (opts.method === 'GET') assert.equal(opts.body, undefined, 'GET must not carry a request body');
    const r = await handler(url, opts);
    return new Response(JSON.stringify(r.body), { status: r.status || 200, headers: r.headers || { 'X-Cockpit-Peer-Api': '1' } });
  }, ...options });
  t.after(() => { peers.stop(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  return { peers, handler: fn => { handler = fn; }, async online() { peers.start(); peers.touch(); await peers.poll(); } };
}
test('noQueue refuses offline creates and inputs while the default still queues', async t => {
  for (const route of ['/api/chats', '/api/chats/ck-a/input']) {
    const s = setup(t);
    s.handler(() => { throw new Error('offline'); });
    await s.online();
    const options = { method: 'POST', route, body: route === '/api/chats' ? {} : { text: 'hello' }, requestedBy: hermes };
    const refused = await s.peers.forward('laptop', { ...options, noQueue: true });
    assert.equal(refused.status, 503);
    assert.equal(refused.body.error, 'laptop offline');
    assert.equal(s.peers.queue.list({ requestedBy: hermes }).length, 0);
    assert.equal((await s.peers.forward('laptop', options)).status, 202);
    assert.equal(s.peers.queue.list({ requestedBy: hermes }).length, 1);
  }
});
test('noQueue refuses mid-flight failures, timeouts and capacity responses without enqueueing', async t => {
  for (const route of ['/api/chats', '/api/chats/ck-a/input']) {
    for (const failure of ['throw', 'timeout', 'capacity']) {
      const s = setup(t, { timeouts: { mutation: 5 } });
      await s.online();
      s.handler((_url, opts) => {
        if (failure === 'throw') throw new Error('connection lost');
        if (failure === 'capacity') return { status: 429, body: { error: 'capacity full' } };
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('timeout guard')), 1000);
          opts.signal.addEventListener('abort', () => {
            clearTimeout(timer); reject(new Error('timeout'));
          }, { once: true });
        });
      });
      const result = await s.peers.forward('laptop', { method: 'POST', route,
        body: route === '/api/chats' ? {} : { text: 'hello' }, requestedBy: hermes, noQueue: true });
      assert.equal(result.status, failure === 'throw' ? 503 : failure === 'timeout' ? 504 : 429);
      if (failure === 'timeout') assert.match(result.body.error, /outcome unknown/);
      assert.equal(result.queued, undefined);
      assert.equal(s.peers.queue.list({ requestedBy: hermes }).length, 0);
    }
  }
});
test('only literal noQueue true changes the default queueing contract', async t => {
  for (const noQueue of [undefined, false, 1, 'true']) {
    const s = setup(t);
    await s.online();
    s.handler(() => { throw new Error('connection lost'); });
    const options = { method: 'POST', route: '/api/chats', body: {}, requestedBy: hermes };
    if (noQueue !== undefined) options.noQueue = noQueue;
    assert.equal((await s.peers.forward('laptop', options)).status, 202);
    assert.equal(s.peers.queue.list({ requestedBy: hermes }).length, 1);
  }
});
