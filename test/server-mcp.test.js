'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const { INSTRUCTIONS } = require('../mcp');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mcp-'));
let proc, base, remote, ui, hermes, peer, tokens, stderr = '';
const policyFile = path.join(dir, 'hermes-policy.json');
const template = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
// Mutation tools now execute: every local alias must stay inside this test's state.
for (const workspace of Object.values(template.workspaces)) if (workspace.host === 'mini') workspace.path = path.join(dir, 'workspace');
const writePolicy = value => fs.writeFileSync(policyFile, JSON.stringify(value), { mode: 0o600 });
before(async () => {
  const port = await freePort(), remotePort = await freePort();
  base = `http://127.0.0.1:${port}`; remote = `http://127.0.0.1:${remotePort}`;
  fs.mkdirSync(path.join(dir, 'workspace'));
  writePolicy(template);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_PROJECTS_DIR: path.join(dir, 'projects'), CK_TMUX_BIN: '/usr/bin/false', AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_ALLOWED_HOSTS: 'mcp.test.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  proc.stderr.on('data', chunk => { stderr += chunk; });
  await waitForServer(base, proc);
  ui = await (await fetch(base + '/api/token')).text();
  tokens = new TokenStore(dir); hermes = tokens.mint('hermes', 'test-hermes'); peer = tokens.mint('peer', 'test-peer');
});
after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); assert.ok(!stderr.includes('listen EPERM'), stderr); });
function request(message, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request((options.remote ? remote : base) + (options.path || '/mcp'), {
      method: options.method || 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${hermes.token}`, ...(options.remote ? { Host: 'mcp.test.ts.net' } : {}), ...options.headers },
    }, response => {
      let body = ''; response.on('data', chunk => body += chunk);
      response.on('end', () => resolve({ status: response.statusCode, headers: new Headers(response.headers), json: async () => JSON.parse(body), text: async () => body }));
    });
    req.on('error', reject);
    req.end(!['GET', 'DELETE'].includes(options.method) ? (typeof message === 'string' ? message : JSON.stringify(message)) : undefined);
  });
}
const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

test('initialize negotiates supported versions, falls back, and remains stateless on both listeners', async () => {
  for (const remote of [false, true]) for (const version of ['2025-06-18', '2025-03-26', 'future']) {
    const response = await request(rpc('initialize', { protocolVersion: version }), { remote });
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(response.headers.get('mcp-session-id'), null);
    const { result } = await response.json();
    assert.equal(result.protocolVersion, version === 'future' ? '2025-06-18' : version);
    assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
    assert.equal(result.serverInfo.name, 'falaq-cockpit'); assert.match(result.serverInfo.version, /^0\.4/);
    assert.ok(result.instructions.includes('only the operator')); assert.ok(INSTRUCTIONS.length <= 600);
  }
});
test('notifications, malformed requests, batching, methods and version headers', async () => {
  let response = await request({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(response.status, 202); assert.equal(await response.text(), '');
  for (const method of ['GET', 'DELETE']) {
    response = await request(null, { method }); assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), 'POST');
  }
  for (const message of [[], [rpc('ping')], null, {}, { jsonrpc: '2.0', id: {}, method: 'ping' }]) {
    response = await request(JSON.stringify(message)); assert.equal((await response.json()).error.code, -32600);
  }
  response = await request('{'); assert.equal((await response.json()).error.code, -32700);
  response = await request(rpc('unknown')); assert.equal((await response.json()).error.code, -32601);
  response = await request(rpc('ping'), { headers: { 'MCP-Protocol-Version': 'bad' } }); assert.equal(response.status, 400);
  // MCP SDK 2.x (Hermes) stamps its newest version on initialize itself; negotiation still answers 2025-06-18.
  for (const header of ['2025-11-25', '2026-07-28']) {
    response = await request(rpc('initialize', { protocolVersion: '2025-11-25' }), { headers: { 'MCP-Protocol-Version': header } });
    assert.equal(response.status, 200); assert.equal((await response.json()).result.protocolVersion, '2025-06-18');
    response = await request(rpc('tools/list'), { headers: { 'MCP-Protocol-Version': header } });
    assert.equal(response.status, 400); assert.equal((await response.json()).error.message, 'unsupported protocol version');
  }
  response = await request({ jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: { 'MCP-Protocol-Version': 'bad' } }); assert.equal(response.status, 400);
  response = await request(rpc('ping'), { headers: { 'MCP-Protocol-Version': '2025-03-26' } }); assert.equal(response.status, 200);
  response = await request(rpc('ping'), { headers: { 'Content-Type': 'text/plain' } }); assert.equal(response.status, 415);
  response = await request(rpc('ping', { large: 'x'.repeat(256 * 1024) })); assert.equal(response.status, 413);
});
test('only Hermes bearers authorize MCP on both listeners; paired/UI gates elsewhere remain', async () => {
  const revoked = tokens.mint('hermes', 'revoked'); tokens.revoke(revoked.id);
  for (const remote of [false, true]) {
    for (const headers of [{ Authorization: '' }, { Authorization: '', 'x-cockpit-token': ui }, { Authorization: `Bearer ${ui}` }, { Authorization: `Bearer ${peer.token}` }, { Authorization: `Bearer ${revoked.token}` }]) {
      assert.equal((await request(rpc('ping'), { remote, headers })).status, 401);
    }
    assert.equal((await request(rpc('ping'), { remote, headers: { Authorization: `bEaReR ${hermes.token.toUpperCase()}`, 'x-cockpit-token': ui } })).status, 200);
  }
  assert.equal((await request(null, { method: 'GET', remote: true, path: '/api/chats', headers: { 'x-cockpit-token': ui } })).status, 401);
  assert.equal((await request(null, { method: 'GET', remote: true, path: '/api/sessions' })).status, 401);
  assert.equal((await request(null, { method: 'GET', path: '/api/chats' })).status, 403);
  const start = await fetch(base + '/api/pair/start', { method: 'POST', headers: { 'x-cockpit-token': ui, 'Content-Type': 'application/json' }, body: '{"label":"Test device"}' });
  const { code } = await start.json();
  const paired = await fetch(base + '/pair', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }), redirect: 'manual' });
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  for (const remote of [false, true]) assert.equal((await request(rpc('ping'), { remote, headers: { Authorization: '', Cookie: cookie } })).status, 401);
});
test('Origin and Host validation preserve listener boundaries', async () => {
  for (const remote of [false, true]) {
    for (const Origin of ['https://evil.example', 'null', 'https://mcp.test.ts.net/path', 'https://mcp.test.ts.net@evil.example']) assert.equal((await request(rpc('ping'), { remote, headers: { Origin } })).status, 403);
    assert.equal((await request(rpc('ping'), { remote, headers: { Origin: remote ? 'https://mcp.test.ts.net' : base } })).status, 200);
    assert.equal((await request(rpc('ping'), { remote, headers: { Host: 'evil.example' } })).status, 403);
  }
  assert.equal((await request(rpc('ping'), { headers: { Host: 'mcp.test.ts.net' } })).status, 403);
  assert.equal((await request(rpc('ping'), { remote: true, headers: { Host: 'localhost' } })).status, 403);
});
test('read-only local tools and check script work against the actual test server', async () => {
  for (const name of ['cockpit_hosts', 'cockpit_list']) {
    const response = await request(rpc('tools/call', { name, arguments: {} }), { remote: true });
    const { result } = await response.json(); assert.ok(!result.isError, JSON.stringify(result));
  }
  const tokenFile = path.join(dir, 'test-token'); fs.writeFileSync(tokenFile, hermes.token, { mode: 0o600 });
  const script = path.join(process.env.CK_REPO_ROOT, 'scripts/cockpit-mcp-check');
  const { stdout } = await promisify(execFile)(script, [base, tokenFile]);
  assert.match(stdout, /RESULT: PASS/); assert.ok(!stdout.includes(hermes.token));
});
test('MCP redacts transcript source before UI label normalization and clipping, even with a warm UI cache', async () => {
  const projects = path.join(dir, 'projects'); fs.mkdirSync(projects);
  const file = path.join(projects, 'redaction.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', name: 'Bash', id: 't', input: { command: 'echo hi\nAPI_KEY=plainsecret' } },
    { type: 'text', text: 'x'.repeat(19980) + ' ' + 'abcdef12'.repeat(6) },
  ] } }) + '\n');
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-redaction', closed: true, transcriptPath: file }]));
  const uiRead = await fetch(base + '/api/chats/ck-redaction/messages?path=' + encodeURIComponent(file), { headers: { 'x-cockpit-token': ui } });
  assert.ok((await uiRead.text()).includes('plainsecret'), 'existing UI path primes its ordinary parser cache');
  const output = await (await request(rpc('tools/call', { name: 'cockpit_read', arguments: { chat: 'ck-redaction' } }))).json();
  assert.ok(!output.result.isError);
  assert.ok(!JSON.stringify(output).includes('plainsecret'));
  assert.ok(!JSON.stringify(output).includes('abcdef12'));
  assert.ok(JSON.stringify(output).includes('[…truncated]…'), 'bounded source carries a truncation marker');
  assert.ok(JSON.stringify(output).includes('[tool: Bash]'));
  assert.ok(!JSON.stringify(output).includes('API_KEY'), 'tool inputs never reach MCP');
});
test('tools/call audits allowlisted metadata, invalid params, and enforces hot-reloaded rate caps', async () => {
  const prompt = 'NEVER_AUDIT_THIS_PROMPT';
  await request(rpc('tools/call', { name: 'cockpit_create', arguments: { prompt, workspace: 'cockpit' } }));
  const response = await request(rpc('tools/call', { name: 'cockpit_list', arguments: [] }));
  assert.equal((await response.json()).error.code, -32602);
  for (const bad of [{ jsonrpc: '2.0', id: null, method: 'tools/call' }, rpc('tools/call', [])]) {
    const malformed = await request(bad);
    assert.equal((await malformed.json()).error.code, -32600);
  }
  writePolicy({ ...template, caps: { ...template.caps, callsPerMinute: 1 } });
  const limited = await (await request(rpc('tools/call', { name: 'cockpit_hosts' }))).json();
  assert.equal(limited.result.isError, true); assert.equal(limited.result.content[0].text, 'slow down');
  writePolicy(template);
  const log = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.ok(!log.includes(prompt)); assert.ok(!log.includes(hermes.token));
  const rows = log.trim().split('\n').map(JSON.parse).filter(row => row.scope === 'hermes');
  assert.ok(!rows.some(row => row.status === 'rate_limited'), 'rate denials are summarized, not logged individually'); assert.equal(rows.filter(row => row.status === 'invalid').length, 3);
  for (const row of rows) { assert.ok(row.ts); assert.equal(row.actorId, hermes.id); assert.equal(typeof row.ms, 'number'); assert.ok(Object.keys(row).every(k => ['ts', 'scope', 'actorId', 'tool', 'chat', 'host', 'status', 'ms'].includes(k))); }
});
