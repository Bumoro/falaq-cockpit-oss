const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-federation-')));
const source = path.join(__dirname, '..');
let a, b, peer, hermes, aPeer;
const seen = [];
async function start(label, extra = {}) {
  const dir = path.join(root, label); fs.mkdirSync(dir, { recursive: true });
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  fs.copyFileSync(path.join(source, 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: label === 'A' ? 'mini' : 'laptop', notify: { enabled: false }, peerPolicy: { workspaces: { cockpit: path.join(dir, 'workspace') } }, ...extra }));
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ name: 'ck-human', title: label, createdBy: { scope: 'ui' } }, { name: 'ck-closed', title: 'Archived', closed: true }]));
  fs.writeFileSync(path.join(dir, 'screen'), '──────\n❯ \n──────\n? for shortcuts\n');
  fs.writeFileSync(path.join(dir, 'sessions', 'fixture.json'), JSON.stringify({ sessionId: label, chatName: 'ck-human', state: 'idle', lastActivityAt: Date.now() }));
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${dir}/tmux.log'\nif [ "$1" = list-sessions ]; then echo ck-human; fi\nif [ "$1" = capture-pane ]; then cat '${dir}/screen'; fi\nexit 0\n`, { mode: 0o755 });
  const proc = spawn(process.execPath, [path.join(source, 'server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_REMOTE_PORT: '0', AGENT_DASHBOARD_PORT: String(port), CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const instance = { dir, base, proc, output: '' }; proc.stdout.on('data', d => instance.output += d); proc.stderr.on('data', d => instance.output += d);
  await waitForServer(base, proc); instance.ui = await (await fetch(base + '/api/token')).text(); return instance;
}
async function restart(instance) {
  const { dir, base } = instance;
  const proc = spawn(process.execPath, [path.join(source, 'server.js')], { env: { ...process.env, HOME: dir, COCKPIT_DIR: dir, CK_TMUX_BIN: path.join(dir, 'tmux'), CK_TEST_CMD: 'sleep 5', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_REMOTE_PORT: '0', AGENT_DASHBOARD_PORT: new URL(base).port, CK_CCUSAGE_CMD: '/usr/bin/false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  instance.proc = proc; proc.stdout.on('data', d => instance.output += d); proc.stderr.on('data', d => instance.output += d);
  await waitForServer(base, proc);
}
function enters() { return fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8').split('\n').filter(l => l.includes('send-keys') && l.includes('Enter')).length; }
async function queueRows() { return (await call(a, '/api/peers/queue')).body.items; }
async function call(instance, route, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(instance.base + route, { method, headers: { 'x-cockpit-token': instance.ui, 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text(); let data; try { data = JSON.parse(text); } catch (_) { data = text; }
  seen.push(text, JSON.stringify(Object.fromEntries(response.headers)));
  return { status: response.status, body: data, headers: response.headers };
}
async function until(fn, message) { for (let i = 0; i < 120; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); } assert.fail(message); }
before(async () => {
  b = await start('B');
  peer = execFileSync(process.execPath, [path.join(process.env.CK_REPO_ROOT, 'scripts/ck-token.js'), 'mint', '--scope', 'peer', '--label', 'disposable-federation'], { env: { ...process.env, COCKPIT_DIR: b.dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const dir = path.join(root, 'A'); fs.mkdirSync(path.join(dir, 'peers'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'peers', 'laptop.token'), peer, { mode: 0o600 });
  a = await start('A', { peers: [{ alias: 'laptop', url: b.base, tokenFile: 'peers/laptop.token' }] });
  const tokens = new TokenStore(a.dir); hermes = tokens.mint('hermes', 'disposable-hermes').token; aPeer = tokens.mint('peer', 'loop-denial').token;
  await until(async () => (await call(a, '/api/fleet')).body.chats.some(c => c.host === 'laptop'), 'peer cache becomes ready');
});
after(async () => {
  await stopServer(a?.proc); await stopServer(b?.proc);
  if (a && b) {
    const audit = fs.existsSync(path.join(a.dir, 'audit.jsonl')) ? fs.readFileSync(path.join(a.dir, 'audit.jsonl'), 'utf8') : '';
    const journal = fs.existsSync(path.join(a.dir, 'queue.jsonl')) ? fs.readFileSync(path.join(a.dir, 'queue.jsonl'), 'utf8') : '';
    for (const secret of [peer, a.ui, b.ui]) assert.ok(![a.output, b.output, audit, journal, ...seen].join('\n').includes(secret), 'credentials never appear in logs/state/responses');
    assert.ok(!a.output.includes('listen EPERM') && !b.output.includes('listen EPERM'));
  }
  fs.rmSync(root, { recursive: true, force: true });
});
test('two real servers expose fleet, preserve source pending omission and closed filtering', async () => {
  const fleet = (await call(a, '/api/fleet')).body;
  assert.deepEqual(fleet.hosts.map(h => h.alias), ['mini', 'laptop']);
  assert.deepEqual(fleet.chats.map(c => c.host).sort(), ['laptop', 'mini']);
  const local = (await call(b, '/api/chats')).body;
  assert.deepEqual(fleet.chats.filter(c => c.host === 'laptop').map(({ host, stale, ...c }) => c), local);
  assert.equal(fleet.sessions.some(s => Object.hasOwn(s, 'pending')), false);
  const closed = (await call(a, '/api/fleet?closed=1')).body.chats.filter(c => c.closed);
  assert.deepEqual(closed.map(c => c.host).sort(), ['laptop', 'mini']);
});
test('scope walls and exact routes prevent peer loops and raw controls', async () => {
  for (const credential of [peer, hermes, aPeer, '']) for (const route of ['/api/fleet', '/api/peers', '/api/peers/laptop/chats', '/api/peers/queue']) {
    const r = await call(a, route, { headers: { 'x-cockpit-token': '', Authorization: 'Bearer ' + credential } });
    assert.ok([401,403].includes(r.status), `${route}: ${r.status}`);
  }
  assert.equal((await call(a, '/api/peers/laptop/chats/ck-human/keys', { method: 'POST', body: { key: 'C-c' } })).status, 403);
  assert.equal((await call(a, '/api/peers/laptop/events-hermes')).status, 403);
  assert.equal((await call(a, '/api/peers/absent/chats')).status, 404);
});
test('a peer page origin reaches the human UI only', async () => {
  assert.equal((await call(a, '/api/fleet')).body.hosts.find(h => h.alias === 'laptop').pageUrl, b.base);
  assert.equal((await call(a, '/api/peers')).body.peers[0].pageUrl, b.base);
  for (const token of [hermes, aPeer]) for (const route of ['/api/peers', '/api/fleet', '/api/chats', '/api/sessions', '/api/status-summary', '/api/hermes/activity', '/api/events-hermes']) {
    const response = await fetch(a.base + route, { headers: { Authorization: 'Bearer ' + token } });
    assert.ok(!(await response.text()).includes(b.base), route);
  }
});
test('menu-key cannot forward a scoped bearer with a simultaneous valid UI credential', async () => {
  const paneCalls = () => fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8').split('\n')
    .filter(line => /^(capture-pane|send-keys|paste-buffer)\b/.test(line));
  const before = paneCalls();
  const tokens = new TokenStore(a.dir);
  const credentials = [hermes, aPeer, tokens.mint('approver', 'menu-approver').token];
  for (const credential of credentials) {
    // call supplies a valid x-cockpit-token too: the bearer must still lose.
    const result = await call(a, '/api/peers/laptop/chats/ck-human/menu-key', {
      method: 'POST', body: { key: '1', menuHash: 'a'.repeat(16), requestedBy: { scope: 'ui' } },
      headers: { Authorization: 'Bearer ' + credential },
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.error, 'human UI required');
  }
  assert.deepEqual(paneCalls(), before, 'target pane never captured or changed');
  assert.equal((await queueRows()).length, 0);
});
test('human UI answers a peer screen menu and stale hashes fail at the target', async () => {
  const screen = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/ask-single-v2.1.304.txt'), 'utf8');
  const sessionFile = path.join(b.dir, 'sessions', 'fixture.json');
  const originalSession = fs.readFileSync(sessionFile, 'utf8'), originalScreen = fs.readFileSync(path.join(b.dir, 'screen'), 'utf8');
  const route = '/api/peers/laptop/chats/ck-human/menu-key';
  try {
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: 'B', chatName: 'ck-human', provider: 'claude',
      state: 'needs_you', needsYou: { at: Date.now() }, lastActivityAt: Date.now() }));
    fs.writeFileSync(path.join(b.dir, 'screen'), screen);
    let pending;
    const readPending = async () => {
      const result = await call(a, '/api/peers/laptop/sessions');
      pending = result.body.find(row => row.chatName === 'ck-human')?.pending;
      return pending;
    };
    await until(async () => (await readPending())?.menuHash, 'peer exposes screen menu hash');
    assert.equal(pending.promptId, null); assert.equal(pending.fallback, 'screen');
    const previousHash = pending.menuHash;
    fs.writeFileSync(path.join(b.dir, 'screen'), screen.replace('Which fruit', 'Which fresh fruit'));
    const stale = await call(a, route, { method: 'POST', body: { key: '1', menuHash: previousHash } });
    assert.equal(stale.status, 409); assert.equal(stale.body.error, 'prompt changed');
    await until(async () => (await readPending())?.menuHash && pending.menuHash !== previousHash, 'peer refreshes changed menu hash');
    const before = fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8').split('\n').filter(line => line.includes('send-keys')).length;
    const answer = await call(a, route, { method: 'POST', body: { key: '1', menuHash: pending.menuHash } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const sent = fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8').split('\n').filter(line => line.includes('send-keys')).slice(before);
    assert.deepEqual(sent, ['send-keys -t =ck-human:0 -l 1']);
    assert.equal((await queueRows()).length, 0);
  } finally {
    fs.writeFileSync(sessionFile, originalSession);
    fs.writeFileSync(path.join(b.dir, 'screen'), originalScreen);
  }
});
test('forwarded input, key replay, body limits and UI mutation audit', async () => {
  const route = '/api/peers/laptop/chats/ck-human/input';
  for (const body of [{ text: 'no', queue: true }, { text: 'no', forceAppend: true }]) assert.equal((await call(a, route, { method: 'POST', body })).status, 400);
  assert.equal((await call(a, route, { method: 'POST', body: { text: 'a'.repeat(4001) } })).status, 413);
  const opts = { method: 'POST', body: { text: 'FEDERATION-AUDIT-MARKER' }, headers: { 'Idempotency-Key': 'integration-once' } };
  assert.equal((await call(a, route + '?x=SECRET', opts)).status, 200);
  assert.equal((await call(a, route, opts)).status, 200);
  const log = fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8');
  // The target's buffered input loads the text from a file; Enter must occur only once.
  assert.equal(log.split('\n').filter(l => l.includes('send-keys') && l.includes('Enter')).length, 1);
  await call(a, '/api/peers/garbage/path<script>?x=SECRET', { method: 'POST', body: {} });
  await until(() => fs.existsSync(path.join(a.dir, 'audit.jsonl')) && fs.readFileSync(path.join(a.dir, 'audit.jsonl'), 'utf8').includes('/api/peers/:invalid'), 'audit flush');
  const audit = fs.readFileSync(path.join(a.dir, 'audit.jsonl'), 'utf8');
  assert.ok(!audit.includes('FEDERATION-AUDIT-MARKER') && !audit.includes('SECRET'));
  const rows = audit.trim().split('\n').map(JSON.parse); assert.ok(rows.some(r => r.scope === 'ui' && r.path === route && r.status === 200));
});
test('offline create/input queue, never approve, cancellation and validation before enqueue', async () => {
  await stopServer(b.proc);
  const input = await call(a, '/api/peers/laptop/chats/ck-human/input', { method: 'POST', body: { text: 'queued only' } });
  assert.equal(input.status, 202); assert.ok(input.body.queued);
  assert.equal((await call(a, '/api/peers/laptop/chats', { method: 'POST', body: { prompt: 'x'.repeat(4097) } })).status, 413);
  const approve = await call(a, '/api/peers/laptop/chats/ck-human/approve', { method: 'POST', body: { choice: '1', promptId: '1234567890123456' } });
  assert.equal(approve.status, 503);
  const menu = await call(a, '/api/peers/laptop/chats/ck-human/menu-key', { method: 'POST', body: { key: '1', menuHash: 'a'.repeat(16) } });
  assert.equal(menu.status, 503);
  const items = (await call(a, '/api/peers/queue')).body.items;
  assert.equal(items.length, 1); assert.equal(items[0].preview, 'queued only'); assert.equal(Object.hasOwn(items[0], 'body'), false);
  assert.equal((await call(a, '/api/peers/queue/' + input.body.queued, { method: 'DELETE' })).body.status, 'cancelled');
  assert.equal((await call(a, '/api/peers/queue/' + input.body.queued + '/release', { method: 'POST' })).status, 409);
});
test('offline journal survives mini restart, drains once in lane order, and target replays stable keys', async () => {
  const route='/api/peers/laptop/chats/ck-human/input', before=enters();
  const opts=n=>({method:'POST',body:{text:`restart-input-${n}`},headers:{'Idempotency-Key':`restart-key-${n}`}});
  const first=await call(a,route,opts(1)), second=await call(a,route,opts(2));
  assert.equal(first.status,202);assert.equal(second.status,202);
  await stopServer(a.proc);await restart(a);
  fs.writeFileSync(path.join(b.dir,'sessions','fixture.json'),JSON.stringify({sessionId:'B',chatName:'ck-human',state:'running',lastActivityAt:Date.now()}));
  await restart(b);
  await until(async()=> (await queueRows()).find(r=>r.id===first.body.queued)?.lastError==='busy','busy queued head retries');
  const actorId=new TokenStore(b.dir).list().find(r=>r.scope==='peer').id;
  const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
  const forwardedKey=`ui:${digest('')}:${digest('restart-key-1')}`;
  const reserved=digest(JSON.stringify([actorId,forwardedKey]));
  assert.ok(!JSON.parse(fs.readFileSync(path.join(b.dir,'idempotency.json'),'utf8')).some(r=>r.id===reserved),'busy refusal releases reservation');
  fs.writeFileSync(path.join(b.dir,'sessions','fixture.json'),JSON.stringify({sessionId:'B',chatName:'ck-human',state:'idle',lastActivityAt:Date.now()}));
  await until(async()=> (await queueRows()).filter(r=>[first.body.queued,second.body.queued].includes(r.id)).every(r=>r.status==='delivered'),'restarted mini drains both items');
  assert.equal(enters()-before,2);
  assert.equal((await call(a,route,opts(1))).status,200);assert.equal((await call(a,route,opts(2))).status,200);assert.equal(enters()-before,2);
  const journal=fs.readFileSync(path.join(a.dir,'queue.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const attempts=journal.filter(r=>r.op==='attempt'&&[first.body.queued,second.body.queued].includes(r.id));
  assert.deepEqual(attempts.map(r=>r.id),[first.body.queued,first.body.queued,second.body.queued]);
  const dedup=JSON.parse(fs.readFileSync(path.join(b.dir,'idempotency.json'),'utf8'));assert.ok(dedup.filter(r=>r.response?.status===200).length>=2);
});
test('draft failure holds the following input until release, with mutation audit', async () => {
  await stopServer(b.proc);const route='/api/peers/laptop/chats/ck-human/input', before=enters();
  const first=await call(a,route,{method:'POST',body:{text:'held-head'},headers:{'Idempotency-Key':'held-head'}});
  const second=await call(a,route,{method:'POST',body:{text:'held-tail'},headers:{'Idempotency-Key':'held-tail'}});
  assert.equal(first.status,202);assert.equal(second.status,202);
  fs.writeFileSync(path.join(b.dir,'screen'),'──────\n❯ unsent draft\n──────\n? for shortcuts\n');await restart(b);
  await until(async()=> (await queueRows()).find(r=>r.id===second.body.queued)?.status==='held','draft holds followup')
  assert.equal((await queueRows()).find(r=>r.id===first.body.queued).status,'failed');assert.equal(enters(),before);
  fs.writeFileSync(path.join(b.dir,'screen'),'──────\n❯ \n──────\n? for shortcuts\n');
  const release='/api/peers/queue/'+second.body.queued+'/release';
  assert.equal((await call(a,release,{method:'POST'})).body.status,'pending');
  await until(async()=> (await queueRows()).find(r=>r.id===second.body.queued)?.status==='delivered','released followup delivers');assert.equal(enters(),before+1);
  await until(()=>fs.readFileSync(path.join(a.dir,'audit.jsonl'),'utf8').includes(release),'release audited');
  const rows=fs.readFileSync(path.join(a.dir,'audit.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.filter(r=>r.path===release&&r.scope==='ui'&&r.status===200).length,1);
});
test('forwarded screen preserves text; nondev creates once and dev create remains approval-gated', async () => {
  const screen=await call(a,'/api/peers/laptop/chats/ck-human/screen');assert.equal(screen.status,200);assert.equal(typeof screen.body,'string');assert.match(screen.body,/shortcuts/);
  const route='/api/peers/laptop/chats';
  const opts={method:'POST',body:{cwd:'cockpit',profile:'nondev',title:'Federated safe',model:'sonnet'},headers:{'Idempotency-Key':'nondev-once'}};
  const safe=await call(a,route,opts);assert.equal(safe.status,201,JSON.stringify(safe.body));assert.match(safe.body.name,/^ck-h-/);assert.deepEqual((await call(a,route,opts)).body,safe.body);
  const dev=await call(a,route,{method:'POST',body:{cwd:'cockpit',profile:'dev',title:'Federated approval',model:'sonnet'}});
  assert.equal(dev.status,202);assert.ok(dev.body.pendingApproval);assert.equal((await call(a,'/api/peers/laptop/approvals/'+dev.body.pendingApproval)).body.status,'pending');
});
test('forwarded ownership and workspace policy refusals preserve online status', async () => {
  for (const [route, opts] of [
    ['/api/peers/laptop/chats/ck-human', {method:'DELETE'}],
    ['/api/peers/laptop/chats', {method:'POST',body:{cwd:'unknown-workspace',profile:'nondev',title:'Forbidden workspace'}}],
  ]) {
    const denied=await call(a,route,opts);assert.equal(denied.status,403,JSON.stringify(denied.body));
    assert.equal((await call(a,'/api/peers')).body.peers[0].status,'online');
    assert.equal((await call(a,'/api/peers/laptop/chats')).status,200);
  }
});
test('forwarded approvals bind target hook evidence, reject stale commands and keep peer projections private', async () => {
  const { appendEvidence, evidencePath } = require('../hook-evidence');
  const sessionFile = path.join(b.dir, 'sessions', 'fixture.json');
  const evidenceFile = path.join(b.dir, 'sessions', 'B.json');
  const screenFile = path.join(b.dir, 'screen');
  const chatsFile = path.join(b.dir, 'chats.json');
  const originals = [sessionFile, screenFile, chatsFile].map(file => [file, fs.readFileSync(file)]);
  const route = '/api/peers/laptop/chats/ck-human/approve';
  const commands = ['printf FORWARDED-FIRST-PRIVATE', 'printf FORWARDED-SECOND-PRIVATE'];
  const keys = () => fs.readFileSync(path.join(b.dir, 'tmux.log'), 'utf8').split('\n')
    .filter(line => /^(send-keys|paste-buffer)\b/.test(line));
  const before = keys().length;
  const episode = Date.now();
  const bind = (id, command, offset) => {
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: 'B', chatName: 'ck-human', provider: 'claude',
      state: 'needs_you', needsYou: { at: episode + offset, message: 'Claude needs your permission' }, lastActivityAt: Date.now() }));
    fs.writeFileSync(screenFile, `────────────────────────\n Bash command\n Run shell command\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n ${command}\n╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again for: ${command} *\n   3. No\n Esc to cancel · Tab to amend\n`);
    assert.equal(appendEvidence(evidenceFile, { hook_event_name: 'PreToolUse', tool_use_id: id,
      tool_name: 'Bash', tool_input: { command } }), true);
  };
  const assertPrivate = pending => {
    assert.equal(Object.hasOwn(pending, 'displayCommand'), false);
    assert.equal(pending.title, 'Approve this action?');
    assert.deepEqual(pending.options.map(option => option.label), ['Yes', "Yes, and don't ask again", 'No']);
    for (const command of commands) assert.ok(!JSON.stringify(pending).includes(command));
  };
  const pending = async previous => {
    let result;
    await until(async () => {
      const response = await call(a, '/api/peers/laptop/sessions');
      assert.equal(response.status, 200);
      result = response.body.find(session => session.sessionId === 'B')?.pending;
      return result?.promptId && result.promptId !== previous;
    }, 'target exposes a fresh bound peer prompt');
    assert.match(result.promptId, /^[a-f0-9]{16}$/);
    assertPrivate(result);
    return result;
  };
  const approve = promptId => call(a, route, { method: 'POST', body: { choice: '1', promptId } });
  try {
    bind('forwarded-tool-first', commands[0], 1);
    const first = await pending();
    const accepted = await approve(first.promptId);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(keys().length, before + 1, 'current first prompt receives exactly one key');
    const duplicate = await approve(first.promptId);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error, 'already answered');
    assert.equal(keys().length, before + 1);

    appendEvidence(evidenceFile, { hook_event_name: 'PostToolUse', tool_use_id: 'forwarded-tool-first' });
    bind('forwarded-tool-second', commands[1], 2);
    const second = await pending(first.promptId);
    assert.notEqual(second.promptId, first.promptId);
    const stale = await approve(first.promptId);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'prompt changed');
    assert.equal(stale.body.pending.promptId, second.promptId);
    assertPrivate(stale.body.pending);
    assert.equal(keys().length, before + 1, 'stale forwarded approval sends zero additional keys');
    const current = await approve(second.promptId);
    assert.equal(current.status, 200, JSON.stringify(current.body));
    assert.equal(keys().length, before + 2, 'current second prompt receives exactly one key');

    appendEvidence(evidenceFile, { hook_event_name: 'PostToolUse', tool_use_id: 'forwarded-tool-second' });
    bind('forwarded-tool-unbound', 'printf EVIDENCE-DOES-NOT-MATCH-SCREEN', 3);
    fs.writeFileSync(screenFile, fs.readFileSync(screenFile, 'utf8').replaceAll('printf EVIDENCE-DOES-NOT-MATCH-SCREEN', commands[1]));
    const unbound = await approve(second.promptId);
    assert.equal(unbound.status, 409);
    // Reusing an answered ID after a new prompt appears reports the changed
    // prompt even when its current screen cannot bind to the new tool evidence.
    assert.equal(unbound.body.error, 'prompt changed');
    assert.equal(unbound.body.pending.promptId, null);
    // Human peer screen answers retain the displayed labels when tool binding
    // fails; private tool evidence and canonical command recovery stay hidden.
    assert.match(unbound.body.pending.menuHash, /^[a-f0-9]{16}$/);
    assert.equal(unbound.body.pending.fallback, 'screen');
    assert.equal(unbound.body.pending.options[1].persistent, true);
    for (const field of ['displayCommand', 'toolUse', 'approvalScope', 'body']) assert.equal(Object.hasOwn(unbound.body.pending, field), false);
    assert.equal(keys().length, before + 2, 'unbound target refuses forwarded approval without a key');
  } finally {
    for (const [file, contents] of originals) fs.writeFileSync(file, contents);
    fs.rmSync(evidencePath(evidenceFile), { force: true });
  }
});
test('two servers drain offline input over the ghost-suggestion fixture exactly once', async () => {
  const route = '/api/peers/laptop/chats/ck-human/input', before = enters();
  await stopServer(b.proc);
  const opts = { method: 'POST', body: { text: 'queued-ghost-once' }, headers: { 'Idempotency-Key': 'queued-ghost-once' } };
  const queued = await call(a, route, opts);
  assert.equal(queued.status, 202); assert.ok(queued.body.queued);
  fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/suggestion-ghost-v2.1.29x.txt'), path.join(b.dir, 'screen'));
  fs.writeFileSync(path.join(b.dir, 'sessions', 'fixture.json'), JSON.stringify({ sessionId: 'B', chatName: 'ck-human', state: 'idle', lastActivityAt: Date.now() }));
  await restart(b);
  await until(async () => (await queueRows()).find(row => row.id === queued.body.queued)?.status === 'delivered', 'ghost suggestion allows queued drain');
  assert.equal(enters() - before, 1);
  const row = (await queueRows()).find(item => item.id === queued.body.queued);
  assert.equal(row.attempts, 1); assert.equal(row.result.status, 200);
  assert.equal((await call(a, route, opts)).status, 200);
  assert.equal(enters() - before, 1, 'stable-key retry replays the delivered response');
});

test('revocation classifies auth_error and never queues another mutation', async () => {
  const tokens=new TokenStore(b.dir);tokens.revoke(tokens.list().find(r=>r.scope==='peer').id);
  // A rejected mutation yields the target's revoked-credential refusal without a version header.
  const rejected=await call(a,'/api/peers/laptop/chats/ck-human/input',{method:'POST',body:{text:'revoked attempt'}});
  assert.ok([401,403].includes(rejected.status));
  assert.equal((await call(a,'/api/peers')).body.peers[0].status,'auth_error');
  const count=(await queueRows()).length;
  assert.equal((await call(a,'/api/peers/laptop/chats/ck-human/input',{method:'POST',body:{text:'must not queue'}})).status,502);
  assert.equal((await queueRows()).length,count);
});
