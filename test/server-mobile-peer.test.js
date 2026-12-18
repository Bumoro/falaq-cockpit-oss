'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

test('paired phone without UI token can discover, read, send, approve and queue peer chats', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mobile-peer-'));
  const forwarded = [];
  const peer = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      forwarded.push({ route: req.url, method: req.method, body: text ? JSON.parse(text) : undefined });
      res.setHeader('X-Cockpit-Peer-Api', '1');
      res.setHeader('Content-Type', req.url.endsWith('/screen') ? 'text/plain' : 'application/json');
      const body = req.url === '/api/whoami' ? { scope: 'peer', id: 'fixture-peer', label: 'mini' }
        : req.url === '/api/sessions' ? []
        : req.url.startsWith('/api/chats?') || req.url === '/api/chats' ? [{ name: 'ck-laptop', title: 'Laptop chat', alive: true, createdBy: { scope: 'ui' } }]
        : req.url.endsWith('/screen') ? 'Laptop screen\nReady for a message'
        : req.url.endsWith('/messages') ? { messages: [{ role: 'assistant', text: 'Laptop reply' }] }
        : req.url === '/api/approvals' ? { approvals: [] } : { ok: true };
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
  let peerClosed = false, proc;
  t.after(async () => {
    await stopServer(proc);
    if (!peerClosed) await new Promise(resolve => peer.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(stateDir, 'peers'));
  fs.writeFileSync(path.join(stateDir, 'peers', 'laptop.token'), 'a'.repeat(64), { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'config.json'), JSON.stringify({ hostId: 'mini', update: { check: false, auto: false }, peers: [{ alias: 'laptop', url: `http://127.0.0.1:${peer.address().port}`, tokenFile: 'peers/laptop.token' }] }));
  const tmux = path.join(stateDir, 'tmux');
  fs.writeFileSync(tmux, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const port = await freePort(), remotePort = await freePort();
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, HOME: stateDir, COCKPIT_DIR: stateDir, CK_TMUX_BIN: tmux, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_ALLOWED_HOSTS: 'phone.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; proc.stderr.on('data', chunk => { stderr += chunk; });
  await waitForServer(`http://127.0.0.1:${port}`, proc);
  function request(route, { local = false, method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: local ? port : remotePort, path: route, method, headers: { Host: local ? `localhost:${port}` : 'phone.ts.net', 'Content-Type': 'application/json', ...headers } }, res => {
        let text = ''; res.on('data', chunk => { text += chunk; });
        res.on('end', () => { let body; try { body = JSON.parse(text); } catch (_) { body = text; } resolve({ status: res.statusCode, headers: res.headers, body }); });
      });
      req.on('error', reject); req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
  }
  const token = (await request('/api/token', { local: true })).body;
  const started = await request('/api/pair/start', { local: true, method: 'POST', headers: { 'x-cockpit-token': token }, body: { label: 'Fixture phone' } });
  assert.equal(started.status, 200);
  const paired = await request('/pair', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://phone.ts.net' }, body: 'code=' + started.body.code });
  assert.equal(paired.status, 302);
  const cookie = paired.headers['set-cookie'][0].split(';')[0];
  const headers = { cookie };
  const readRoutes = ['/api/peers', '/api/fleet', '/api/peers/queue', '/api/peers/laptop/chats/ck-laptop/screen', '/api/peers/laptop/chats/ck-laptop/messages', '/api/peers/laptop/approvals/00000000-0000-4000-8000-000000000001'];
  for (const route of readRoutes) {
    assert.equal((await request(route)).status, 401, `${route} requires credentials`);
    assert.equal((await request(route, { local: true })).status, 403, `${route} rejects unauthenticated local requests`);
    assert.equal((await request(route, { headers })).status, 200, `${route} accepts only device cookie`);
  }
  assert.match((await request(readRoutes[3], { headers })).body, /Laptop screen/);
  const inputRoute = '/api/peers/laptop/chats/ck-laptop/input';
  const approvalRoute = '/api/peers/laptop/chats/ck-laptop/approve';
  for (const [route, body] of [[inputRoute, { text: 'From the phone\nSecond line' }], [approvalRoute, { choice: '1', promptId: '1234567890abcdef' }]]) {
    assert.equal((await request(route, { method: 'POST', body })).status, 401);
    assert.equal((await request(route, { local: true, method: 'POST', body })).status, 403);
    assert.equal((await request(route, { method: 'POST', headers, body })).status, 200);
    assert.ok(forwarded.some(row => row.method === 'POST' && row.route === route.replace('/api/peers/laptop', '/api') && JSON.stringify(row.body) === JSON.stringify(route === inputRoute ? { text: body.text.replace(/\n/g, ' '), mode: 'paste' } : body)), `${route} reaches peer`);
  }
  const inputsBefore = forwarded.filter(row => row.route.endsWith('/input')).length;
  assert.equal((await request(inputRoute, { method: 'POST', headers: { cookie, Origin: 'https://evil.example' }, body: { text: 'cross-origin' } })).status, 403);
  assert.equal((await request(inputRoute, { method: 'POST', headers: { cookie, Authorization: 'Bearer invalid' }, body: { text: 'invalid bearer' } })).status, 403);
  assert.equal(forwarded.filter(row => row.route.endsWith('/input')).length, inputsBefore);
  assert.equal((await request('/api/peers', { local: true, headers: { 'x-cockpit-token': token } })).status, 200, 'existing local token auth stays valid');
  assert.equal((await request('/api/peers', { headers: { 'x-cockpit-token': token } })).status, 401, 'remote requests still require pairing');
  await new Promise(resolve => peer.close(resolve)); peerClosed = true;
  const queued = await request(inputRoute, { method: 'POST', headers, body: { text: 'Send when laptop returns' } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  assert.ok(queued.body.queued);
  const queue = await request('/api/peers/queue', { headers });
  assert.ok(queue.body.items.some(item => item.id === queued.body.queued && item.status === 'pending'));
  assert.doesNotMatch(stderr, /listen EPERM/);
});

test('peer_and_mcp_scope_get_count_not_questions', () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
  const dir = path.join(__dirname, 'fixtures/ask-multi');
  const tool = JSON.parse(fs.readFileSync(path.join(dir, 'tool-inputs.json'), 'utf8')).ask;
  const pane = fs.readFileSync(path.join(dir, 'ask-00-initial.txt'), 'utf8');
  const promptReader = require('../prompt-reader');
  const context = vm.createContext({ require: createRequire(path.join(__dirname, '..', 'server.js')), promptReader,
    pendingTool: () => tool, toolInputHash: () => 'h', approvalTarget: () => null });
  vm.runInContext(slice('function projectPending(', 'function approvalToolIdentity(') +
    slice('function projectedOptionsForScope(', 'const clip = ') + slice('function questionTool(', 'function pendingStart('), context);
  const bound = scope => {
    const pending = promptReader.parsePrompt(pane, { continuations: true });
    Object.defineProperty(pending, 'evidenceStable', { value: true });
    return context.bindPending(pending, { sessionId: 's', state: 'needs_you', needsYou: { at: 7 }, provider: 'claude' }, tool, scope, pane);
  };
  const ui = bound('ui');
  assert.equal(ui.questions.length, 3, 'UI scope gets the questions');
  assert.match(ui.questionsHash, /^[a-f0-9]{16}$/);
  for (const scope of ['peer', 'mcp', 'hermes']) {
    const other = JSON.parse(JSON.stringify(bound(scope)));
    assert.equal(other.questions, undefined, scope);
    assert.equal(other.questionsHash, undefined, scope);
  }
  const peerView = JSON.parse(JSON.stringify(context.projectPending(ui, 'peer')));
  assert.equal(peerView.questions, undefined, 'peer projection of a UI pending strips questions');
  assert.equal(peerView.questionsHash, undefined);
  assert.match(source, /questionCount: s\.state !== 'needs_you' \|\| !pending \|\| pending\.kind === 'none' \? 0 : pending\.questions\?\.length \|\| 1,/,
    'every scope sees only the count on the session');
});

test('bindPending ignores a question tool with no id, and a binding that moves drops the question projection', () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
  const dir = path.join(__dirname, 'fixtures/ask-multi');
  const tool = JSON.parse(fs.readFileSync(path.join(dir, 'tool-inputs.json'), 'utf8')).ask;
  const pane = fs.readFileSync(path.join(dir, 'ask-00-initial.txt'), 'utf8');
  const promptReader = require('../prompt-reader');
  const noId = { name: 'AskUserQuestion', input: tool.input };
  let fullCalls = 0;
  const context = vm.createContext({ require: createRequire(path.join(__dirname, '..', 'server.js')), promptReader,
    pendingTool: () => { fullCalls++; return noId; }, toolInputHash: () => 'h', approvalTarget: () => null });
  vm.runInContext(slice('function projectedOptionsForScope(', 'const clip = ') + slice('function questionTool(', 'function pendingStart('), context);
  const pending = promptReader.parsePrompt(pane, { continuations: true });
  Object.defineProperty(pending, 'evidenceStable', { value: true });
  context.bindPending(pending, { sessionId: 's', state: 'needs_you', needsYou: { at: 7 } }, noId, 'ui', pane);
  assert.equal(pending.questions, undefined);
  assert.equal(fullCalls, 0, 'no transcript read for an id-less tool');
  // pendingFromCapture: a hash published with a binding context that advanced is dropped whole.
  let reads = 0;
  const capture = vm.createContext({ segment: () => ({ dialog: { rows: [] } }), statusSummary: { dialogPresence: () => true },
    promptReader: { parsePrompt: () => ({ kind: 'choice', options: [{ key: '1', label: 'Red' }] }) },
    bindingContext: () => ({ n: ++reads > 1 ? 2 : 1, session: { sessionId: 's', state: 'needs_you' } }), sameBindingContext: (a, b) => a.n === b.n,
    pendingTool: () => null, _verifiedDialogKinds: new Map(), answered: new Map(), _pendingCache: new Map(), _unverifiedPanes: new Set(),
    bindPending: val => Object.assign(val, { questions: [{ text: 'Which color?' }], questionsHash: 'f'.repeat(16) }) });
  vm.runInContext(slice('function pendingFromCapture(', '\n// The set of transcript paths'), capture);
  const out = JSON.parse(JSON.stringify(capture.pendingFromCapture('ck-a', { ctxBefore: { n: 1, session: {} }, now: 0, binding: '', gen: 0 }, { pane: '' }, {})));
  assert.equal(out.questionsHash, undefined, 'no questions published across an advanced binding');
  assert.equal(out.questions, undefined);
});

test('hooked chats: AskUserQuestion is bound through the hook screen identity and the full transcript input', () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
  const dir = path.join(__dirname, 'fixtures/ask-multi');
  const tool = JSON.parse(fs.readFileSync(path.join(dir, 'tool-inputs.json'), 'utf8')).ask;
  const pane = fs.readFileSync(path.join(dir, 'ask-00-initial.txt'), 'utf8');
  const promptReader = require('../prompt-reader');
  const { toolInputHash } = require('../mcp-tools');
  const run = (identity, transcript) => {
    // As hook-evidence.js records it: unsupported tools keep only id, name and an input digest.
    const context = vm.createContext({ require: createRequire(path.join(__dirname, '..', 'server.js')), promptReader, toolInputHash, approvalTarget: () => null,
      pendingTool: (_s, opts = {}) => (opts.screenOnly ? identity : null),
      hookEvidence: () => ({ present: true }), transcriptMod: { readMcpTranscript: () => ({ pending: transcript }) } });
    vm.runInContext(slice('function projectedOptionsForScope(', 'const clip = ') + slice('function questionTool(', 'function pendingStart('), context);
    const pending = promptReader.parsePrompt(pane, { continuations: true });
    Object.defineProperty(pending, 'evidenceStable', { value: true });
    context.bindPending(pending, { sessionId: 's', state: 'needs_you', needsYou: { at: 7 }, transcriptPath: '/t.jsonl' }, null, 'ui', pane);
    return pending;
  };
  const identity = { id: tool.id, name: 'AskUserQuestion', inputHash: toolInputHash(tool.input) };
  assert.equal(run(identity, tool).questions?.length, 3, 'a hooked chat gets its questions');
  const edited = structuredClone(tool); edited.input.questions[0].question = 'Which colour?';
  assert.equal(run(identity, edited).questions, undefined, 'transcript input that does not match the hook digest fails closed');
  assert.equal(run(identity, { ...tool, id: 'toolu_other' }).questions, undefined, 'another tool call fails closed');
  assert.equal(run(identity, null).questions, undefined, 'no transcript, no questions');
  assert.equal(run({ ...identity, name: 'Bash' }, tool).questions, undefined);
});
