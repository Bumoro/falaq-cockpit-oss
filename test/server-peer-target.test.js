const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const { parsePrompt, promptId } = require('../prompt-reader');
function currentPromptId() {
  const pending = parsePrompt(fs.readFileSync(prompt, 'utf8'));
  const hook = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', 'test.json')));
  Object.defineProperty(pending, 'approvalScope', { value: [hook.sessionId, Number.isFinite(hook.needsYou?.at) ? hook.needsYou.at : null] });
  if (hook.provider === 'claude') {
    Object.defineProperty(pending, 'provider', { value: 'claude' });
    Object.defineProperty(pending, 'toolUse', { value: JSON.parse(fs.readFileSync(hook.transcriptPath)).message.content[0] });
  }
  return promptId(pending);
}
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-peer-server-')));
const source = path.join(__dirname, '..');
let proc, local, remote, ui, tokens, peer, stderr = '', approvedChat;
const log = path.join(dir, 'tmux.log');
const prompt = path.join(dir, 'screen.txt');
function request(base, route, { method = 'GET', token = peer, body, headers = {} } = {}) {
  const target = new URL(base + route);
  return new Promise((resolve, reject) => {
    const req = http.request(target, { method, agent: false, headers: {
      Host: base === remote ? 'peer.test.ts.net' : target.host,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      'Content-Type': 'application/json', ...headers,
    } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => text += chunk);
      res.on('end', () => { let data; try { data = JSON.parse(text); } catch (_) { data = text; } resolve({ status: res.statusCode, data, headers: res.headers }); });
    });
    req.on('error', error => { error.message += ' ' + method + ' ' + route; reject(error); }); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
function session(state = 'needs_you', changes = {}) {
  fs.writeFileSync(path.join(dir, 'sessions', 'test.json'), JSON.stringify({ sessionId: 'test', state, provider: 'codex', chatName: 'ck-human', lastActivityAt: Date.now(), ...changes }));
}
// Master's input policy (design rule 1): automation input, including peers, is idle-only.
function idle() { session('idle'); fs.writeFileSync(prompt, '──────\n❯ \n──────\n? for shortcuts\n'); }
function menu() { fs.writeFileSync(prompt, '────────────────────────\nDo you want to proceed?\n❯ 1. Yes, once\n  2. Yes, always\n  3. No\nPress enter to continue\n'); }
let legacyFixture;
before(async () => {
  const port = await freePort(), remotePort = await freePort(); local = `http://127.0.0.1:${port}`; remote = `http://127.0.0.1:${remotePort}`;
  fs.mkdirSync(path.join(dir, 'sessions')); fs.mkdirSync(path.join(dir, 'projects')); fs.mkdirSync(path.join(dir, 'workspace'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, allowedHosts: ['peer.test.ts.net'], peerPolicy: { workspaces: { cockpit: path.join(dir, 'workspace') } }, notify: { enabled: false } }));
  fs.copyFileSync(path.join(source, 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-human', title: 'Human', createdBy: { scope: 'ui' } }, { name: 'ck-h-legacy', title: 'Legacy' }]));
  fs.writeFileSync(prompt, '❯ ? for shortcuts\n');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = list-sessions ]; then echo ck-human; fi\nif [ "$1" = capture-pane ]; then
  if [ -f '${dir}/race-count' ]; then
    n=$(cat '${dir}/race-count'); n=$((n + 1)); echo "$n" > '${dir}/race-count'
    if [ "$n" -ge 3 ]; then cp '${dir}/race-draft' '${prompt}'; fi
  fi
  cat '${prompt}'; fi\nif [ "$1" = paste-buffer ] && [ -f '${dir}/after-paste.json' ]; then cp '${dir}/after-paste.json' '${dir}/sessions/test.json'; fi\nif [ "$1" = paste-buffer ] && [ -f '${dir}/post-paste' ]; then cp '${dir}/post-paste' '${prompt}'; fi\nexit 0\n`, { mode: 0o755 });
  // Mint through the real admin CLI, into disposable state only; never print the credential.
  peer = execFileSync(process.execPath, [path.join(process.env.CK_REPO_ROOT, 'scripts/ck-token.js'), 'mint', '--scope', 'peer', '--label', 'test-mini'], { env: { ...process.env, COCKPIT_DIR: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  tokens = new TokenStore(dir);
  fs.writeFileSync(path.join(dir, 'approvals.json'), JSON.stringify([{ id: '00000000-0000-4000-8000-000000000001', requestedBy: { scope: 'peer', id: tokens.list()[0].id, label: 'test-mini' }, body: { cwd: 'cockpit', profile: 'dev' }, createdAt: Date.now() - 86400001, status: 'pending' }]));
  const { IdempotencyStore } = require('../peer-target');
  const store = new IdempotencyStore(dir);
  const credential = tokens.mint('peer', 'legacy-upgrade');
  const credentialId = credential.id;
  const route = '/api/chats/ck-human/input', body = { text: 'LEGACY-ONCE', mode: 'paste' };
  const unknown = await store.begin(credentialId, 'legacy-unknown', 'POST', route, body);
  store.fail(unknown.id);
  const completed = await store.begin(credentialId, 'legacy-completed', 'POST', route, body);
  const responseBody = { sent: true, legacy: true };
  store.finish(completed.id, { status: 200, body: JSON.stringify(responseBody) });
  legacyFixture = { store, credential, route, body, unknown, completed, responseBody };
  proc = spawn(process.execPath, [path.join(source, 'server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_PROJECTS_DIR: path.join(dir, 'projects'), AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: ['ignore', 'ignore', 'pipe'] });

  proc.stderr.on('data', data => stderr += data);
  await waitForServer(local, proc); ui = await (await fetch(local + '/api/token')).text();
});
after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); assert.ok(!stderr.includes('listen EPERM'), stderr); });

for (const listener of ['local', 'remote']) test(`peer route matrix on ${listener} listener, without cookies`, async () => {
  const base = listener === 'local' ? local : remote;
  for (const route of ['/api/whoami', '/api/sessions', '/api/chats', ...['screen','cursor','messages','transcript'].map(a => '/api/chats/ck-human/' + a)]) {
    assert.equal((await request(base, route)).status, 200, route);
  }
  idle();
  assert.equal((await request(base, '/api/chats/ck-human/input', { method: 'POST', body: { text: 'matrix', mode: 'paste' } })).status, 200);
  session('running');
  assert.equal((await request(base, '/api/chats/ck-human/approve', { method: 'POST', body: { choice: '1', promptId: currentPromptId() || 'absent' } })).status, 409);
  for (const [method, route] of [ ['POST','/api/chats/ck-human/wrap'], ['POST','/api/chats/ck-human/resume'], ['DELETE','/api/chats/ck-human'] ]) {
    assert.deepEqual((await request(base, route, { method })).data, { error: 'peer may only manage its own chats' });
    const allowed = await request(base, route.replace('ck-human', 'ck-h-absent'), { method });
    assert.equal(allowed.status, 403, route + ' absent chat is not owned');
  }
  const deny = [
    ['POST', '/api/chats/ck-human/keys'], ['POST','/api/chats/ck-human/term'], ['POST','/api/chats/ck-human/upload'],
    ['GET','/api/chats/ck-human/files'], ['GET','/api/chats/ck-human/file'],
    ...['/api/update','/api/update/apply','/api/update/check','/api/update/config','/api/dispatch','/api/dispatch/run','/api/dispatch/kill','/api/autowrap','/api/tasks/actions','/api/sessions/save-kill','/api/duplicates/dismiss','/api/pair/start','/api/pair/revoke','/api/pair/devices','/api/token/rotate'].map(r => ['POST', r]),
    ...['/api/token','/api/duplicates','/api/pair/devices','/api/fleet','/api/peers','/api/peers/queue','/api/peers/laptop/chats','/api/approvals','/live','/m','/api/events'].map(r => ['GET',r]),
    ['PUT','/api/chats'], ['GET','/api/chats/ck-human/input'], ['POST','/api/chats/ck-human/screen'],
  ];
  for (const [method, route] of deny) assert.equal((await request(base, route, { method, ...(method === 'GET' ? {} : { body: {} }) })).status, 403, method + ' ' + route);
  assert.equal((await request(base, '/api/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'dispatch' } })).status, 400, 'dispatch reaches existing validation');
  for (const cwd of [path.join(dir, 'workspace'), '~/workspace', 'missing', '__proto__']) assert.equal((await request(base, '/api/chats', { method:'POST', body: { cwd, profile: 'dev' } })).status, 403);
  const created = await request(base, '/api/chats', { method: 'POST', body: { cwd: 'cockpit', title: listener + ' safe', profile: 'nondev', model: 'sonnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.profile, 'nondev');
  assert.deepEqual(Object.keys(created.data).sort(), ['name', 'profile', 'status', 'title']);
  assert.equal(fs.existsSync(path.join(dir, 'new-chat-defaults.json')), false);
});
test('remote UI token still needs pairing, and both listener Host boundaries remain closed', async () => {
  assert.equal((await request(remote, '/api/chats', { token: null, headers: { 'x-cockpit-token': ui } })).status, 401);
  assert.equal((await request(remote, '/api/sessions', { token: null })).status, 401);
  assert.equal((await request(remote, '/api/chats', { headers: { Host: '127.0.0.1' } })).status, 403);
  assert.equal((await request(local, '/api/chats', { headers: { Host: 'peer.test.ts.net' } })).status, 403);
});
test('peer dev create gates launch, own polling only, UI approves once, denied peers cannot decide', async () => {
  const body = { title: 'approved target', cwd: 'cockpit', profile: 'dev', model: 'sonnet', token: 'do-not-store', env: { secret: 'do-not-store' } };
  const headers = { 'Idempotency-Key': 'dev-create' };
  const created = await request(remote, '/api/chats', { method:'POST', body, headers });
  assert.equal(created.status, 202); const id = created.data.pendingApproval;
  assert.deepEqual((await request(remote, '/api/chats', { method:'POST', body, headers })).data, created.data);
  assert.ok(!fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8').includes('do-not-store'));
  assert.equal((await request(remote, '/api/approvals/' + id)).data.status, 'pending');
  const other = tokens.mint('peer','other').token;
  assert.equal((await request(remote, '/api/approvals/' + id, { token: other })).status, 404);
  for (const action of ['approve','deny']) assert.equal((await request(remote, '/api/approvals/' + id + '/' + action, { method:'POST' })).status, 403);
  const decision = await request(local, '/api/approvals/' + id + '/approve', { method:'POST', token:null, headers:{ 'x-cockpit-token':ui } });
  assert.equal(decision.status, 200, JSON.stringify(decision.data)); assert.equal(decision.data.status, 'approved'); approvedChat = decision.data.chatName;
  assert.ok((await request(remote, '/api/chats')).data.some(c => c.name === approvedChat));
  assert.equal((await request(local, '/api/approvals/' + id + '/approve', { method:'POST', token:null, headers:{ 'x-cockpit-token':ui } })).status, 409);
  assert.equal((await request(remote, '/api/approvals/' + id)).data.chatName, approvedChat);
  const omitted = await request(remote, '/api/chats', { method:'POST', body:{ cwd:'cockpit' } });
  assert.equal(omitted.status, 202, 'default profile must not bypass dev approval');
  assert.equal((await request(local, '/api/approvals/' + omitted.data.pendingApproval + '/deny', { method:'POST', token:null, headers:{ 'x-cockpit-token':ui } })).data.status, 'denied');
});
test('expired dev requests cannot be approved and config removal blocks a pending launch', async () => {
  const expired = '00000000-0000-4000-8000-000000000001';
  assert.equal((await request(remote, '/api/approvals/' + expired)).data.status, 'expired');
  const headers = { 'x-cockpit-token': ui };
  assert.equal((await request(local, '/api/approvals/' + expired + '/approve', { method: 'POST', token: null, headers })).status, 409);
  const created = await request(remote, '/api/chats', { method: 'POST', body: { cwd: 'cockpit', profile: 'dev' } });
  assert.equal(created.status, 202);
  const file = path.join(dir, 'config.json'), original = fs.readFileSync(file, 'utf8');
  const config = JSON.parse(original); config.peerPolicy.workspaces = {};
  try {
    fs.writeFileSync(file, JSON.stringify(config));
    const before = fs.readFileSync(log, 'utf8');
    assert.equal((await request(local, '/api/approvals/' + created.data.pendingApproval + '/approve', { method: 'POST', token: null, headers })).status, 403);
    assert.ok(!fs.readFileSync(log, 'utf8').slice(before.length).includes('new-session'));
  } finally { fs.writeFileSync(file, original); }
});

test('approved peer chat receives the ck-h- prefix', () => {
  assert.match(approvedChat, /^ck-h-/);
});
test('offered options are re-read fresh, unique prefixes only; approval replay sends one exact key', async () => {
  session(); menu();
  await request(remote, '/api/sessions'); // Prime both caches before changing disk state.
  session('running');
  assert.deepEqual((await request(remote, '/api/chats/ck-human/approve', { method:'POST', body:{ choice:'1', promptId: currentPromptId() || 'absent' } })).data, { error:'nothing pending', state:'running' });
  session(); menu();
  for (const choice of ['', 'Yes', 'rm -rf /', '9']) {
    const response = await request(remote, '/api/chats/ck-human/approve', { method:'POST', body:{ choice, promptId: currentPromptId() } });
    assert.equal(response.status, 400); assert.equal(response.data.error, 'no such option'); assert.equal(response.data.options.length, 3);
  }
  const before = fs.readFileSync(log,'utf8');
  const args = { method:'POST', body:{ choice:'yEs, o', promptId: currentPromptId() }, headers:{ 'Idempotency-Key':'approve-once' } };
  assert.equal((await request(remote, '/api/chats/ck-human/approve', args)).status, 200);
  fs.writeFileSync(prompt, '❯ ? for shortcuts\n');
  assert.equal((await request(remote, '/api/chats/ck-human/approve', args)).status, 200, 'replay original response');
  const added = fs.readFileSync(log,'utf8').slice(before.length).split('\n').filter(s => s.startsWith('send-keys'));
  assert.deepEqual(added, ['send-keys -t =ck-human:0 -l 1']);
  assert.equal((await request(remote, '/api/chats/ck-human/approve', { method:'POST', body:{ choice:'1', promptId: currentPromptId() || 'absent' } })).status, 409, 'empty current screen has no options');
  fs.writeFileSync(prompt, '────────────────────────\nDifferent UI question?\n❯ 1. Yes\n  2. Yes, always\n  3. No\nPress enter to continue\n');
  assert.equal((await request(local, '/api/chats/ck-human/approve', { method:'POST', token:null, headers:{ 'x-cockpit-token':ui }, body:{ choice:'3', promptId: currentPromptId() } })).status, 200, 'UI uses the same bound route');
});

test('prompt binding rejects changed menus and suppresses double approval during redraw', async () => {
  const actor = tokens.mint('peer', 'binding-test').token;
  session();
  const a = '────────────────────────\nRead README.md?\n❯ 1. Yes\n  2. No\nPress enter to continue\n';
  fs.writeFileSync(prompt, a);
  const idA = currentPromptId();
  // A read returns the shared hash used by the approving client.
  await new Promise(r => setTimeout(r, 1250));
  const visible = (await request(remote, '/api/sessions', { token: actor })).data.find(s => s.chatName === 'ck-human');
  assert.equal(visible.pending.promptId, idA);
  fs.writeFileSync(prompt, "────────────────────────\nRun rm -rf ~/example-app?\n❯ 1. Yes\n  2. Yes, don't ask\n  3. No\nPress enter to continue\n");
  const idB = currentPromptId();
  const before = fs.readFileSync(log, 'utf8');
  const changed = await request(remote, '/api/chats/ck-human/approve', { token: actor, method: 'POST', body: { choice: '1', promptId: idA } });
  assert.equal(changed.status, 409); assert.equal(changed.data.error, 'prompt changed');
  assert.equal(changed.data.pending.promptId, idB);
  assert.ok(!fs.readFileSync(log, 'utf8').slice(before.length).includes('send-keys'));
  const missing = await request(remote, '/api/chats/ck-human/approve', { token: actor, method: 'POST', body: { choice: '1' } });
  assert.equal(missing.status, 409);
  assert.equal(missing.data.error, 'promptId is required');
  const args = { token: actor, method: 'POST', body: { choice: '1', promptId: idB } };
  const results = await Promise.all([request(remote, '/api/chats/ck-human/approve', args), request(remote, '/api/chats/ck-human/approve', args)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(results.find(r => r.status === 409).data.error, 'already answered');
  assert.equal(fs.readFileSync(log, 'utf8').slice(before.length).split('\n').filter(l => l.startsWith('send-keys')).length, 1);
  // Force another capture while the same TUI frame remains on screen.
  await new Promise(r => setTimeout(r, 1300));
  const suppressed = (await request(remote, '/api/sessions', { token: actor })).data.find(s => s.chatName === 'ck-human');
  assert.equal(Object.hasOwn(suppressed, 'pending'), false, 'suppressed prompts omit the pending key');
});

test('peer stale approval cannot run a new command under identical permission options', async () => {
  const actor = tokens.mint('peer', 'command-binding').token;
  session();
  const pane = command => `────────────────────────\n Bash command\n ${command}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n`;
  const transcriptPath = path.join(dir, 'projects', 'pending.jsonl');
  const tool = command => fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tool-' + command, name: 'Bash', input: { command } },
  ] } }) + '\n');
  tool('printf FIRST > first.txt');
  session('needs_you', { provider: 'claude', transcriptPath });
  fs.writeFileSync(prompt, pane('printf FIRST > first.txt'));
  const firstId = currentPromptId();
  const before = fs.readFileSync(log, 'utf8');
  const args = { token: actor, method: 'POST', body: { choice: '1', promptId: firstId } };
  assert.equal((await request(remote, '/api/chats/ck-human/approve', args)).status, 200);
  tool('printf SECOND > second.txt');
  fs.writeFileSync(prompt, pane('printf SECOND > second.txt'));
  const secondId = currentPromptId();
  assert.notEqual(secondId, firstId);
  const replay = await request(remote, '/api/chats/ck-human/approve', args);
  assert.equal(replay.status, 409);
  assert.equal(replay.data.error, 'prompt changed');
  assert.equal(replay.data.pending.promptId, secondId);
  const sent = () => fs.readFileSync(log, 'utf8').slice(before.length).split('\n').filter(line => line.startsWith('send-keys'));
  assert.deepEqual(sent(), ['send-keys -t =ck-human:0 -l 1']);
  assert.equal((await request(remote, '/api/chats/ck-human/approve', { ...args, body: { choice: '1', promptId: secondId } })).status, 200);
  assert.equal(sent().length, 2);
});

test('ownership is recorded at creation and cannot be forged by title or request body', async () => {
  const owner = tokens.mint('peer', 'owner'), other = tokens.mint('peer', 'other-owner');
  const human = await request(local, '/api/chats', { method: 'POST', token: null, headers: { 'x-cockpit-token': ui }, body: { title: 'H notes', model: 'sonnet', createdBy: { scope: 'peer', id: owner.id } } });
  assert.equal(human.status, 201); assert.ok(!human.data.name.startsWith('ck-h-'));
  assert.deepEqual(human.data.createdBy, { scope: 'ui' });
  const before = fs.readFileSync(log, 'utf8');
  assert.equal((await request(remote, '/api/chats/' + human.data.name, { method: 'DELETE', token: owner.token })).status, 403);
  assert.equal((await request(remote, '/api/chats/ck-h-legacy', { method: 'DELETE', token: owner.token })).status, 403);
  assert.ok(!fs.readFileSync(log, 'utf8').slice(before.length).includes('kill-session'));
  const defaults = fs.readFileSync(path.join(dir, 'new-chat-defaults.json'), 'utf8');
  const own = await request(remote, '/api/chats', { method: 'POST', token: owner.token, body: { title: 'h-mine', cwd: 'cockpit', model: 'sonnet', profile: 'nondev', createdBy: { scope: 'peer', id: other.id } } });
  assert.equal(own.status, 201);
  assert.equal(fs.readFileSync(path.join(dir, 'new-chat-defaults.json'), 'utf8'), defaults);
  const row = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'))).find(c => c.name === own.data.name);
  assert.deepEqual(row.createdBy, { scope: 'peer', id: owner.id, principal: 'peer:owner' });
  assert.equal((await request(remote, '/api/chats/' + own.data.name, { method: 'DELETE', token: other.token })).status, 403);
  assert.equal((await request(remote, '/api/chats/' + own.data.name, { method: 'DELETE', token: owner.token })).status, 200);
  const approved = JSON.parse(fs.readFileSync(path.join(dir, 'chats.json'))).find(c => c.name === approvedChat);
  assert.deepEqual(approved.createdBy, { scope: 'peer', id: tokens.list()[0].id, principal: 'peer:test-mini' });
});

test('peer prompt cap counts UTF-8 bytes and applies to every profile', async () => {
  const token = tokens.mint('peer', 'prompt-limits').token;
  for (const profile of ['dev', 'nondev', 'dispatch']) {
    for (const prompt of [['x'.repeat(5120)], { text: 'x'.repeat(5120) }, null]) {
      assert.equal((await request(remote, '/api/chats', { method: 'POST', token, body: { cwd: 'cockpit', profile, prompt } })).status, 400);
    }
    for (const prompt of ['x'.repeat(5120), 'é'.repeat(2049), 'x'.repeat(100001)]) {
      assert.equal((await request(remote, '/api/chats', { method: 'POST', token, body: { cwd: 'cockpit', profile, prompt } })).status, 413);
    }
  }
});

test('approval refuses dead and unregistered chats even with an offered menu', async () => {
  for (const name of ['ck-h-legacy', 'ck-unregistered']) {
    assert.equal((await request(local, '/api/chats/' + name + '/approve', { method: 'POST', token: null, headers: { 'x-cockpit-token': ui }, body: { choice: '1' } })).status, 409);
  }
});

test('input idempotency replay never double-types, and binds key to actor and request', async () => {
  idle();
  const before = fs.readFileSync(log,'utf8');
  const args = { method:'POST', body:{ text:'PEER-ONCE', mode:'paste' }, headers:{ 'Idempotency-Key':'input-once' } };
  const responses = await Promise.all([request(remote, '/api/chats/ck-human/input',args), request(remote, '/api/chats/ck-human/input',args)]);
  assert.deepEqual(responses.map(r => r.status), [200,200]);
  // Paste mode loads text from a private temp file (never argv), so count the single paste-buffer call.
  assert.equal(fs.readFileSync(log,'utf8').slice(before.length).split('\n').filter(l => l.startsWith('paste-buffer')).length, 1);
  assert.equal((await request(remote, '/api/chats/ck-human/input',{ ...args, body:{ text:'different' } })).status,409);
});
test('upgraded peer input honors legacy credential unknown and completed reservations', async () => {
  idle();
  const { store, credential, route, body, unknown, completed, responseBody } = legacyFixture;
  const before = fs.readFileSync(log, 'utf8').length;
  const refused = await request(remote, route, { method: 'POST', token: credential.token, body, headers: { 'Idempotency-Key': 'legacy-unknown' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error, 'request outcome unknown; inspect the chat before retrying');
  const replay = await request(remote, route, { method: 'POST', token: credential.token, body, headers: { 'Idempotency-Key': 'legacy-completed' } });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, responseBody);
  assert.equal(fs.readFileSync(log, 'utf8').slice(before).split('\n').filter(line => line.startsWith('paste-buffer')).length, 0);
  assert.equal(store.read().filter(row => [unknown.id, completed.id].includes(row.id)).length, 2);
});
test('peer input over a suggestion ghost is delivered once across idempotent retries', async () => {
  idle();
  fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/suggestion-ghost-v2.1.29x.txt'), prompt);
  const before = fs.readFileSync(log, 'utf8').length;
  const args = { method: 'POST', body: { text: 'echo GHOST-OK', mode: 'paste' },
    headers: { 'Idempotency-Key': 'ghost-input-once' } };
  const first = await request(remote, '/api/chats/ck-human/input', args);
  const replay = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { ok: true });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, first.data);
  const calls = fs.readFileSync(log, 'utf8').slice(before).trim().split('\n');
  assert.ok(calls.some(line => line.startsWith('capture-pane ') && line.includes(' -e ')));
  assert.equal(calls.filter(line => line.startsWith('load-buffer ')).length, 1);
  assert.equal(calls.filter(line => line.startsWith('paste-buffer ')).length, 1);
  assert.deepEqual(calls.filter(line => line.startsWith('send-keys ')), ['send-keys -t =ck-human:0 Enter']);
});

test('peer numbered prompt submits once across retry after reading its real post-paste composer', async () => {
  idle();
  const text = '1. Reply only READY.';
  const rows = fs.readFileSync(path.join(__dirname, 'fixtures/blocked-create-after-paste.txt'), 'utf8').split('\n');
  const composer = rows.findLastIndex(row => row.includes('❯'));
  assert.ok(composer >= 0);
  rows[composer] = '❯ ' + text;
  fs.writeFileSync(path.join(dir, 'post-paste'), rows.join('\n'));
  const before = fs.readFileSync(log, 'utf8').length;
  try {
    const args = { method: 'POST', body: { text, mode: 'paste' }, headers: { 'Idempotency-Key': 'numbered-input-once' } };
    const first = await request(remote, '/api/chats/ck-human/input', args);
    const replay = await request(remote, '/api/chats/ck-human/input', args);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.deepEqual(first.data, { ok: true });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, first.data);
    const calls = fs.readFileSync(log, 'utf8').slice(before).trim().split('\n');
    assert.equal(calls.filter(line => line.startsWith('load-buffer ')).length, 1);
    assert.equal(calls.filter(line => line.startsWith('paste-buffer ')).length, 1);
    assert.deepEqual(calls.filter(line => line.startsWith('send-keys ')), ['send-keys -t =ck-human:0 Enter']);
  } finally {
    fs.rmSync(path.join(dir, 'post-paste'), { force: true });
    idle();
  }
});

test('default peer input refuses a draft with queue, then same-key retry delivers over a ghost once', async () => {
  idle();
  fs.writeFileSync(prompt, '──────\n❯ W\n──────\n? for shortcuts\n');
  const before = fs.readFileSync(log, 'utf8').length;
  const refused = await request(remote, '/api/chats/ck-human/input', {
    method: 'POST', body: { text: 'echo GHOST-OK', queue: true },
    headers: { 'Idempotency-Key': 'default-draft-refusal' },
  });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.data, { error: 'draft present' });
  assert.equal(fs.readFileSync(log, 'utf8').slice(before).split('\n').some(line =>
    /^(?:load-buffer|paste-buffer|send-keys) /.test(line)), false);

  fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/suggestion-ghost-v2.1.29x.txt'), prompt);
  const args = { method: 'POST', body: { text: 'echo GHOST-OK', queue: true },
    headers: { 'Idempotency-Key': 'default-draft-refusal' } };
  const first = await request(remote, '/api/chats/ck-human/input', args);
  const replay = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { ok: true });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, first.data);
  const calls = fs.readFileSync(log, 'utf8').slice(before).trim().split('\n');
  assert.equal(calls.filter(line => line.startsWith('load-buffer ')).length, 1);
  assert.equal(calls.filter(line => line.startsWith('paste-buffer ')).length, 1);
  assert.deepEqual(calls.filter(line => line.startsWith('send-keys ')), ['send-keys -t =ck-human:0 Enter']);
});

test('peer nondev create replay returns the original 201 and starts one chat', async () => {
  const before = fs.readFileSync(log, 'utf8');
  const args = { method: 'POST', body: { cwd: 'cockpit', profile: 'nondev', title: 'create once', model: 'sonnet' }, headers: { 'Idempotency-Key': 'create-once' } };
  const first = await request(remote, '/api/chats', args);
  const replay = await request(remote, '/api/chats', args);
  assert.equal(first.status, 201); assert.deepEqual(replay.data, first.data);
  assert.equal(fs.readFileSync(log, 'utf8').slice(before.length).split('\n').filter(line => line.startsWith('new-session')).length, 1);
});

test('revoked peer credentials cannot access either listener', async () => {
  const entry = tokens.mint('peer', 'revoke-test');
  for (const base of [local, remote]) assert.equal((await request(base, '/api/chats', { token: entry.token })).status, 200);
  tokens.revoke(entry.id);
  assert.equal((await request(local, '/api/chats', { token: entry.token })).status, 403);
  assert.equal((await request(remote, '/api/chats', { token: entry.token })).status, 401);
});

test('61st mutation is limited per principal and all peer reads/denials are audited without secrets', async () => {
  const limited = tokens.mint('peer','rate-test');
  idle();
  for (let i = 0; i < 60; i++) assert.equal((await request(remote, '/api/chats/ck-human/input', { method:'POST', token:limited.token, body:{} })).status,200);
  const response = await request(remote, '/api/chats/ck-human/input', { method:'POST', token:limited.token, body:{}, headers: { 'Idempotency-Key': 'rate-retry' } });
  assert.equal(response.headers['x-cockpit-peer-api'], '1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'idempotency.json'), 'utf8')).some(row => row.actorId === 'peer:rate-test'), false, 'rate refusal precedes durable reservation');
  assert.equal(response.status,429); assert.ok(Number(response.headers['retry-after']) > 0);
  const rotated = tokens.mint('peer', 'rate-test');
  assert.equal((await request(remote, '/api/chats/ck-human/input', { method: 'POST', token: rotated.token, body: {} })).status, 429, 'rotation retains the mutation budget');
  const auditRead = () => fs.readFileSync(path.join(dir,'audit.jsonl'),'utf8');
  for (let i = 0; i < 100 && !auditRead().includes('"status":429'); i++) await new Promise(r=>setTimeout(r,20));
  const rows = auditRead().trim().split('\n').map(JSON.parse);
  const calls = rows.filter(r => r.actorId === limited.id);
  assert.equal(calls.length,61); assert.ok(calls.every(r=>r.scope==='peer'));
  assert.ok(rows.some(r=>r.scope==='peer' && r.path==='/api/sessions' && r.status===200));
  assert.ok(rows.some(r=>r.scope==='peer' && r.path==='/api/token' && r.status===403));
  for (const secret of [peer, limited.token, ui, 'PEER-ONCE', 'do-not-store']) assert.ok(!auditRead().includes(secret));
});


test('owned routes fail closed without crashing when the chat registry is corrupt', async () => {
  const file = path.join(dir, 'chats.json'), original = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, '{broken');
    const response = await request(remote, '/api/chats/ck-h-legacy', { method: 'DELETE' });
    assert.equal(response.status, 503); assert.equal(response.data.error, 'chat registry unavailable');
    assert.equal(response.headers['x-cockpit-peer-api'], '1');
    assert.equal((await request(remote, '/api/whoami')).status, 200, 'server remains available');
  } finally { fs.writeFileSync(file, original); }
});


test('peer create caps title, model, effort and provider before storing or launching', async () => {
  const token = tokens.mint('peer', 'string-limits').token;
  const before = fs.readFileSync(log, 'utf8');
  const approvalsBefore = fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8');
  for (const profile of ['dev', 'nondev', 'dispatch']) {
    for (const [field, limit] of Object.entries({ title: 200, model: 64, effort: 64, provider: 64 })) {
      const result = await request(remote, '/api/chats', { method: 'POST', token, body: { cwd: 'cockpit', profile, [field]: 'x'.repeat(limit + 1) } });
      assert.equal(result.status, 400, `${profile} ${field}`);
    }
  }
  assert.equal((await request(remote, '/api/chats', { method: 'POST', token, body: { cwd: 'cockpit', title: 'x'.repeat(90000) } })).status, 400);
  assert.equal(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8'), approvalsBefore);
  assert.ok(!fs.readFileSync(log, 'utf8').slice(before.length).includes('new-session'));
  const boundary = { cwd: 'cockpit', title: 'x'.repeat(200), model: 'x'.repeat(64), effort: 'x'.repeat(64), provider: 'x'.repeat(64) };
  const result = await request(remote, '/api/chats', { method: 'POST', token, body: boundary });
  assert.equal(result.status, 202, 'exact field limits can enter dev review');
});

test('target MCP projection is peer-only and validates query privacy parameters', async () => {
  idle();
  const route = '/api/chats/ck-human/mcp?view=read&owned=0&hide=1';
  const result = await request(local, route);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.screen, undefined);
  assert.equal(typeof result.data.turns, 'string');
  assert.equal((await request(local, route, {token:null,headers:{'x-cockpit-token':ui}})).status, 403);
  assert.equal((await request(local, route + '&sent=bad')).status,400);
  assert.equal((await request(local, route + '&last=11')).status,400);
});


test('peer target projection exposes prose and tool names but hides prompt and tool payloads', async () => {
  const transcript = path.join(dir, 'projects', 'projection-transcript.jsonl');
  const row = (type, content) => JSON.stringify({ type, message: { role: type, content } });
  fs.writeFileSync(transcript, [
    row('user', 'OPERATOR_PRIVATE_PROMPT'),
    row('assistant', [
      { type: 'text', text: 'Visible assistant prose.' },
      { type: 'thinking', thinking: 'PRIVATE_THINKING' },
      { type: 'tool_use', id: 'projection-tool', name: 'Bash', input: { command: 'PRIVATE_COMMAND', description: 'PRIVATE_DESCRIPTION' } },
    ]),
    row('user', [{ type: 'tool_result', tool_use_id: 'projection-tool', content: 'PRIVATE_TOOL_OUTPUT' }]),
  ].join('\n') + '\n');
  idle();
  session('idle', { provider: 'claude', transcriptPath: transcript });
  try {
    for (const base of [local, remote]) {
      const result = await request(base, '/api/chats/ck-human/mcp?view=read&last=10&owned=0&hide=1');
      assert.equal(result.status, 200, JSON.stringify(result.data));
      assert.match(result.data.turns, /Visible assistant prose\./);
      assert.match(result.data.turns, /\[tool: Bash\]/);
      assert.match(result.data.turns, /the operator's prompt/);
      assert.doesNotMatch(JSON.stringify(result.data), /OPERATOR_PRIVATE_PROMPT|PRIVATE_THINKING|PRIVATE_COMMAND|PRIVATE_DESCRIPTION|PRIVATE_TOOL_OUTPUT/);
      for (const raw of ['screen', 'cursor', 'transcript', 'messages']) assert.equal(result.data[raw], undefined);
    }
  } finally { idle(); fs.rmSync(transcript, { force: true }); }
});


test('peer wrap enforces idle, draft and dialog guards with zero mutations', async () => {
  const registry = path.join(dir, 'chats.json');
  const original = fs.readFileSync(registry, 'utf8');
  const rows = JSON.parse(original);
  Object.assign(rows.find(c => c.name === 'ck-human'), { provider: 'claude', createdBy: { scope: 'peer', id: tokens.list().find(t => t.label === 'test-mini').id } });
  fs.writeFileSync(registry, JSON.stringify(rows));
  try {
    for (const kind of ['busy', 'draft', 'dialog']) {
      idle();
      if (kind === 'busy') session('running');
      if (kind === 'draft') fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/typed-draft-v2.1.29x.txt'), prompt);
      if (kind === 'dialog') menu();
      const before = fs.readFileSync(log, 'utf8').length;
      const result = await request(remote, '/api/chats/ck-human/wrap', { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'wrap-guard-' + kind } });
      assert.equal(result.status, 409, JSON.stringify(result.data));
      assert.equal(result.data.error, { busy: 'busy', draft: 'draft present', dialog: 'approval pending' }[kind]);
      assert.doesNotMatch(fs.readFileSync(log, 'utf8').slice(before), /^(?:load-buffer|paste-buffer|send-keys) /m);
    }
  } finally { fs.writeFileSync(registry, original); idle(); }
});

for (const late of [false, true]) test(`peer paste refuses a real draft (${late ? 'final capture' : 'preflight'})`, async () => {
  idle();
  const draft = path.join(__dirname, 'fixtures/dialogs/typed-draft-v2.1.29x.txt');
  if (late) {
    fs.copyFileSync(draft, path.join(dir, 'race-draft'));
    fs.writeFileSync(path.join(dir, 'race-count'), '0');
  } else fs.copyFileSync(draft, prompt);
  const before = fs.readFileSync(log, 'utf8').length;
  try {
    const result = await request(remote, '/api/chats/ck-human/input', { method: 'POST', body: { text: 'append', mode: 'paste' }, headers: { 'Idempotency-Key': 'paste-force-draft-' + late } });
    assert.equal(result.status, 409, JSON.stringify(result.data));
    assert.deepEqual(result.data, { error: 'draft present' });
    assert.doesNotMatch(fs.readFileSync(log, 'utf8').slice(before), /^(?:load-buffer|paste-buffer|send-keys) /m);
    if (late) assert.equal(Number(fs.readFileSync(path.join(dir, 'race-count'), 'utf8')), 3);
  } finally { fs.rmSync(path.join(dir, 'race-count'), { force: true }); idle(); }
});

test('peer wrap maps the final-capture draft race to 409 with zero mutations', async () => {
  const registry = path.join(dir, 'chats.json');
  const original = fs.readFileSync(registry, 'utf8');
  const rows = JSON.parse(original);
  Object.assign(rows.find(c => c.name === 'ck-human'), { provider: 'claude', createdBy: { scope: 'peer', id: tokens.list().find(t => t.label === 'test-mini').id } });
  fs.writeFileSync(registry, JSON.stringify(rows));
  try {
    idle();
    fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/typed-draft-v2.1.29x.txt'), path.join(dir, 'race-draft'));
    fs.writeFileSync(path.join(dir, 'race-count'), '0');
    const before = fs.readFileSync(log, 'utf8').length;
    const result = await request(remote, '/api/chats/ck-human/wrap', { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'wrap-final-draft' } });
    assert.equal(result.status, 409, JSON.stringify(result.data));
    assert.deepEqual(result.data, { error: 'draft present' });
    assert.equal(Number(fs.readFileSync(path.join(dir, 'race-count'), 'utf8')), 3);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8').slice(before), /^(?:load-buffer|paste-buffer|send-keys) /m);
  } finally { fs.rmSync(path.join(dir, 'race-count'), { force: true }); fs.writeFileSync(registry, original); idle(); }
});

test('peer version header covers early refusals and excludes revoked credentials', async () => {
  const owned = await request(remote, '/api/chats/ck-human', { method: 'DELETE' });
  assert.equal(owned.status, 403); assert.equal(owned.headers['x-cockpit-peer-api'], '1');
  for (const route of ['/api/whoami', '/api/token']) assert.equal((await request(remote, route)).headers['x-cockpit-peer-api'], '1');
  const entry = tokens.mint('peer', 'header-revoke'); tokens.revoke(entry.id);
  assert.equal((await request(remote, '/api/whoami', { token: entry.token })).headers['x-cockpit-peer-api'], undefined);
});
test('peer forceAppend is refused and queue cannot bypass busy; same-key retry succeeds once idle', async () => {
  const token = tokens.mint('peer', 'busy-retry').token;
  idle();
  const refusalStart = fs.readFileSync(log, 'utf8').length;
  for (const mode of [undefined, 'paste']) {
    const refused = await request(remote, '/api/chats/ck-human/input', { token, method: 'POST', body: { text: 'draft', mode, forceAppend: true } });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.data, { error: 'forceAppend is not allowed for peer' });
  }
  assert.doesNotMatch(fs.readFileSync(log, 'utf8').slice(refusalStart), /^(?:load-buffer|paste-buffer|send-keys) /m);
  session('running');
  const before = fs.readFileSync(log, 'utf8');
  const args = { token, method: 'POST', body: { text: 'RETRY-ONCE', mode: 'paste', queue: true }, headers: { 'Idempotency-Key': 'busy-retry' } };
  const busy = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(busy.status, 409); assert.equal(busy.data.error, 'busy');
  const rows = JSON.parse(fs.readFileSync(path.join(dir, 'idempotency.json'), 'utf8'));
  assert.equal(rows.some(row => row.actorId === 'peer:busy-retry'), false);
  assert.ok(!fs.readFileSync(log, 'utf8').slice(before.length).includes('paste-buffer'));
  idle();
  assert.equal((await request(remote, '/api/chats/ck-human/input', args)).status, 200);
  const replay = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(replay.status, 200); assert.equal(replay.headers['x-cockpit-peer-api'], '1');
  assert.equal(fs.readFileSync(log, 'utf8').slice(before.length).split('\n').filter(line => line.startsWith('paste-buffer')).length, 1);
});


test('approval-capacity 429 queues, then same-key retry creates exactly one approval', async t => {
  const { createPeers } = require('../peers');
  const credential = tokens.mint('peer', 'capacity-retry');
  const body = { cwd: 'cockpit', profile: 'dev', title: 'capacity retry' };
  const pending = [];
  for (let i = 0; i < 10; i++) {
    const result = await request(local, '/api/chats', { method: 'POST', token: credential.token, body });
    assert.equal(result.status, 202); pending.push(result.data.pendingApproval);
  }
  const senderDir = path.join(dir, 'capacity-sender'); fs.mkdirSync(senderDir);
  fs.writeFileSync(path.join(senderDir, 'peer.token'), credential.token, { mode: 0o600 });
  const peers = createPeers({ stateDir: senderDir, config: { hostId: 'sender', peers: [
    { alias: 'target', url: local, tokenFile: 'peer.token' },
  ] } });
  t.after(() => peers.stop());
  peers.start(); peers.touch(); await peers.poll();
  const options = { method: 'POST', route: '/api/chats', body, requestedBy: { scope: 'ui' }, idempotencyKey: 'capacity-same-key' };
  const queued = await peers.forward('target', options);
  assert.equal(queued.status, 202); assert.ok(queued.body.queued);
  assert.equal(queued.body.reason, 'too many pending approvals');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'idempotency.json'))).filter(row => row.actorId === 'peer:capacity-retry').length, 0);
  assert.equal((await request(local, '/api/approvals/' + pending[0], { method: 'DELETE', token: credential.token })).status, 200);
  await peers.queue.drain('target');
  const item = peers.queue.list({ requestedBy: { scope: 'ui' } })[0];
  assert.equal(item.status, 'delivered'); assert.ok(item.result.body.pendingApproval);
  const replay = await peers.forward('target', options);
  assert.equal(replay.status, 202); assert.equal(replay.body.pendingApproval, item.result.body.pendingApproval);
  const approvals = JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'))).filter(row => row.requestedBy.id === credential.id);
  assert.equal(approvals.length, 11); assert.equal(approvals.filter(row => row.status === 'pending').length, 10);
});

test('a busy refusal after paste remains recorded and replays without sending again', async t => {
  idle();
  const flag = path.join(dir, 'after-paste.json');
  fs.writeFileSync(flag, JSON.stringify({ sessionId: 'test', state: 'running', provider: 'codex', chatName: 'ck-human', lastActivityAt: Date.now() }));
  t.after(() => { fs.rmSync(flag, { force: true }); idle(); });
  const before = fs.readFileSync(log, 'utf8').length;
  const args = { method: 'POST', token: tokens.mint('peer', 'post-paste-refusal').token,
    body: { text: 'PASTED-ONCE', mode: 'paste' }, headers: { 'Idempotency-Key': 'post-paste-refusal' } };
  const first = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(first.status, 409); assert.equal(first.data.error, 'busy');
  assert.equal(first.data.detail, 'left in input box');
  fs.rmSync(flag); idle();
  const replay = await request(remote, '/api/chats/ck-human/input', args);
  assert.equal(replay.status, 409); assert.deepEqual(replay.data, first.data);
  const calls = fs.readFileSync(log, 'utf8').slice(before).split('\n');
  assert.equal(calls.filter(line => line.startsWith('paste-buffer ')).length, 1);
  assert.equal(calls.filter(line => line.startsWith('send-keys ')).length, 0);
});


test('pre-launch create validation refusals leave no completed reservation', async () => {
  const credential = tokens.mint('peer', 'create-validation');
  for (const [body, status, error] of [
    [{ cwd: 'missing-alias' }, 403, 'peer cwd must be an allowed workspace alias'],
    [{ cwd: 'cockpit', profile: 'unknown' }, 400, 'unknown permission profile'],
    [{ cwd: 'cockpit', profile: 'nondev', provider: 'invalid' }, 400, 'invalid provider'],
    [{ cwd: 'cockpit', profile: 'dispatch' }, 400, 'dispatch requires a git repo cwd and branch'],
  ]) {
    const result = await request(local, '/api/chats', { method: 'POST', token: credential.token, body, headers: { 'Idempotency-Key': 'validation-key' } });
    assert.equal(result.status, status); assert.equal(result.data.error, error);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'idempotency.json'))).filter(row => row.actorId === 'peer:create-validation').length, 0);
  }
});
