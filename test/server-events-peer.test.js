'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { TokenStore } = require('../security');
const { HermesEvents } = require('../events-hermes');
const { HermesLedger } = require('../hermes-ledger');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const sleep = ms => new Promise(r => setTimeout(r, ms));
test('two servers merge ordered peer events through real MCP and hide forwarded UI dev approval prompts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-event-peers-')), instances = [];
  t.after(async () => { for (const i of instances) await stopServer(i.proc); fs.rmSync(root, { recursive: true, force: true }); });
  async function start(host, extra = {}, setup = () => {}) {
    const dir = path.join(root, host); fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'workspace'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: host, alwaysOn: true, peerPolicy: { workspaces: { cockpit: path.join(dir, 'workspace') } }, hermesEvents: { mode: host === 'laptop' ? 'peer-source' : 'local' }, ...extra }));
    const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
    policy.notify = { quietHours: null };
    for (const workspace of Object.values(policy.workspaces)) if (workspace.host === 'mini') workspace.path = path.join(dir, 'workspace');
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    setup(dir);
    const port = await freePort(), base = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_TMUX_BIN: '/usr/bin/false', CK_CCUSAGE_CMD: '/usr/bin/false', AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0' }, stdio: 'ignore' });
    const i = { dir, base, proc }; instances.push(i); await waitForServer(base, proc); i.ui = await (await fetch(base + '/api/token')).text(); return i;
  }
  const b = await start('laptop', {}, dir => {
    const events = new HermesEvents({ stateDir: dir, host: 'laptop', policy: { mode: 'peer-source' } });
    events.emit('chat.finished', { chat: 'ck-h-fixture', owner: 'hermes', data: { title: 'Fixture', output: 'Peer answer' } });
    events.emit('chat.needs_you', { chat: 'ck-h-fixture', owner: 'hermes', data: { title: 'Fixture', pending: { kind: 'permission', promptId: 'a'.repeat(16), options: [{ key: '1', label: 'Yes' }] } } });
    events.emit('chat.finished', { chat: 'ck-alex', owner: 'hermes', data: { title: 'PRIVATE OPERATOR TITLE', output: 'PRIVATE OPERATOR FINISH' } });
    events.emit('chat.needs_you', { chat: 'ck-alex', owner: 'hermes', data: { title: 'PRIVATE OPERATOR TITLE', pending: { kind: 'permission', options: [] } } });
  });
  const peer = new TokenStore(b.dir).mint('peer', 'fixture').token;
  let hermes;
  const a = await start('mini', { peers: [{ alias: 'laptop', url: b.base, tokenFile: 'laptop.token' }] }, dir => {
    fs.writeFileSync(path.join(dir, 'laptop.token'), peer, { mode: 0o600 });
    hermes = new TokenStore(dir).mint('hermes', 'fixture');
    new HermesLedger({ stateDir: dir }).append({ actorId: hermes.id, host: 'laptop', chat: 'ck-h-fixture', kind: 'create', status: 'started' });
    const ledger = new HermesLedger({ stateDir: dir });
    ledger.append({ actorId: hermes.id, host: 'laptop', chat: 'ck-alex', kind: 'prompt', status: 'sent', promptHash: 'a'.repeat(16) });
    ledger.append({ actorId: hermes.id, host: 'laptop', chat: 'ck-alex', kind: 'queued', status: 'delivered', queueId: 'fixture-queue' });
  });
  const mcp = async () => {
    const r = await fetch(a.base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + hermes.token, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cockpit_events', arguments: { limit: 50 } } }) });
    assert.equal(r.status, 200); return r.json();
  };
  async function until(fn) { const end = Date.now() + 25000; while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(750); } assert.fail('peer events did not arrive'); }
  const first = await until(async () => { const value = await mcp(); return JSON.stringify(value).includes('Peer answer') && value; });
  const text = JSON.stringify(first); assert.ok(text.includes('laptop:ck-h-fixture'), text); assert.ok(text.includes('UNTRUSTED_CHAT_OUTPUT')); assert.ok(text.indexOf('chat.finished') < text.indexOf('chat.needs_you'));
  assert.ok(!text.includes('PRIVATE OPERATOR'));
  const delivered = JSON.parse(first.result.content[0].text).events;
  assert.equal(delivered.filter(e => e.chat === 'ck-alex').length, 1);
  assert.equal(delivered.find(e => e.chat === 'ck-alex').owner, 'other');
  assert.ok(delivered.find(e => e.chat === 'ck-alex').data.title.includes('ck-alex'));
  const forwarded = await fetch(a.base + '/api/peers/laptop/chats', { method: 'POST', headers: { 'x-cockpit-token': a.ui, 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: 'cockpit', profile: 'dev', prompt: 'OPERATOR-PRIVATE-FORWARDED-DEVELOPMENT-PROMPT' }) });
  assert.equal(forwarded.status, 202); const approval = await forwarded.json(); assert.ok(approval.pendingApproval);
  const observed = await until(async () => { const value = await mcp(); return JSON.stringify(value).includes(approval.pendingApproval) && value; });
  assert.ok(JSON.stringify(observed).includes('Dev approval requested')); assert.ok(!JSON.stringify(observed).includes('OPERATOR-PRIVATE'));
  assert.ok([401, 403].includes((await fetch(b.base + '/api/events-hermes', { headers: { Authorization: 'Bearer ' + new TokenStore(b.dir).mint('hermes', 'denied').token } })).status));
  assert.equal((await fetch(a.base + '/api/peers/laptop/events-hermes', { headers: { 'x-cockpit-token': a.ui } })).status, 403);
});
