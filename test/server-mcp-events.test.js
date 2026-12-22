'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const { HermesEvents } = require('../events-hermes');
const { createTools } = require('../mcp-tools');
test('real /mcp registers, authenticates, leases, audits and rate-limits cockpit_events on both listeners', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-server-mcp-events-')); let proc;
  try {
    const port = await freePort(), remotePort = await freePort();
    const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
    policy.notify = { quietHours: null };
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: 'mini', allowedHosts: ['events.test.ts.net'], update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
    const writer = new HermesEvents({ stateDir: dir, host: 'mini', policy: { quietHours: null } });
    writer.emit('chat.finished', { chat: 'ck-h-fixture', owner: 'hermes', data: { title: 'Done', output: 'fixture result' } });
    const store = new TokenStore(dir), hermes = store.mint('hermes', 'events'), peer = store.mint('peer', 'events');
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, CK_PROJECTS_DIR: path.join(dir, 'projects'), CK_TMUX_BIN: '/usr/bin/false', CK_CCUSAGE_CMD: '/usr/bin/false', AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort) }, stdio: 'ignore' });
    await waitForServer(`http://127.0.0.1:${port}`, proc, 60000);
    const ui = await (await fetch(`http://127.0.0.1:${port}/api/token`)).text();
    const request = (method, params, token = hermes.token, remote = false) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: remote ? remotePort : port, path: '/mcp', method: 'POST', headers: { Host: remote ? 'events.test.ts.net' : `127.0.0.1:${port}`, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, res => {
        let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      }); req.on('error', reject); req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
    });
    const call = (args = {}, token = hermes.token, remote = false) => request('tools/call', { name: 'cockpit_events', arguments: args }, token, remote);
    const listed = (await request('tools/list', {})).body.result.tools;
    assert.equal(listed.filter(tool => tool.name === 'cockpit_events').length, 1);
    assert.deepEqual(listed.filter(tool => tool.name !== 'cockpit_events'), createTools({ policy, adapters: {} }).list());
    for (const remote of [false, true]) {
      for (const token of [ui, peer.token, 'invalid']) assert.equal((await call({}, token, remote)).status, 401);
      assert.equal((await call({ limit: 51 }, hermes.token, remote)).body.error.code, -32602);
    }
    const read = response => { assert.equal(response.body.result.isError, undefined, JSON.stringify(response.body)); return JSON.parse(response.body.result.content[0].text); };
    const first = read(await call()); assert.equal(first.events.length, 1);
    assert.equal(first.events[0].host, 'mini');
    assert.equal(first.events[0].chatId, 'mini:ck-h-fixture');
    assert.deepEqual(read(await call({}, hermes.token, true)), first);
    assert.equal(read(await call({ ack: first.cursor })).events.length, 0);
    assert.equal(read(await call({ ack: first.cursor })).events.length, 0);
    const audit = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(audit.some(row => row.tool === 'cockpit_events'));
    assert.ok(!JSON.stringify(audit).includes(hermes.token));
    // Real observer reads the hot-loaded 4b privacy policy on each sweep.
    policy.notify.chats = 'all';
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    const observed = async name => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const rows = fs.readFileSync(path.join(dir, 'events-hermes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
        const row = rows.find(row => row.chat === name && row.type === 'chat.prompt_undelivered');
        if (row) return row;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail('privacy observer did not emit');
    };
    fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-ui-private', title: 'Alex private prompt', createdBy: { scope: 'ui' }, promptUndelivered: true }]));
    assert.equal((await observed('ck-ui-private')).data.title, 'ck-ui-private');
    policy.privacy.hideOperatorPrompts = false;
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-ui-visible', title: 'Alex opted in', createdBy: { scope: 'ui' }, promptUndelivered: true }]));
    assert.equal((await observed('ck-ui-visible')).data.title, 'Alex opted in');
    policy.caps.callsPerMinute = 1;
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    const limited = await call();
    assert.equal(limited.body.result.isError, true);
    assert.equal(limited.body.result.content[0].text, 'slow down');
  } finally { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
});
