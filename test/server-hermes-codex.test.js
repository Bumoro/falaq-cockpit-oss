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
const IDLE = fs.readFileSync(path.join(__dirname,'fixtures/dialogs/real-codex-idle.txt'),'utf8');
async function fixture(t, { host = 'mini', peers = [], peerToken, initialPane = IDLE } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hermes-laptop-')));
  const workspace = path.join(dir, 'workspace'), projects = path.join(dir, 'projects');
  for (const name of ['workspace', 'projects', 'sessions', 'panes']) fs.mkdirSync(path.join(dir, name));
  if (peerToken) fs.writeFileSync(path.join(dir, 'laptop.token'), peerToken, {mode:0o600});
  fs.writeFileSync(path.join(workspace, 'README.md'), 'test workspace\n');
  fs.copyFileSync(path.join(__dirname, '..', 'nondev-profile.json'), path.join(dir, 'nondev-profile.json'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ alwaysOn: true, hostId: host, peers, peerPolicy: { workspaces: { cockpit: workspace }, approve: 'readonly' }, update: { check: false, auto: false }, notify: { enabled: false }, dispatch: { enabled: false } }));
  const policy = { workspaces: { test: { host: 'mini', path: workspace }, 'laptop:cockpit': { host: 'laptop', alias: 'cockpit' } }, defaults: { model: 'haiku', codexModel:'gpt-6-astra', effort: 'low', profile: 'nondev' }, allowModels: ['haiku', 'claude-mini-only'], codex:{access:'full'}, notify:{quietHours:null,maxPerHour:100}, allowCodexModels:['gpt-6-astra'], caps: { createsPerDay: 20, liveHermesChats: 20, weeklyUsageStopPct: 85, callsPerMinute: 200 }, readMaxChars: 8000,
    approvals: { autonomous: 'readonly', operatorReply: 'off' }, privacy: { hideOperatorPrompts: true }, prompting: { operatorDevChats: 'refuse' } };
  const writePolicy = () => fs.writeFileSync(path.join(dir, 'hermes-policy.json'), JSON.stringify(policy), { mode: 0o600 }); writePolicy();
  const script = path.join(dir, 'tmux');
  fs.writeFileSync(script, '#!' + process.execPath + '\n' + `
const fs=require('fs'),path=require('path'),args=process.argv.slice(2),dir=${JSON.stringify(dir)};
const get=k=>args[args.indexOf(k)+1], name=(get('-t')||'').replace(/^=/,'').split(':')[0];
fs.appendFileSync(path.join(dir,'tmux.log'),JSON.stringify(args)+'\\n');
if(args[0]==='new-session'){
 const chat=get('-s'),cwd=get('-c');
 if(args.at(-1).includes('codex')) {
  const d=path.join(dir,'codex','sessions','2026','10','11');fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(path.join(d,'rollout-'+chat+'.jsonl'),JSON.stringify({timestamp:new Date().toISOString(),type:'session_meta',payload:{id:chat,cwd,cli_version:'0.153.4'}})+'\\n');process.exit(0);
 }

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
  const rollout=path.join(dir,'codex','sessions','2026','10','11','rollout-'+name+'.jsonl');
  if(fs.existsSync(rollout)) {
   const ts=new Date().toISOString(),turn=String(Date.now());
   fs.appendFileSync(rollout,[{type:'task_started',turn_id:turn},{type:'user_message',message:text},{type:'agent_message',message:'Codex test response'},{type:'task_complete',turn_id:turn}].map(payload=>JSON.stringify({timestamp:ts,type:'event_msg',payload})).join('\\n')+'\\n');process.exit(0);
  }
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
  const env = { ...process.env, CK_MODELS_CACHE: modelCache, HOME: dir, COCKPIT_DIR: dir, CK_PROJECTS_DIR: projects, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: script, CK_CODEX_DIR:path.join(dir,'codex'), CK_CODEX_LAUNCH_ROOT:path.join(dir,'launches'), CK_NONDEV_ROOT: path.join(dir, 'nondev'), CK_CCUSAGE_CMD: '/usr/bin/false' };
  delete env.CK_TEST_CMD; delete env.TMUX; delete env.TMUX_PANE;
  let proc;
  async function start() {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = ''; proc.stderr.on('data', data => errors += data);
    try { await waitForServer(base, proc); } catch (error) { throw Error(error.message + errors); }
  }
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


test('Codex peer dev request stays gated, preserves alias and owner, and launches full access exactly once',async t=>{
 const {a,b,peer}=await pair(t);
 for(const access of ['off',false,null]) {b.policy.codex.access=access;b.writePolicy();
 error(await a.call('cockpit_create',{workspace:'laptop:cockpit',provider:'codex',prompt:'blocked'}),/codex.access|full/);}
 b.policy.codex.access='full';b.writePolicy();
 const request=ok(await a.call('cockpit_create',{workspace:'laptop:cockpit',provider:'codex',prompt:'first\nsecond',title:'Codex peer'}));
 assert.equal(request.status,'pending_approval');const id=request.approvalId.slice(7);
 const pending=(await http(b,'/api/approvals')).approvals.find(e=>e.id===id);
 assert.equal(pending.body.provider,'codex');assert.equal(pending.body.cwd,'cockpit');assert.equal(b.registry().length,0);
 const approved=await http(b,'/api/approvals/'+id+'/approve',{});assert.equal(approved.status,'approved');
 const chat=b.registry().find(c=>c.name===approved.chatName);assert.equal(chat.createdBy.scope,'hermes');assert.equal(chat.createdBy.id,a.actor.id);
 const command=b.log().find(args=>args[0]==='new-session'&&args.includes(chat.name)).at(-1);
 assert.equal(command.split('--dangerously-bypass-approvals-and-sandbox').length-1,1);
 assert.equal(command.split('--config check_for_update_on_startup=false').length-1,1);
 await until(()=>b.registry().find(c=>c.name===chat.name)?.firstPromptSentAt,'Codex rollout user_message confirms first prompt');
 await until(async()=>(await http(a,'/api/fleet')).chats.some(c=>c.name===chat.name&&c.host==='laptop'),'Codex appears in peer fleet');
 const full='laptop:'+chat.name;
 assert.match(ok(await a.call('cockpit_read',{chat:full})),/Codex test response/);
 const rolloutFile=path.join(b.dir,'codex','sessions','2026','10','11','rollout-'+chat.name+'.jsonl');
 fs.appendFileSync(rolloutFile,JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{type:'user_message',message:'PRIVATE OPERATOR PROMPT'}})+'\n');
 assert.doesNotMatch(ok(await a.call('cockpit_read',{chat:full})),/PRIVATE OPERATOR PROMPT/);

 error(await a.call('cockpit_say',{chat:full,text:'not mine'},a.other.token),/own|started/);
 for(const action of ['approve','resume','wrap'])error(await a.call('cockpit_'+action,{chat:full,...(action==='approve'?{promptId:'a'.repeat(16),choice:'1',basis:'autonomous'}:{})}),/unsupported for codex chats|approvals are not supported for codex chats/);
 const queuedDraft=text=>['• OK','','──────','› '+text,'──────','  GPT-6-Astra medium · ~/work','  tab to queue message'].join('\n');
 fs.writeFileSync(path.join(b.dir,'post-paste'),queuedDraft('continue'));
 assert.equal(ok(await a.call('cockpit_say',{chat:full,text:'continue'})).status,'sent');
 fs.unlinkSync(path.join(b.dir,'post-paste'));
 fs.writeFileSync(path.join(b.dir,'panes',chat.name),IDLE);
 fs.appendFileSync(rolloutFile,JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{type:'task_started',turn_id:'busy-turn'}})+'\n');
 error(await a.call('cockpit_say',{chat:full,text:'too early'}),/busy/);
 fs.appendFileSync(rolloutFile,JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{type:'task_complete',turn_id:'busy-turn'}})+'\n');
 assert.equal(ok(await a.call('cockpit_wait',{chat:full,timeoutSec:1})).state,'idle');
 const events=()=>{try{return fs.readFileSync(path.join(b.dir,'events-hermes.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);}catch{return [];}};
 await until(()=>events().some(e=>e.type==='chat.finished'),'Codex task_complete emits chat.finished');
 assert.ok(events().some(e=>e.type==='chat.finished'&&JSON.stringify(e).includes('Codex test response')));
 fs.writeFileSync(path.join(b.dir,'panes',chat.name),fs.readFileSync(path.join(__dirname,'fixtures/dialogs/real-codex-trust.txt'),'utf8'));
 // Attention is read from a pane capture refreshed off the event loop, so it lands within a poll or two.
 let attention;for(let i=0;i<40&&(attention=ok(await a.call('cockpit_status',{chat:full}))).state!=='needs_you';i++)await new Promise(r=>setTimeout(r,100));
 assert.equal(attention.state,'needs_you');assert.equal(attention.pending.kind,'attention');assert.deepEqual(attention.pending.options,[]);
 fs.writeFileSync(path.join(b.dir,'panes',chat.name),IDLE);


 const response=await fetch(b.base+'/api/chats',{method:'POST',headers:{'x-cockpit-token':b.ui,'Content-Type':'application/json'},body:JSON.stringify({title:'UI Codex',provider:'codex',model:'gpt-6-astra',effort:'low',cwd:b.workspace})});
 const uiChat=await response.json();assert.equal(response.status,201,JSON.stringify(uiChat));
 const uiCommand=b.log().find(args=>args[0]==='new-session'&&args.includes(uiChat.name)).at(-1);assert.doesNotMatch(uiCommand,/dangerously-bypass-approvals-and-sandbox/);
 assert.equal(uiCommand.split('--config check_for_update_on_startup=false').length-1,1);
 const uiRollout=path.join(b.dir,'codex','sessions','2026','10','11','rollout-'+uiChat.name+'.jsonl');
 fs.appendFileSync(uiRollout,['task_started','task_complete'].map(type=>JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{type,turn_id:'ui-ready'}})).join('\n')+'\n');
 // A paired user's federation sends can reach both UI and Hermes Codex chats.
 // Destructive peer actions and Hermes actor ownership retain their existing walls.
 fs.writeFileSync(path.join(b.dir,'post-paste'),queuedDraft('From paired phone'));
 for(const target of [uiChat,chat]) {
  // The rollout directory index refreshes every two seconds; a new UI launch
  // conservatively reports busy until its completed fixture turn is indexed.
  await until(async()=>{
   const input=await fetch(b.base+'/api/chats/'+target.name+'/input',{method:'POST',headers:{Authorization:'Bearer '+peer.token,'Content-Type':'application/json'},body:JSON.stringify({text:'From paired phone'})});
   const result=await input.json();
   if(input.status===409&&result.error==='busy')return false;
   assert.equal(input.status,200,JSON.stringify(result));return true;
  },'peer can send to '+target.createdBy?.scope+' Codex chat');
 }
 for(const [suffix,method] of [['/wrap','POST'],['','DELETE']]) {
  const denied=await fetch(b.base+'/api/chats/'+uiChat.name+suffix,{method,headers:{Authorization:'Bearer '+peer.token,'Content-Type':'application/json'},...(method==='POST'?{body:'{}'}:{})});
  assert.equal(denied.status,403,await denied.text());
 }
 const hermesDenied=await fetch(b.base+'/api/chats/'+uiChat.name+'/input',{method:'POST',headers:{Authorization:'Bearer '+b.actor.token,'Content-Type':'application/json'},body:JSON.stringify({text:'not Hermes owned'})});
 assert.equal(hermesDenied.status,403,await hermesDenied.text());
 assert.equal(ok(await a.call('cockpit_kill',{chat:full})).status,'killed');assert.equal(fs.existsSync(chat.cwd),false);
 assert.equal(ok(await a.call('cockpit_status',{chat:full})).state,'ended');
 assert.match(ok(await a.call('cockpit_read',{chat:full})),/Codex test response/);
});
