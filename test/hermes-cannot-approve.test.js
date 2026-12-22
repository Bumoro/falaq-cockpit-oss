'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const vm = require('vm');
const { spawn } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const { ApprovalsStore } = require('../approvals');
const { createTools } = require('../mcp-tools');
const { eventsExtraTool } = require('../mcp-events');
const { FORWARD_ROUTES, SYSTEM_READ_ROUTES } = require('../peers');
const root = path.join(__dirname, '..');
for (const operatorReply of ['off', 'questions']) test(`Hermes and peers cannot decide dev requests on either listener, including route variants (operatorReply=${operatorReply})`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-isolation-'));
  let proc;
  try {
    const port = await freePort(), remotePort = await freePort();
    const log = path.join(dir, 'tmux-mutations.log'), stub = path.join(dir, 'tmux');
    fs.writeFileSync(log, '');
    // Log mutations only: background read-only list-sessions probes are expected.
    fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in list-*|display-message|capture-pane|has-session) exit 1;; *) printf '%s\\n' "$*" >> '${log}'; exit 1;; esac\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(dir, 'workspace'));
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: 'mini', allowedHosts: ['isolation.test.ts.net'], peerPolicy: { workspaces: { cockpit: path.join(dir, 'workspace') } }, update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
    const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
    policy.approvals.operatorReply = operatorReply;
    policy.workspaces.cockpit.path = path.join(dir, 'workspace');
    fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 });
    const store = new TokenStore(dir), peer = store.mint('peer', 'fixture'), hermes = store.mint('hermes', 'fixture');
    proc = spawn(process.execPath, [path.join(root, 'server.js')], { env: { ...process.env, COCKPIT_DIR: dir, CK_PROJECTS_DIR: path.join(dir, 'projects'), CK_TMUX_BIN: stub, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: 'ignore' });
    await waitForServer(`http://127.0.0.1:${port}`, proc, 60000);
    const request = (remote, route, token, body = {}) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: remote ? remotePort : port, path: route, method: 'POST', headers: { Host: remote ? 'isolation.test.ts.net' : `127.0.0.1:${port}`, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, res => {
        let text = ''; res.on('data', b => text += b); res.on('end', () => { let data; try { data = JSON.parse(text); } catch {} resolve({ status: res.statusCode, data }); });
      }); req.on('error', reject); req.end(JSON.stringify(body));
    });
    const pending = await request(false, '/api/chats', peer.token, { cwd: 'cockpit', profile: 'dev', title: 'Review required' });
    assert.equal(pending.status, 202); const id = pending.data.pendingApproval;
    for (const remote of [false, true]) for (const actor of [hermes, peer]) for (const action of ['approve', 'deny']) {
      const route = `/api/approvals/${id}/${action}`;
      for (const variant of [route, route + '/', route.replace('/' + action, '/' + action.toUpperCase()), route.replace('/' + action, '%2F' + action), route.replace('/approvals/', '/approvals//'), route + '?x=1']) {
        const response = await request(remote, variant, actor.token);
        assert.ok([401, 403].includes(response.status), `${remote ? 'remote' : 'local'} ${actor.scope} ${variant}: ${response.status}`);
        assert.equal(new ApprovalsStore({ stateDir: dir }).get(id).status, 'pending');
        assert.equal(fs.readFileSync(log, 'utf8'), '');
        assert.deepEqual(fs.existsSync(path.join(dir, 'chats.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'))) : [], []);
      }
    }
    const rpc = async (method, params, remote = false) => {
      const response = await request(remote, '/mcp', hermes.token, { jsonrpc: '2.0', id: 1, method, params });
      assert.equal(response.status, 200); return response.data;
    };
    const definitions = (await rpc('tools/list', {})).result.tools;
    const inputs = toolArguments(id);
    assert.deepEqual(definitions.map(tool => tool.name).sort(), Object.keys(inputs).sort());
    for (const remote of [false, true]) for (const definition of definitions) {
      const variants = definition.name === 'cockpit_approve' ? ['autonomous', 'operator_reply'].map(basis => ({ ...inputs[definition.name], basis })) : [inputs[definition.name]];
      for (const args of variants) {
        const response = await rpc('tools/call', { name: definition.name, arguments: args }, remote);
        assert.equal(response.error, undefined, JSON.stringify(response));
        assert.doesNotMatch(JSON.stringify(response), /Hermes policy not configured/);
        if (definition.name === 'cockpit_hosts') assert.equal(response.result.isError, undefined, JSON.stringify(response));
        assert.equal(new ApprovalsStore({ stateDir: dir }).get(id).status, 'pending');
        assert.equal(fs.readFileSync(log, 'utf8'), '');
      }
    }
  } finally { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); }
});
test('parsed peer route table contains no dev-approval POST route', () => {
  const source = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const start = source.indexOf('const PEER_ROUTES = [') + 'const PEER_ROUTES = '.length;
  const end = source.indexOf('];', start) + 1;
  assert.ok(start > 0 && end > start);
  const rows = vm.runInNewContext(source.slice(start, end), Object.create(null));
  assert.ok(rows.length > 0);
  for (const [method, route] of FORWARD_ROUTES) assert.ok(!(method === 'POST' && route.startsWith('/api/approvals')));
  assert.ok(!FORWARD_ROUTES.some(([, route]) => route === '/api/events-hermes'));
  assert.ok(SYSTEM_READ_ROUTES.some(([method, route]) => method === 'GET' && route === '/api/events-hermes'));
  for (const [method, route] of rows) assert.ok(!(method === 'POST' && route.startsWith('/api/approvals')), method + ' ' + route);
});
for (const operatorReply of ['off', 'questions']) test(`every Stage 2 MCP tool cannot call decide or decision HTTP routes (operatorReply=${operatorReply})`, async t => {
  const calls = [], requests = [];
  t.mock.method(ApprovalsStore.prototype, 'decide', (...args) => { calls.push(args); throw new Error('unexpected decide'); });
  for (const transport of [http, https]) for (const method of ['request', 'get']) t.mock.method(transport, method, (...args) => { requests.push(args); throw new Error('unexpected HTTP'); });
  t.mock.method(global, 'fetch', (...args) => { requests.push(args); throw new Error('unexpected fetch'); });
  const id = '00000000-0000-4000-8000-000000000001';
  const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
  policy.approvals.operatorReply = operatorReply;
  const tools = createTools({ policy, extraTools: [eventsExtraTool({ getEvents: () => null })], adapters: { listChats: () => [{ name: 'ck-h-fixture', createdBy: { scope: 'hermes', id: 'fixture' } }], buildSessions: () => [{ chatName: 'ck-h-fixture', state: 'idle' }], pendingFor: () => ({ kind: 'none' }), readTurns: () => [], readUsage: () => ({}) } });
  const args = toolArguments(id);
  assert.deepEqual(tools.list().map(x => x.name).sort(), Object.keys(args).sort());
  for (const tool of tools.list()) { assert.ok(tools.validate(tool.name, args[tool.name])); await tools.call(tool.name, args[tool.name], { actorId: 'fixture' }); }
  await tools.call('cockpit_approve', { ...args.cockpit_approve, basis: 'operator_reply' }, { actorId: 'fixture' });
  await assert.rejects(tools.call('cockpit_approve', { chat: id, choice: id }), { code: -32602 });
  assert.deepEqual(calls, []); assert.deepEqual(requests, []);
});
test('tool and future event modules contain no direct dev decision path', () => {
  for (const file of ['mcp-tools.js', 'mcp-events.js', 'peer-events.js']) {
    const target = path.join(root, file);
    const source = fs.readFileSync(target, 'utf8');
    assert.doesNotMatch(source, /approvals\.decide/);
    assert.doesNotMatch(source, /\/api\/approvals[^\n]*\/(?:approve|deny)/);
  }
});

function toolArguments(id) {
  return { cockpit_hosts: {}, cockpit_list: {}, cockpit_events: {}, cockpit_status: { chat: 'ck-h-fixture' }, cockpit_read: { chat: 'ck-h-fixture' }, cockpit_create: { prompt: 'test', workspace: 'cockpit', profile: 'dev' }, cockpit_say: { chat: 'ck-h-fixture', text: 'test' }, cockpit_approve: { chat: 'ck-h-fixture', choice: id, promptId: 'abcdef0123456789', basis: 'autonomous' }, cockpit_wait: { chat: 'ck-h-fixture', timeoutSec: 0 }, cockpit_wrap: { chat: 'ck-h-fixture' }, cockpit_resume: { chat: 'ck-h-fixture' }, cockpit_kill: { chat: 'ck-h-fixture' }, cockpit_approval_status: { approvalId: id }, cockpit_queue: {} };
}
