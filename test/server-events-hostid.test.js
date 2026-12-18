'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { TokenStore } = require('../security');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

async function fixture(t, hostId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-event-route-'));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId, alwaysOn: true, peerPolicy: {}, hermesEvents: { mode: 'peer-source' } }));
  const tmux = path.join(dir, 'tmux');
  fs.writeFileSync(tmux, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const tokens = new TokenStore(dir), peer = tokens.mint('peer', 'test').token, hermes = tokens.mint('hermes', 'test').token;
  let stderr = '';
  const proc = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: tmux }, stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', x => stderr += x);
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await waitForServer(base, proc);
  const ui = await (await fetch(base + '/api/token')).text();
  const get = (query = '', token = peer) => fetch(base + '/api/events-hermes' + query, { headers: { Authorization: 'Bearer ' + token } });
  return { dir, base, get, ui, hermes, stderr: () => stderr };
}
for (const hostId of [undefined, 'bogus']) test(`invalid host ${hostId} disables only events and logs once`, async t => {
  const f = await fixture(t, hostId);
  await new Promise(r => setTimeout(r, 2300));
  assert.equal((f.stderr().match(/EVENTS_HOSTID_INVALID/g) || []).length, 1);
  assert.equal(fs.readdirSync(f.dir).some(x => x.startsWith('events-hermes')), false);
  assert.equal((await f.get()).status, 503);
  assert.equal((await fetch(f.base + '/api/sessions')).status, 200);
});
test('peer source route validates queries, current and changed epochs, and scope', async t => {
  const f = await fixture(t, 'laptop');
  const r = await f.get(); assert.equal(r.status, 200);
  const body = await r.json(); assert.deepEqual(body.events, []); assert.equal(body.cursor, 0);
  for (const query of ['?since=-1', '?limit=51', '?limit=0', '?since=1.1', '?since=9007199254740992', '?epoch=', '?epoch=a/b', '?other=1', '?since=0&since=0', '?limit=01']) assert.equal((await f.get(query)).status, 400, query);
  const ahead = await f.get('?since=1&epoch=' + body.epoch);
  assert.equal(ahead.status, 409); assert.deepEqual(await ahead.json(), { error: 'cursor ahead', epoch: body.epoch, latestSeq: 0 });
  const changed = await f.get('?since=100&epoch=old');
  assert.equal(changed.status, 200); assert.equal((await changed.json()).gap.reason, 'epoch_changed');
  assert.equal((await fetch(f.base + '/api/events-hermes', { headers: { 'x-cockpit-token': f.ui } })).status, 403);
  assert.ok([401, 403].includes((await f.get('', f.hermes)).status));
  assert.equal((await fetch(f.base + '/api/events-hermes', { method: 'POST', headers: { Authorization: 'Bearer ' + (new TokenStore(f.dir)).mint('peer', 'post').token } })).status, 403);
});
