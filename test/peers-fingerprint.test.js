'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPeers } = require('../peers');

test('remoteFingerprint ignores poll bookkeeping and private __cockpit keys, but sees real changes', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peers-fp-'));
  fs.writeFileSync(path.join(stateDir, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  let clock = 1000, title = 'same';
  const config = { hostId: 'laptop', peers: [{ alias: 'mini', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] };
  const peers = createPeers({ stateDir, config, now: () => clock, fetchImpl: async url => {
    const body = url.pathname === '/api/whoami' ? { scope: 'peer', id: 'p1' }
      : url.pathname === '/api/chats' ? [{ name: 'ck-a', title, __cockpitHermesSnapshotAt: clock }] : [];
    return new Response(JSON.stringify(body), { headers: { 'X-Cockpit-Peer-Api': '1' } });
  } });
  t.after(() => { peers.stop(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  peers.start(); peers.touch();
  await peers.poll();
  const first = peers.remoteFingerprint();
  assert.match(JSON.stringify(peers.fleet().chats), /ck-a/);
  clock += 6000; peers.touch();
  await peers.poll();
  assert.equal(peers.remoteFingerprint(), first, 'identical peer data, new poll: same fingerprint');
  title = 'renamed';
  clock += 6000; peers.touch();
  await peers.poll();
  assert.notEqual(peers.remoteFingerprint(), first);
});
