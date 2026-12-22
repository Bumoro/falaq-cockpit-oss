'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HermesLedger } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const { ApprovalsStore } = require('../approvals');
const { validatePolicy } = require('../hermes-policy');
const { createTools } = require('../mcp-tools');
function fixture(t, status = 'online') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-prompts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = new HermesLedger({ stateDir: root });
  const approvals = new ApprovalsStore({ stateDir: root });
  const policy = validatePolicy({ workspaces: { remote: { host: 'laptop', alias: 'test' } }, defaults: { model:'haiku', effort:'low', profile:'nondev' }, allowModels:['haiku'], caps:{ createsPerDay:100, liveHermesChats:20, weeklyUsageStopPct:85, callsPerMinute:60 }, readMaxChars:8000 });
  const calls = [], delivered = [], queued = [];
  const gateway = { status: () => ({ status }), rows: () => ({ chats: [] }), async forward(host, method, route, body, options) {
    calls.push({ host, method, route, body });
    if (route === '/api/chats') {
      if (status === 'offline') { queued.push(body); return { queued: String(queued.length) }; }
      if (body.profile === 'dev') { const entry = approvals.create(body, options.requestedBy); return { status:202, body:{pendingApproval:entry.id} }; }
      delivered.push(body.prompt); return { status:201, body:{name:'ck-h-test'} };
    }
    return { status:200, body:approvals.get(route.split('/').at(-1)) };
  } };
  const api = createHermesActions({ policy, ledger, approvals, gateway, chats:()=>[], actions:{} });
  return { api, ledger, approvals, calls, queued, delivered, policy, gateway, call:(name,args)=>api.call('cockpit_'+name,args,{actorId:'test'}) };
}
for (const prompt of ['short prompt', 'x'.repeat(1001), 'first\nsecond']) test(`laptop dev approval preserves ${prompt.length}-character first prompt`, async t => {
  const f = fixture(t);
  const pending = await f.call('create',{workspace:'remote', profile:'dev', prompt});
  assert.equal(pending.status,'pending_approval');
  const id = pending.approvalId.split(':')[1];
  await f.approvals.decide(id, 'approve', async body => { f.delivered.push(body.prompt); return {name:'ck-h-dev'}; });
  assert.deepEqual(f.delivered,[prompt]);
});
for (const bytes of [1000,1001,4096]) test(`offline single-line ${bytes}-byte prompt queues intact`, async t => {
  const f=fixture(t,'offline'), prompt='x'.repeat(bytes);
  const result=await f.call('create',{workspace:'remote',prompt});
  assert.equal(result.status,'queued'); assert.equal(f.queued[0].prompt,prompt);
});
for (const [prompt,reason] of [['x'.repeat(4097),/4096 bytes/],['one\ntwo',/multi-line/],['é'.repeat(2049),/4096 bytes/]]) test(`offline prompt refuses unsupported shape: ${prompt.length} chars`, async t => {
  const f=fixture(t,'offline'); await assert.rejects(f.call('create',{workspace:'remote',prompt}),reason); assert.equal(f.calls.length,0);
});
test('online oversized dev prompt refuses before reserving or forwarding',async t=>{
  const f=fixture(t); await assert.rejects(f.call('create',{workspace:'remote',profile:'dev',prompt:'x'.repeat(4097)}),/dev.*4096 bytes/); assert.equal(f.calls.length,0); assert.equal(f.ledger.pendingCreates(),0);
});
for (const suffix of ['../chats/ck-alex/mcp?view=read&hide=0&owned=1','%2e%2e/chats/ck-alex','..\\chats\\ck-alex','%2Fchats','ABCDEFAB-1234-1234-1234-123456789abc']) test(`approval route injection is refused before transport: ${suffix}`,async t=>{
  const f=fixture(t); await assert.rejects(f.call('approval_status',{approvalId:'laptop:'+suffix}),/invalid approvalId/); assert.equal(f.calls.length,0);
});
test('valid approval id works and MCP schema rejects path injection',async t=>{
  const f=fixture(t), pending=await f.call('create',{workspace:'remote',profile:'dev',prompt:'hello'});
  assert.equal((await f.call('approval_status',{approvalId:pending.approvalId})).status,'pending');
  const tools=createTools({policy:f.policy,adapters:{},hermesActions:f.api,ledger:f.ledger,gateway:f.gateway});
  assert.equal(tools.validate('cockpit_approval_status',{approvalId:pending.approvalId}),true);
  assert.equal(tools.validate('cockpit_approval_status',{approvalId:'laptop:../chats/ck-alex/mcp?hide=0'}),false);
});
test('direct action chat paths reject malformed IDs before transport',async t=>{
  const f=fixture(t); for (const chat of ['laptop:ck-x/../ck-y','laptop:ck-x%2fy','laptop:ck-x\\y']) await assert.rejects(f.call('say',{chat,text:'hello'}),/invalid chat/); assert.equal(f.calls.length,0);
});
test('disconnect between launch readiness and paste refuses without queueing or claiming delivery', async t => {
  const f = fixture(t), queued = [];
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = source.indexOf('function createHermesGateway('), end = source.indexOf('\nconst hermesGateway =', start);
  const createGateway = vm.runInNewContext(source.slice(start, end) + '\ncreateHermesGateway', {
    require: name => require(path.join(__dirname, '..', name)), URL, Buffer, setTimeout, clearTimeout,
  });
  let online = true;
  const peers = {
    list: () => [{ alias: 'laptop', status: online ? 'online' : 'offline' }],
    fleet: () => ({ sessions: [], chats: [] }), queue: { list: () => [] },
    async forward(_host, options) {
      if (options.route === '/api/chats') return { status: 201, body: { name: 'ck-h-drop' } };
      if (options.body.checkOnly) { online = false; return { status: 200, body: { ok: true } }; }
      if (!options.noQueue) { queued.push(options); return { queued: 'late-paste' }; }
      return { status: 503, body: { error: 'laptop offline' } };
    },
  };
  const api = createHermesActions({ policy: f.policy, ledger: f.ledger, approvals: f.approvals,
    gateway: createGateway(peers, f.ledger), chats: () => [], actions: {} });
  await assert.rejects(api.call('cockpit_create', { workspace: 'remote', prompt: 'first\n' + 'x'.repeat(5000) }, { actorId: 'test' }),
    error => error.chat === 'laptop:ck-h-drop' && error.message === 'chat laptop:ck-h-drop started; first prompt outcome unknown. Check it with cockpit_read before sending anything; do not re-send blindly.');
  assert.equal(queued.length, 0);
  assert.equal(f.ledger.entries().some(row => row.status === 'sent'), false);
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', 'ck-h-drop'), []);
  assert.equal(f.ledger.liveChats().length, 1, 'the already-started chat remains accounted for');
});
for (const response of [new Error('socket reset'), { status: 503, body: { error: 'laptop offline' } },
  { status: 500, body: { error: 'internal error' } }, { status: 504, body: { error: 'peer timeout' } },
  { status: 409, body: { error: 'outcome unknown' } }]) {
  test(`uncertain laptop first prompt preserves recovery warning (${response.status})`, async t => {
    const f = fixture(t);
    f.gateway.forward = async (_host, _method, route, body) => {
      if (route === '/api/chats') return { status: 201, body: { name: 'ck-h-uncertain' } };
      if (body.checkOnly) return { status: 200, body: { ok: true } };
      if (response instanceof Error) throw response;
      return response;
    };
    await assert.rejects(f.call('create', { workspace: 'remote', prompt: 'first\nsecond' }), error => {
      assert.equal(error.chat, 'laptop:ck-h-uncertain');
      assert.equal(error.message, 'chat laptop:ck-h-uncertain started; first prompt outcome unknown. Check it with cockpit_read before sending anything; do not re-send blindly.');
      assert.doesNotMatch(error.message, /not delivered|cockpit_say/);
      return true;
    });
    assert.deepEqual(f.ledger.promptHashes('test', 'laptop', 'ck-h-uncertain'), []);
    assert.equal(f.ledger.liveChats().length, 1);
    assert.equal(f.ledger.entries().filter(row => row.kind === 'first_prompt').at(-1).status, 'pending');
  });
}
test('pending laptop initial prompt survives restart and gains its hash only after fresh online evidence', async t => {
  const f = fixture(t), remote = { name: 'ck-h-pending', host: 'laptop', alive: true, pendingPrompt: true };
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = source.indexOf('function createHermesGateway('), end = source.indexOf('\nconst hermesGateway =', start);
  const createGateway = vm.runInNewContext(source.slice(start, end) + '\ncreateHermesGateway', {
    require: name => require(path.join(__dirname, '..', name)), URL, Buffer, setTimeout, clearTimeout,
  });
  let status = 'online';
  const peers = {
    list: () => [{ alias: 'laptop', status }],
    fleet: () => ({ sessions: [], chats: [remote] }), queue: { list: () => [] },
    forward: async () => ({ status: 201, body: { name: remote.name, promptPending: true } }),
  };
  const actions = ledger => createHermesActions({ policy: f.policy, ledger, approvals: f.approvals,
    gateway: createGateway(peers, ledger), chats: () => [], actions: {} });
  const api = actions(f.ledger);
  const launched = await api.call('cockpit_create', { workspace: 'remote', prompt: 'eventual task' }, { actorId: 'test' });
  assert.equal(launched.firstPrompt, 'pending');
  await api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', remote.name), []);
  // Reload every in-process tracker from disk, as a mini server restart would.
  const recovered = new HermesLedger({ stateDir: path.dirname(f.ledger.file) });
  const restarted = actions(recovered);
  remote.pendingPrompt = false; remote.firstPromptSentAt = Date.now(); status = 'offline';
  await restarted.reconcile();
  assert.deepEqual(recovered.promptHashes('test', 'laptop', remote.name), []);
  status = 'online'; remote.stale = true;
  await restarted.reconcile();
  assert.deepEqual(recovered.promptHashes('test', 'laptop', remote.name), []);
  remote.stale = false;
  remote[Symbol.for('cockpit.hermesFleetSnapshotAt')] = recovered.now() + 1001;
  await restarted.reconcile(); await restarted.reconcile();
  assert.deepEqual(recovered.promptHashes('test', 'laptop', remote.name), [require('../hermes-ledger').promptHash('eventual task')]);
  assert.equal(recovered.entries().filter(row => row.kind === 'prompt' && row.status === 'sent').length, 1);
});

async function realPeerFixture(t) {
  const f = fixture(t), root = path.dirname(f.ledger.file), vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const extract = (name, end) => vm.runInNewContext(source.slice(source.indexOf('function ' + name + '('), source.indexOf(end, source.indexOf('function ' + name + '('))) + '\n' + name, {
    require: name => require(path.join(__dirname, '..', name)), URL, Buffer, setTimeout, clearTimeout,
  });
  let now = Date.now();
  const ledger = new HermesLedger({ stateDir: root, now: () => now });
  fs.writeFileSync(path.join(root, 'peer.token'), 'a'.repeat(64), { mode: 0o600 });
  const remote = { name: 'ck-h-real', alive: true, pendingPrompt: true };
  let inputResponse = { status: 200, body: { ok: true } };
  const clock = extract('createHermesFleetClock', '\nconst hermesFleetClock =')(async (url, options) => {
    let status = 200, body = [];
    if (url.pathname === '/api/whoami') body = { scope: 'peer', id: 'peer:mini' };
    else if (url.pathname === '/api/chats' && options.method === 'POST') {
      // The real target's peer-scoped create response omits delivery flags.
      status = 201; body = { name: remote.name, title: 'Test', profile: 'nondev' };
    } else if (url.pathname === '/api/chats') body = [remote];
    else if (url.pathname.endsWith('/input')) {
      if (JSON.parse(options.body).checkOnly) body = { ok: true };
      else {
        if (inputResponse instanceof Error) throw inputResponse;
        status = inputResponse.status; body = inputResponse.body;
      }
    }
    return new Response(JSON.stringify(body), { status, headers: { 'X-Cockpit-Peer-Api': '1' } });
  }, () => now);
  const peers = require('../peers').createPeers({ stateDir: root, now: () => now,
    config: { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:12345', tokenFile: 'peer.token' }] }, fetchImpl: clock.fetch });
  clock.wrap(peers); t.after(() => peers.stop()); peers.start(); peers.touch(); await peers.poll();
  const gateway = extract('createHermesGateway', '\nconst hermesGateway =')(peers, ledger);
  const api = createHermesActions({ policy: f.policy, ledger, approvals: f.approvals, gateway, chats: () => [], actions: {} });
  const tools = createTools({ policy: f.policy, adapters: {}, hermesActions: api, ledger, gateway });
  return { ...f, ledger, remote, api, tools, peers, advance: ms => { now += ms; }, respond: response => { inputResponse = response; },
    call: prompt => api.call('cockpit_create', { workspace: 'remote', prompt }, { actorId: 'test' }) };
}
for (const outcome of ['sent', 'promptUndelivered', 'closed', 'dead']) test(`real peers online create first prompt waits for fresh ${outcome === 'promptUndelivered' ? 'draft refusal' : outcome} evidence`, async t => {
  const f = await realPeerFixture(t), prompt = 'private task';
  const project = () => require('../mcp-projection').projectPeer(f.remote.name,
    new URLSearchParams('view=read&hide=1&owned=1&sent=' + f.ledger.promptHashes('test', 'laptop', f.remote.name).join(',')), {
      listChats: () => [f.remote], buildSessions: () => [{ chatName: f.remote.name, state: 'idle' }],
      readTurns: () => [{ role: 'user', text: prompt }], pendingFor: () => null,
    });
  if (outcome === 'promptUndelivered') {
    // B's startup send refused a draft; its peer create response still omits this flag.
    f.remote.pendingPrompt = false; f.remote.promptUndelivered = true;
  }
  const created = await f.call(prompt);
  assert.equal(created.firstPrompt, 'pending');
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), [], 'create response cannot claim Hermes provenance');
  assert.match((await project()).turns, /the operator's prompt/);
  assert.doesNotMatch((await project()).turns, /private task/);
  f.remote.pendingPrompt = false;
  if (outcome === 'sent') f.remote.firstPromptSentAt = f.ledger.now();
  else if (outcome === 'dead') f.remote.alive = false;
  else f.remote[outcome] = true;
  await f.peers.poll(); await f.api.reconcile();
  assert.equal(f.ledger.entries().filter(row => row.kind === 'first_prompt').at(-1).status, 'pending', 'same-time evidence is ignored');
  f.advance(1000); await f.peers.poll(); await f.api.reconcile();
  assert.equal(f.ledger.entries().filter(row => row.kind === 'first_prompt').at(-1).status, 'pending', 'one-second margin is strict');
  f.advance(4000); await f.peers.poll(); await f.api.reconcile(); await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), outcome === 'sent' ? [require('../hermes-ledger').promptHash(prompt)] : []);
  const settled = f.ledger.entries().filter(row => outcome === 'sent' ? row.kind === 'prompt' && row.status === 'sent' : row.kind === 'first_prompt' && row.status === 'failed');
  assert.equal(settled.length, 1);
  if (outcome === 'sent') assert.match((await project()).turns, /private task/);
  else assert.doesNotMatch((await project()).turns, /private task/);
});
test('real peers successful long first prompt remains pending until fleet evidence', async t => {
  const f = await realPeerFixture(t), prompt = 'first\nsecond';
  const result = await f.call(prompt);
  assert.equal(result.firstPrompt, 'pending');
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), []);
  f.remote.pendingPrompt = false; f.remote.firstPromptSentAt = f.ledger.now();
  f.advance(5000); await f.peers.poll(); await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), [require('../hermes-ledger').promptHash(prompt)]);
});
test('real peers unknown first prompt MCP response never invites cockpit_say', async t => {
  const f = await realPeerFixture(t);
  f.respond({ status: 409, body: { error: 'outcome unknown' } });
  const result = await f.tools.call('cockpit_create', { workspace: 'remote', prompt: 'first\nsecond' }, { actorId: 'test' });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.doesNotMatch(text, /cockpit_say/);
  const body = JSON.parse(text);
  const message = 'chat laptop:ck-h-real started; first prompt outcome unknown. Check it with cockpit_read before sending anything; do not re-send blindly.';
  assert.equal(body.error, message); assert.equal(body.guidance, message); assert.equal(body.chat, 'laptop:ck-h-real');
  assert.deepEqual(Object.keys(body).sort(), ['chat', 'error', 'guidance']);
});
for (const delivered of [true, false]) test(`real peers cached first-prompt ${delivered ? 'delivery' : 'failure'} predating a mutation is ignored`, async t => {
  const f = await realPeerFixture(t), hash = require('../hermes-ledger').promptHash('initial task');
  f.remote.pendingPrompt = false;
  if (delivered) f.remote.firstPromptSentAt = f.ledger.now();
  else f.remote.promptUndelivered = true;
  f.advance(5000); await f.peers.poll();
  f.advance(-1000); // Persist the mutation one second before the captured poll.
  f.ledger.append({ actorId: 'test', host: 'laptop', kind: 'create', chat: f.remote.name, status: 'started' });
  f.ledger.append({ actorId: 'test', host: 'laptop', kind: 'first_prompt', chat: f.remote.name, promptHash: hash, status: 'pending' });
  f.advance(1000);
  await f.api.reconcile();
  assert.equal(f.ledger.entries().at(-1).status, 'pending', 'snapshot exactly one second after mutation cannot settle first prompt');
  f.advance(1000); await f.api.reconcile();
  assert.equal(f.ledger.entries().at(-1).status, 'pending', 'passing time cannot freshen cached evidence');
  f.advance(4000); await f.peers.poll(); await f.api.reconcile();
  assert.equal(f.ledger.entries().at(-1).status, delivered ? 'sent' : 'failed');
});
test('real peers draft refusal during long first prompt retires its pending hash', async t => {
  const f = await realPeerFixture(t);
  f.respond({ status: 409, body: { error: 'draft present' } });
  await assert.rejects(f.call('first\nsecond'), /first prompt was not delivered/);
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), []);
  assert.equal(f.ledger.entries().at(-1).status, 'failed');
  assert.equal(f.ledger.entries().at(-1).promptHash, require('../hermes-ledger').promptHash('first\nsecond'));
  f.remote.pendingPrompt = false; f.remote.firstPromptSentAt = f.ledger.now();
  f.advance(5000); await f.peers.poll(); await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), [], 'later unrelated input cannot revive the refused first prompt');
});

test('real peers reset after first-prompt send returns 503, stays pending through rotation, then fresh fleet evidence settles once', async t => {
  const f = await realPeerFixture(t), prompt = 'first\nsecond';
  f.respond(Object.assign(new Error('socket reset after send'), { code: 'ECONNRESET' }));
  const forward = f.peers.forward;
  let sendResponse;
  f.peers.forward = async (alias, options) => {
    const response = await forward(alias, options);
    if (options.route.endsWith('/input') && !options.body.checkOnly) sendResponse = response;
    return response;
  };
  await assert.rejects(f.call(prompt), error => {
    assert.match(error.message, /first prompt outcome unknown.*cockpit_read/);
    assert.doesNotMatch(error.message, /cockpit_say/);
    return true;
  });
  assert.equal(sendResponse.status, 503);
  assert.equal(sendResponse.body.error, 'laptop offline');
  const pending = f.ledger.entries().filter(row => row.kind === 'first_prompt').at(-1);
  assert.equal(pending.status, 'pending');
  for (let n = 0; n < 4; n++) f.ledger.rotate();
  assert.deepEqual(f.ledger.entries().filter(row => row.kind === 'first_prompt').at(-1), pending);
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), []);
  f.remote.pendingPrompt = false; f.remote.firstPromptSentAt = f.ledger.now();
  f.advance(5000); await f.peers.poll(); await f.api.reconcile(); await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test', 'laptop', f.remote.name), [require('../hermes-ledger').promptHash(prompt)]);
  assert.equal(f.ledger.entries().filter(row => row.kind === 'prompt' && row.status === 'sent').length, 1);
  for (let n = 0; n < 4; n++) f.ledger.rotate();
  assert.equal(f.ledger.entries().some(row => row.kind === 'first_prompt'), false, 'resolved pending rows retire');
});
