'use strict';
// Exercise the production MCP -> gateway -> peer HTTP stack with two disposable
// servers. Only tmux/provider output is a fixture; no live Cockpit or Claude is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { TokenStore } = require('../security');
const IDLE = '──────\n❯ \n──────\n? for shortcuts\n';
async function fixture(t, { host = 'mini', peers = [], peerToken, initialPane = IDLE } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hermes-laptop-')));
  const workspace = path.join(dir, 'workspace'), projects = path.join(dir, 'projects');
  for (const name of ['workspace', 'projects', 'sessions', 'panes']) fs.mkdirSync(path.join(dir, name));
  if (peerToken) fs.writeFileSync(path.join(dir, 'laptop.token'), peerToken, {mode:0o600});
  fs.writeFileSync(path.join(workspace, 'README.md'), 'test workspace\n');
  fs.copyFileSync(path.join(__dirname, '..', 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: host, peers, peerPolicy: { workspaces: { cockpit: workspace }, approve: 'readonly' }, update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
  const policy = { workspaces: { test: { host: 'mini', path: workspace }, 'laptop:cockpit': { host: 'laptop', alias: 'cockpit' } }, defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku', 'claude-mini-only'], caps: { createsPerDay: 20, liveHermesChats: 20, weeklyUsageStopPct: 85, callsPerMinute: 200 }, readMaxChars: 8000,
    approvals: { autonomous: 'readonly', operatorReply: 'off' }, privacy: { hideOperatorPrompts: true }, prompting: { operatorDevChats: 'refuse' } };
  const writePolicy = () => fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 }); writePolicy();
  const script = path.join(dir, 'tmux');
  fs.writeFileSync(script, '#!' + process.execPath + '\n' + `
const fs=require('fs'),path=require('path'),args=process.argv.slice(2),dir=${JSON.stringify(dir)};
const get=k=>args[args.indexOf(k)+1], name=(get('-t')||'').replace(/^=/,'').split(':')[0];
fs.appendFileSync(path.join(dir,'tmux.log'),JSON.stringify(args)+'\\n');
if(args[0]==='new-session'){
 const chat=get('-s'),cwd=get('-c');
 fs.writeFileSync(path.join(dir,'sessions',chat+'.json'),JSON.stringify({sessionId:chat,chatName:chat,state:'idle',cwd,lastActivityAt:Date.now(),transcriptPath:path.join(dir,'projects',chat+'.jsonl')}));
 fs.writeFileSync(path.join(dir,'projects',chat+'.jsonl'),'');
}else if(args[0]==='list-sessions'){
 let chats=[];try{chats=JSON.parse(fs.readFileSync(path.join(dir,'chats.json')))}catch{}
 process.stdout.write(chats.filter(c=>!c.closed).map(c=>c.name).join('\\n'));
}else if(args[0]==='capture-pane'){
 let pane=${JSON.stringify(initialPane)};try{pane=fs.readFileSync(path.join(dir,'panes',name),'utf8')}catch{};process.stdout.write(pane);
}else if(args[0]==='load-buffer')fs.copyFileSync(args.at(-1),path.join(dir,'buffer'));
else if(args[0]==='paste-buffer'){
 fs.copyFileSync(path.join(dir,'buffer'),path.join(dir,'pasted'));
 if(fs.existsSync(path.join(dir,'post-paste')))fs.copyFileSync(path.join(dir,'post-paste'),path.join(dir,'panes',name));
}
else if(args[0]==='send-keys'){
 if(args.includes('-l')&&args.at(-1).length>1)fs.writeFileSync(path.join(dir,'pasted'),args.at(-1));
 if(args.at(-1)==='Enter'&&fs.existsSync(path.join(dir,'pasted'))){
  const text=fs.readFileSync(path.join(dir,'pasted'),'utf8');
  // Simulate the UserPromptSubmit hook paired with this accepted Enter.
  const sessionFile=path.join(dir,'sessions',name+'.json'),session=JSON.parse(fs.readFileSync(sessionFile));
  session.promptCount=(session.promptCount||0)+1;session.lastPromptAt=Date.now();
  fs.writeFileSync(sessionFile,JSON.stringify(session));
  fs.appendFileSync(path.join(dir,'projects',name+'.jsonl'),JSON.stringify({type:'user',message:{content:text}})+'\\n'+JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Test response'}]}})+'\\n');
 }
}
`, { mode: 0o755 });
  const tokens = new TokenStore(dir), actor = tokens.mint('hermes', 'integration'), other = tokens.mint('hermes', 'other');
  fs.writeFileSync(path.join(dir, 'chats.json'), '[]');
  // This model exists only on A, proving that B performs its own model check.
  const modelCache = path.join(dir, 'model-cache.json');
  if (host === 'mini') fs.writeFileSync(modelCache, JSON.stringify({ providers: { claude: { models: [{id:'haiku'}, {id:'claude-mini-only'}], default:'haiku' } } }));
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, CK_MODELS_CACHE: modelCache, HOME: dir, COCKPIT_DIR: dir, CK_PROJECTS_DIR: projects, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: script, CK_TEST_CMD: 'test-only', CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_CCUSAGE_CMD: '/usr/bin/false' };
  delete env.TMUX; delete env.TMUX_PANE;
  let proc;
  async function start() {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = ''; proc.stderr.on('data', data => errors += data);
    try { await waitForServer(base, proc); } catch (error) { throw Error(error.message + errors); }
  }
  // tmux-stub children of off-loop captures can still write here just after the server exits. A failed
  // removal would fail this hook and skip the paired server's, leaving it alive and the file hung.
  t.after(async () => { await stopServer(proc); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); });
  await start();
  const ui = await (await fetch(base + '/api/token')).text();
  async function call(name, args = {}, token = actor.token) {
    const res = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json(); assert.equal(res.status, 200, JSON.stringify(body)); assert.ok(body.result, JSON.stringify(body));
    const text = body.result.content[0].text; let value; try { value = JSON.parse(text); } catch (_) { value = text; }
    return { error: body.result.isError === true, value };
  }
  const registry = () => JSON.parse(fs.readFileSync(path.join(dir, 'chats.json')));
  const log = () => fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, workspace, projects, base, ui, actor, other, policy, writePolicy, call, registry, log, stop: () => stopServer(proc), start }; 
}

async function http(f, route, body) {
  const response = await fetch(f.base + route, {method: body === undefined ? 'GET' : 'POST', headers:{'x-cockpit-token': f.ui, 'Content-Type':'application/json'}, ...(body === undefined ? {} : {body:JSON.stringify(body)})});
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  return value;
}
async function until(fn, message) {
  for (let i=0; i<150; i++) { if (await fn()) return; await new Promise(resolve=>setTimeout(resolve,100)); }
  assert.fail(message);
}
async function pair(t) {
  const b = await fixture(t, {host:'laptop'});
  const peer = new TokenStore(b.dir).mint('peer','disposable-mini');
  const a = await fixture(t, {peers:[{alias:'laptop',url:b.base,tokenFile:'laptop.token'}],peerToken:peer.token});
  await until(async()=> (await http(a,'/api/fleet')).hosts.find(h=>h.alias==='laptop')?.status === 'online','laptop becomes online');
  return {a,b,peer};
}
function ok(result) { assert.equal(result.error,false,JSON.stringify(result)); return result.value; }
function error(result, pattern) { assert.equal(result.error,true,JSON.stringify(result)); assert.match(result.value,pattern); }

test('two servers: questions relay through MCP locally and to laptop only with target opt-in', async t => {
  const { a, b } = await pair(t);
  const pane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/ask-single-v2.1.304.txt'), 'utf8');
  const name = 'ck-alex-question';
  for (const host of [a, b]) {
    const file = path.join(host.projects, 'question.jsonl');
    fs.writeFileSync(file, '');
    fs.writeFileSync(path.join(host.dir, 'chats.json'), JSON.stringify([
      { name, provider: 'claude', profile: 'dev', cwd: host.workspace, transcriptPath: file },
    ]));
    const sessionFile = path.join(host.dir, 'sessions/question.json');
    fs.writeFileSync(sessionFile, JSON.stringify({ sessionId: 'question', chatName: name,
      provider: 'claude', state: 'needs_you', cwd: host.workspace, transcriptPath: file,
      lastActivityAt: Date.now(), needsYou: { at: 1234, message: 'Claude needs your permission' } }));
    require('../hook-evidence').appendEvidence(sessionFile, { hook_event_name: 'PreToolUse',
      tool_use_id: 'question-use', tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which fruit should the test pick?', multiSelect: false }] } });
    fs.writeFileSync(path.join(host.dir, 'panes', name), pane);
  }
  a.policy.approvals.operatorReply = 'questions'; a.writePolicy();
  await until(async () => (await http(a, '/api/fleet')).chats.some(row => row.host === 'laptop' && row.name === name), 'question chat reaches peer cache');
  const mutations = host => host.log().filter(args => ['send-keys', 'paste-buffer'].includes(args[0]));
  const status = async chat => {
    const value = ok(await a.call('cockpit_status', { chat }));
    assert.equal(value.pending.kind, 'question', JSON.stringify(value));
    assert.equal(value.pending.autonomous.eligible, false);
    assert.deepEqual(value.pending.options.map(option => option.key), ['1', '2', '3']);
    assert.match(value.pending.title, /Which fruit/);
    assert.match(value.pending.options[0].label, /Mango/);
    for (const key of ['menuHash', 'questionBody', 'body', 'approvalBinding']) assert.equal(Object.hasOwn(value.pending, key), false);
    return { chat, choice: '1', promptId: value.pending.promptId, basis: 'operator_reply' };
  };
  const local = await status(name);
  error(await a.call('cockpit_approve', { ...local, basis: 'autonomous' }), /questions require operator reply/);
  assert.equal(ok(await a.call('cockpit_approve', local)).status, 'sent');
  error(await a.call('cockpit_approve', local), /already answered/);
  assert.equal(mutations(a).length, 1); assert.equal(mutations(a)[0].at(-1), '1');

  // Target opt-out hides question text even when the mini requests questions.
  const hidden = ok(await a.call('cockpit_status', { chat: 'laptop:' + name }));
  assert.equal(hidden.pending.kind, 'unparsed');
  assert.doesNotMatch(JSON.stringify(hidden.pending), /Which fruit|Mango/);
  assert.deepEqual(mutations(b), []);
  b.policy.approvals.operatorReply = 'questions'; b.writePolicy();
  const remote = await status('laptop:' + name);
  // Revoking target opt-in also refuses an already-served answer.
  b.policy.approvals.operatorReply = 'off'; b.writePolicy();
  const revoked = await a.call('cockpit_approve', remote);
  assert.equal(revoked.error, true);
  assert.equal(revoked.value.error, 'prompt changed');
  assert.equal(revoked.value.pending.kind, 'unparsed');
  assert.deepEqual(mutations(b), []);
  b.policy.approvals.operatorReply = 'questions'; b.writePolicy();
  assert.equal(ok(await a.call('cockpit_approve', remote)).status, 'sent');
  error(await a.call('cockpit_approve', remote), /already answered/);
  assert.equal(mutations(b).length, 1); assert.equal(mutations(b)[0].at(-1), '1');
  for (const [host, scope] of [[a, 'hermes'], [b, 'peer']]) {
    let row;
    await until(() => {
      row = fs.readFileSync(path.join(host.dir, 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).find(entry => entry.kind === 'hermes-question');
      return !!row;
    }, 'question audit row written');
    assert.equal(row.scope, scope); assert.equal(row.actor.id, a.actor.id);
    assert.equal(row.basis, 'operator_reply'); assert.equal(row.key, '1');
    assert.match(row.menuHash, /^[a-f0-9]{16}$/);
    assert.equal(host.policy.prompting.operatorDevChats, 'refuse');
  }
});

test('mini reused name rejects an old approval through the actual MCP route', async t => {
  const f = await fixture(t);
  const request = ok(await f.call('cockpit_create', { workspace: 'test', profile: 'dev', prompt: 'approval instance fixture' }));
  const approved = await http(f, '/api/approvals/' + request.approvalId.slice(5) + '/approve', {});
  const chat = 'mini:' + approved.chatName;
  ok(await f.call('cockpit_kill', { chat }));
  const file = path.join(f.dir, 'chats.json'), retained = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify(retained.map(row => row.name === approved.chatName ? { ...row, createdAt: row.createdAt + 1 } : row)));
  try {
    const reused = await f.call('cockpit_approval_status', { approvalId: request.approvalId });
    error(reused, /^approval chat instance changed$/);
    assert.notEqual(reused.value?.instance, 'gone');
  } finally { fs.writeFileSync(file, JSON.stringify(retained)); }
  assert.equal(ok(await f.call('cockpit_approval_status', { approvalId: request.approvalId })).chatCreatedAt, approved.chatCreatedAt);
});

test('two servers: laptop dev approval resides only on target; status and lifecycle require actor ownership', async t=>{
  const {a,b}=await pair(t);
  const request=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',profile:'dev',prompt:'approval hello',title:'Laptop dev approval'}));
  assert.deepEqual(Object.keys(request).sort(),['approvalId','host','status']);
  assert.equal(request.status,'pending_approval');assert.equal(request.host,'laptop');assert.match(request.approvalId,/^laptop:/);
  const id=request.approvalId.slice(7);
  const approvals=await http(b,'/api/approvals');
  assert.ok(JSON.stringify(approvals).includes(id));assert.ok(!JSON.stringify(await http(a,'/api/approvals')).includes(id));
  error(await a.call('cockpit_approval_status',{approvalId:request.approvalId},a.other.token),/approval not found/);
  const approved=await http(b,'/api/approvals/'+id+'/approve',{});
  assert.equal(approved.status,'approved');
  const status=ok(await a.call('cockpit_approval_status',{approvalId:request.approvalId}));
  assert.equal(status.status,'approved');assert.equal(status.chat,'laptop:'+approved.chatName);
  assert.equal(status.chatCreatedAt, approved.chatCreatedAt);
  assert.ok(Number.isSafeInteger(status.chatCreatedAt));
  for (const tool of ['cockpit_status', 'cockpit_read']) {
    ok(await a.call(tool, { chat: status.chat, chatCreatedAt: status.chatCreatedAt }));
    error(await a.call(tool, { chat: status.chat, chatCreatedAt: status.chatCreatedAt + 1 }), /unable to read chat/);
  }
  await until(async()=>(await http(a,'/api/fleet')).chats.some(row=>row.host==='laptop'&&row.name===approved.chatName),'approved chat reaches cache');
  error(await a.call('cockpit_kill',{chat:status.chat},a.other.token),/only chats Hermes started/);
  assert.equal(ok(await a.call('cockpit_kill',{chat:status.chat})).status,'killed');
  const registryFile = path.join(b.dir, 'chats.json');
  const retained = JSON.parse(fs.readFileSync(registryFile));
  fs.writeFileSync(registryFile, JSON.stringify(retained.map(row => row.name === approved.chatName ? { ...row, createdAt: row.createdAt + 1 } : row)));
  try {
    const reused = await a.call('cockpit_approval_status', { approvalId: request.approvalId });
    error(reused, /^unable to project chat$/);
    assert.notEqual(reused.value?.instance, 'gone');
  } finally { fs.writeFileSync(registryFile, JSON.stringify(retained)); }
  const bound = { chat: status.chat, chatCreatedAt: status.chatCreatedAt };
  assert.equal(ok(await a.call('cockpit_approval_status', { approvalId: request.approvalId })).instance, undefined);
  assert.equal(ok(await a.call('cockpit_status', bound)).state, 'ended');
  ok(await a.call('cockpit_read', bound));
  const registry = JSON.parse(fs.readFileSync(path.join(b.dir, 'chats.json')));
  fs.writeFileSync(path.join(b.dir, 'chats.json'), JSON.stringify(registry.filter(row => row.name !== approved.chatName)));
  assert.deepEqual(ok(await a.call('cockpit_approval_status', { approvalId: request.approvalId })), { status: 'approved', ...bound, instance: 'gone' });
});

test('two servers: MCP projection hides tool output and mini UI prompt even with target privacy disabled', async t=>{
  const {a,b}=await pair(t);
  b.policy.privacy.hideOperatorPrompts=false;b.writePolicy();
  const response=await fetch(a.base+'/api/peers/laptop/chats',{method:'POST',headers:{'x-cockpit-token':a.ui,'Content-Type':'application/json'},body:JSON.stringify({cwd:'cockpit',profile:'nondev',model:'haiku',prompt:'PRIVATE OPERATOR UI PROMPT',title:'UI forwarded chat'})});
  const created=await response.json();assert.equal(response.status,201,JSON.stringify(created));
  const file=path.join(b.projects,created.name+'.jsonl');
  await until(()=>fs.existsSync(file)&&fs.readFileSync(file,'utf8').includes('PRIVATE OPERATOR UI PROMPT'),'UI prompt delivered');
  fs.appendFileSync(file,JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Public prose'},{type:'tool_use',id:'tool-private',name:'Bash',input:{command:'printf SECRET_COMMAND'}}]}})+'\n'+JSON.stringify({type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool-private',content:'SECRET TOOL OUTPUT'}]}})+'\n');
  await until(async()=>(await http(a,'/api/fleet')).chats.some(row=>row.host==='laptop'&&row.name===created.name),'forwarded chat reaches cache');
  const read=await a.call('cockpit_read',{chat:'laptop:'+created.name});
  ok(read);
  assert.match(read.value,/Public prose/);assert.match(read.value,/\[tool: Bash\]/);assert.match(read.value,/the operator's prompt/);
  assert.doesNotMatch(read.value,/PRIVATE OPERATOR|SECRET_COMMAND|SECRET TOOL OUTPUT/);
  const status=ok(await a.call('cockpit_status',{chat:'laptop:'+created.name}));
  assert.doesNotMatch(JSON.stringify(status),/PRIVATE OPERATOR|SECRET_COMMAND|SECRET TOOL OUTPUT|screen/);
});

test('two servers: offline create queues, approve and reads refuse, restart delivers exactly once', async t=>{
  const {a,b,peer}=await pair(t);
  const existing=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',prompt:'online hello'}));
  await until(async()=>(await http(a,'/api/fleet')).chats.some(row=>row.host==='laptop'&&row.name===existing.chat.slice(7)),'existing chat reaches cache');
  const before=b.log().filter(args=>args[0]==='new-session').length;
  await b.stop();
  const queued=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',prompt:'queued exactly once',title:'Queued laptop'}));
  assert.equal(queued.status,'queued');assert.match(queued.queueId,/^laptop:/);
  error(await a.call('cockpit_approve',{chat:existing.chat,promptId:'a'.repeat(16),choice:'1',basis:'autonomous'}),/offline/);
  error(await a.call('cockpit_read',{chat:existing.chat}),/offline/);
  error(await a.call('cockpit_create',{workspace:'laptop:cockpit',prompt:'two\nlines'}),/multi-line prompts can't be queued/);
  await b.start();
  await until(async()=>ok(await a.call('cockpit_queue',{host:'laptop'})).some(row=>row.id===queued.queueId.slice(7)&&row.status==='delivered'),'queued create delivered');
  assert.equal(b.registry().filter(row=>row.title==='Queued laptop').length,1);
  assert.equal(b.log().filter(args=>args[0]==='new-session').length,before+1);
  const item=fs.readFileSync(path.join(a.dir,'queue.jsonl'),'utf8').trim().split('\n').map(JSON.parse).find(row=>row.op==='enqueue'&&row.item.id===queued.queueId.slice(7)).item;
  const replay=await fetch(b.base+item.route,{method:item.method,headers:{Authorization:'Bearer '+peer.token,'Content-Type':'application/json','Idempotency-Key':item.idempotencyKey},body:JSON.stringify(item.body)});
  assert.equal(replay.status,201,JSON.stringify(await replay.json()));
  for(let i=0;i<3;i++)await a.call('cockpit_queue',{host:'laptop'});
  assert.equal(b.log().filter(args=>args[0]==='new-session').length,before+1);
});

test('two servers: target model rejection releases online and queued create reservations', async t=>{
  const {a,b}=await pair(t);
  error(await a.call('cockpit_create',{workspace:'laptop:cockpit',model:'claude-mini-only',prompt:'never launch'}),/model not available on laptop: claude-mini-only/);
  assert.equal(ok(await a.call('cockpit_hosts')).todayCreates,0);
  await b.stop();
  const queued=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',model:'claude-mini-only',prompt:'never launch queued'}));
  assert.equal(queued.status,'queued');assert.equal(ok(await a.call('cockpit_hosts')).todayCreates,1);
  await b.start();
  let failed;
  await until(async()=>{failed=ok(await a.call('cockpit_queue',{host:'laptop'})).find(row=>row.id===queued.queueId.slice(7));return failed?.status==='failed';},'unsupported model queue fails');
  assert.equal(failed.error,'model not available on laptop: claude-mini-only');
  assert.equal(ok(await a.call('cockpit_hosts')).todayCreates,0);assert.equal(b.registry().length,0);
});

test('two servers: online Hermes input carries a replay key and non-UI forceAppend stays refused', async t=>{
  const {a,b,peer}=await pair(t);
  const made=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',prompt:'original prompt'}));
  const name=made.chat.slice(7);
  await until(async()=>(await http(a,'/api/fleet')).chats.some(row=>row.host==='laptop'&&row.name===name),'created chat reaches peer cache');
  await until(()=>fs.readFileSync(path.join(b.projects,name+'.jsonl'),'utf8').includes('original prompt'),'first prompt delivered');
  const sends=()=>b.log().filter(args=>args[0]==='send-keys'&&args.at(-1)==='Enter').length;
  const before=sends();
  assert.equal(ok(await a.call('cockpit_say',{chat:made.chat,text:'online replay once'})).status,'sent');
  assert.equal(sends(),before+1);
  const attempts=fs.readFileSync(path.join(a.dir,'queue.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.op==='firstAttempt');
  const key=attempts.at(-1).key;assert.match(key,/^hermes:/);
  const headers={Authorization:'Bearer '+peer.token,'Content-Type':'application/json','Idempotency-Key':key};
  const replay=await fetch(b.base+'/api/chats/'+name+'/input',{method:'POST',headers,body:JSON.stringify({text:'online replay once',mode:'paste'})});
  assert.equal(replay.status,200,JSON.stringify(await replay.json()));assert.equal(sends(),before+1);
  const forced=await fetch(b.base+'/api/chats/'+name+'/input',{method:'POST',headers:{...headers,'Idempotency-Key':'force-append-refused'},body:JSON.stringify({text:'must not send',forceAppend:true})});
  assert.equal(forced.status,400);assert.equal(sends(),before+1);
  assert.ok(!b.log().some(args=>args.includes('C-c')||args.includes('Escape')));
});

test('the laptop page origin never reaches MCP', async t => {
  const { a, b } = await pair(t);
  assert.equal((await http(a, '/api/fleet')).hosts.find(h => h.alias === 'laptop').pageUrl, b.base);
  for (const [tool, args] of [['cockpit_list', {}], ['cockpit_list', { host: 'laptop' }]]) {
    const text = JSON.stringify(await a.call(tool, args));
    assert.ok(!text.includes(b.base) && !text.includes('pageUrl'), tool);
  }
});
