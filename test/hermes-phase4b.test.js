'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HermesLedger, promptHash } = require('../hermes-ledger');
const { createHermesActions } = require('../hermes-actions');
const { classifyReadOnly, persistentOption } = require('../readonly-classifier');
const { validatePolicy } = require('../hermes-policy');
const { ApprovalsStore } = require('../approvals');
function setup(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-4b-'));
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = validatePolicy({ workspaces: { test: { host: 'mini', path: root }, remote: { host: 'laptop', alias: 'test' } }, defaults: {model:'haiku',effort:'low',profile:'nondev'},allowModels:['haiku'],caps:{createsPerDay:10,liveHermesChats:4,weeklyUsageStopPct:85,callsPerMinute:60},readMaxChars:8000 });
  let clock = Date.now();
  const ledger = new HermesLedger({ stateDir: root, now: () => clock });
  const approvals = new ApprovalsStore({ stateDir: root });
  const records = [], calls = [];
  const actions = {
    create: async (body,actor) => { calls.push(['create',body,actor]); const row = { ...body, name:'ck-h-' + (records.length + 1), alive:true, ...(body.prompt ? {firstPromptSentAt:Date.now()} : {}) }; records.push(row); return {status:201,body:row}; },
    input: async (...args) => { calls.push(['input',...args]); return {status:200,body:{ok:true}}; },
    approve: (...args) => { calls.push(['approve',...args]); return {status:200,body:{ok:true}}; },
    wrap: (...args) => { calls.push(['wrap',...args]); return {status:200,body:{ok:true}}; },
    resume: (...args) => { calls.push(['resume',...args]); return {status:200,body:{ok:true}}; },
    kill: (...args) => { calls.push(['kill',...args]); return {status:200,body:{ok:true}}; },
    ...overrides.actions,
  };
  const pending = { approvalBinding:{tool:'Bash',inputHash:'a'.repeat(64),sessionId:'session',episodeAt:1}, kind:'permission',commandExact:true,promptId:'abcdefabcdefabcd',options:[{key:'1',label:'Yes'},{key:'2',label:"Yes, don't ask again"}],autonomous:{eligible:true,reason:'read-only'} };
  const api = createHermesActions({actorActive:()=>true,policy,actions,approvals,ledger,chats:()=>records,now:()=>clock,sleep:async ms=>{clock+=ms;},readPending:async()=>({state:'needs_you',pending}),gateway:{status:()=>({status:'not_configured'})},...overrides,actions});
  const call = (name,args,actorId='test')=>api.call('cockpit_'+name,args,{actorId});
  return {root,policy,ledger,approvals,records,calls,actions,pending,api,call,advance:ms=>{clock+=ms;}};
}
test('policy switches default strict, independent validation and notify compatibility', t => {
  const f=setup(t);
  assert.deepEqual(f.policy.approvals,{autonomous:'readonly',operatorReply:'off'});
  assert.deepEqual(f.policy.privacy,{hideOperatorPrompts:true});
  assert.deepEqual(f.policy.prompting,{operatorDevChats:'refuse'});
  assert.deepEqual(validatePolicy({...f.policy,notify:{anything:true}}).notify,{anything:true});
  for(const bad of [{approvals:{autonomous:'all'}},{approvals:{operatorReply:'yes'}},{privacy:{hideOperatorPrompts:1}},{prompting:{operatorDevChats:'yes'}},{notify:[]}]) assert.throws(()=>validatePolicy({...f.policy,...bad}));
});
test('ledger hashes normalize multiline whitespace and never persist prompt text',t=>{
  const f=setup(t), text='first  \r\nnext\t\n';
  assert.equal(promptHash(text),promptHash('first\nnext'));
  assert.notEqual(promptHash('first\nnext'),promptHash('first next'));
  f.ledger.append({actorId:'a',host:'mini',kind:'create',chat:'ck-h-a',status:'started'});
  f.ledger.append({actorId:'a',host:'mini',kind:'prompt',chat:'ck-h-a',status:'sent',promptHash:promptHash(text),text});
  assert.equal(fs.statSync(f.ledger.file).mode&0o777,0o600);
  assert.equal(fs.readFileSync(f.ledger.file,'utf8').includes('first'),false);
});
test('ledger rotation retains live ownership and hashes, loses ended ownership and retains accounting',t=>{
  const f=setup(t); f.ledger.maxBytes=1;
  const write=(extra)=>f.ledger.append({actorId:'a',host:'laptop',kind:'create',...extra});
  write({reservationId:'live',chat:'ck-h-live',status:'started'});
  f.ledger.append({actorId:'a',host:'laptop',kind:'prompt',chat:'ck-h-live',status:'sent',promptHash:promptHash('hello')});
  write({reservationId:'dead',chat:'ck-h-dead',status:'started'}); write({chat:'ck-h-dead',status:'ended'});
  for(let i=0;i<5;i++) f.ledger.append({actorId:'a',host:'laptop',kind:'first_prompt',chat:'ck-h-live',status:'sent'});
  assert.equal(f.ledger.owns('a','laptop','ck-h-live'),true);
  assert.deepEqual(f.ledger.promptHashes('a','laptop','ck-h-live'),[promptHash('hello')]);
  assert.equal(f.ledger.owns('a','laptop','ck-h-dead'),false);
  assert.equal(f.ledger.todayCreates(),2);
  assert.equal(fs.readFileSync(f.ledger.file,'utf8').split('\n')[0].includes('owned_snapshot'),true);
});
test('creation uses actor ownership; multiline waits and pastes intact; too large refuses before creation',async t=>{
  const f=setup(t),text='one\ntwo';
  const result=await f.call('create',{workspace:'test',prompt:text});
  assert.equal(result.chat,'mini:ck-h-1');
  assert.equal(f.calls[0][1].prompt,undefined);
  assert.equal(f.calls[2][2].mode,'paste'); assert.equal(f.calls[2][2].text,text);
  assert.deepEqual(f.records[0].createdBy,{scope:'hermes',id:'test',reservationId:f.ledger.accounting()[0].reservationId});
  assert.match(f.records[0].createdBy.reservationId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-1'),[promptHash(text)]);
  await assert.rejects(f.call('create',{workspace:'test',prompt:'x'.repeat(32769)}),/max 32 KB/);
  assert.equal(f.records.length,1);
});
test('caps reserve atomically and creation errors release the reservation',async t=>{
  const f=setup(t); f.policy.caps.createsPerDay=1;
  const results=await Promise.allSettled([f.call('create',{workspace:'test',prompt:'one'}),f.call('create',{workspace:'test',prompt:'two'})]);
  assert.deepEqual(results.map(row=>row.status),['fulfilled','rejected']); assert.equal(f.ledger.todayCreates(),1);
  const g=setup(t,{actions:{create:()=>({status:400,body:{error:'not available'}})}});
  await assert.rejects(g.call('create',{workspace:'test',prompt:'x'}),/not available/);assert.equal(g.ledger.todayCreates(),0);
});
test('dev create requires approval, owns its request, rechecks removed workspace',async t=>{
  const f=setup(t);let notifications=0;f.approvals.onChange(()=>notifications++);
  const requested=await f.call('create',{workspace:'test',prompt:'hello',profile:'dev'});
  assert.equal(requested.status,'pending_approval');assert.equal(f.records.length,0);assert.equal(f.ledger.todayCreates(),1);
  const id=requested.approvalId.slice(5),entry=f.approvals.get(id);
  assert.equal(entry.body.cwd,'test');assert.equal(entry.requestedBy.scope,'hermes');assert.equal(entry.requestedBy.label,'Hermes · test');
  await assert.rejects(f.call('approval_status',{approvalId:id},'other'),/approval not found/);
  const approved=await f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id));
  assert.equal(approved.chatName,'ck-h-1');assert.equal(f.ledger.todayCreates(),1);assert.ok(notifications>=3);
  const second=await f.call('create',{workspace:'test',prompt:'hello',profile:'dev'}), id2=second.approvalId.slice(5);
  delete f.policy.workspaces.test;
  await assert.rejects(f.api.startApproved(f.approvals.get(id2).body,entry.requestedBy,id2),/unknown workspace/);
});
test('normal mini approval binds its instance, retains closed history and distinguishes pruned, legacy and reused names', async t => {
  const f = setup(t), emitted = [];
  const { EventSources } = require('../event-sources');
  const source = new EventSources({ stateDir: f.root, approvals: f.approvals, events: { emit: (type, input) => emitted.push({ type, ...input }) } });
  t.after(() => source.close());
  const create = f.actions.create;
  f.actions.create = async (...args) => { const response = await create(...args); response.body.createdAt = 1234; return response; };
  source.sweep();
  const requested = await f.call('create', { workspace: 'test', prompt: 'hello', profile: 'dev' });
  const id = requested.approvalId.slice(5);
  source.sweep();
  assert.equal(emitted.at(-1).type, 'approval.pending');
  await f.approvals.decide(id, 'approve', (body, actor) => f.api.startApproved(body, actor, id));
  source.sweep();
  assert.deepEqual(emitted.at(-1), { type: 'approval.decided', chat: 'ck-h-1', chatCreatedAt: 1234, data: { id, decision: 'approved' } });
  assert.deepEqual(await f.call('approval_status', { approvalId: requested.approvalId }), { status: 'approved', chat: 'mini:ck-h-1', chatCreatedAt: 1234 });
  const stored = new ApprovalsStore({ stateDir: f.root }).get(id);
  assert.equal(stored.chatName, 'ck-h-1'); assert.equal(stored.chatCreatedAt, 1234);
  f.records[0].closed = true; f.records[0].alive = false;
  assert.deepEqual(await f.call('approval_status', { approvalId: requested.approvalId }), { status: 'approved', chat: 'mini:ck-h-1', chatCreatedAt: 1234 });
  f.records[0] = { ...f.records[0], createdAt: 5678 };
  await assert.rejects(f.call('approval_status', { approvalId: requested.approvalId }), /instance changed/);
  f.records.length = 0;
  assert.deepEqual(await f.call('approval_status', { approvalId: requested.approvalId }), { status: 'approved', chat: 'mini:ck-h-1', chatCreatedAt: 1234, instance: 'gone' });
  delete f.approvals.entries.find(entry => entry.id === id).chatCreatedAt;
  assert.deepEqual(await f.call('approval_status', { approvalId: requested.approvalId }), { status: 'approved', chat: 'mini:ck-h-1', instance: 'unverified' });
});
test('laptop approval status distinguishes verified, reused, missing, legacy and unavailable target instances', async t => {
  const id = '00000000-0000-4000-8000-000000000001';
  let current = 1234, response, legacy = false;
  const requests = [];
  const f = setup(t, { gateway: { status: () => ({ status: 'online' }), rows: () => ({ chats: [] }), forward: async (host, method, route) => {
    requests.push(route);
    if (route.startsWith('/api/approvals/')) return { status: 200, body: { status: 'approved', chatName: 'ck-h-old', ...(!legacy ? { chatCreatedAt: 1234 } : {}) } };
    return response || { status: 200, body: { state: 'idle', chatCreatedAt: current } };
  } } });
  f.ledger.append({ actorId: 'test', host: 'laptop', kind: 'approval', approvalId: id, status: 'pending' });
  assert.deepEqual(await f.call('approval_status', { approvalId: 'laptop:' + id }), { status: 'approved', chat: 'laptop:ck-h-old', chatCreatedAt: 1234 });
  assert.ok(requests.includes('/api/chats/ck-h-old/mcp?view=state&chatCreatedAt=1234'));
  current = 5678;
  await assert.rejects(f.call('approval_status', { approvalId: 'laptop:' + id }), /instance changed/);
  response = { status: 404, body: { error: 'unable to project chat' } };
  assert.deepEqual(await f.call('approval_status', { approvalId: 'laptop:' + id }), { status: 'approved', chat: 'laptop:ck-h-old', chatCreatedAt: 1234, instance: 'gone' });
  for (const unavailable of [
    { status: 503, body: { error: 'laptop offline' } }, { status: 403, body: { error: 'forbidden' } },
    { status: 500, body: { error: 'unable to project chat' } }, { status: 404, body: { error: 'route not found' } },
    { status: 200, body: null },
  ]) {
    response = unavailable;
    await assert.rejects(f.call('approval_status', { approvalId: 'laptop:' + id }));
  }
  legacy = true;
  assert.deepEqual(await f.call('approval_status', { approvalId: 'laptop:' + id }), { status: 'approved', chat: 'laptop:ck-h-old', instance: 'unverified' });
});
test('undelivered inline prompt is not entered in privacy ledger',async t=>{
  const f=setup(t,{actions:{create:()=>({status:201,body:{name:'ck-h-a',pendingPrompt:'hello',promptUndelivered:true}})}});
  await assert.rejects(f.call('create',{workspace:'test',prompt:'hello'}), error => error.chat === 'mini:ck-h-a');
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-a'),[]);
});
test('readiness expires honestly without submitting',async t=>{
  const f=setup(t,{actions:{input:()=>({status:409,body:{error:'busy'}})}});
  await assert.rejects(f.call('create',{workspace:'test',prompt:'hello\nthere'}),/started but the first prompt was not delivered/);
  assert.equal(f.ledger.todayCreates(),1);
});
test('say refuses operator dev by default, allows nondev and owned dev, maps input refusals',async t=>{
  const f=setup(t);f.records.push({name:'ck-alex',profile:'dev',createdBy:{scope:'ui'}});
  await assert.rejects(f.call('say',{chat:'ck-alex',text:'hello'}),/the operator's dev chat/);
  f.records[0].profile='nondev';assert.equal((await f.call('say',{chat:'ck-alex',text:'hello'})).status,'sent');
  f.records[0].profile='dev';f.policy.prompting.operatorDevChats='allow';await f.call('say',{chat:'ck-alex',text:'hello'});
  f.actions.input=()=>({status:409,body:{error:'busy',state:'running'}});await assert.rejects(f.call('say',{chat:'ck-alex',text:'hello'}),/chat is busy/);
  f.actions.input=()=>({status:409,body:{error:'busy',detail:'left in input box'}});await assert.rejects(f.call('say',{chat:'ck-alex',text:'hello'}),/text pasted but not submitted/);
});
test('approval requires served current prompt, defaults off for relays and denies persistent options',async t=>{
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});
  const args={chat:'ck-h-1',promptId:f.pending.promptId,choice:'1',basis:'autonomous'};
  await assert.rejects(f.call('approve',args),/fetch cockpit_status first/);
  f.api.remember('test','mini:ck-h-1',f.pending);
  await assert.rejects(f.call('approve',{...args,promptId:'0000000000000000'}),/prompt changed/);
  await assert.rejects(f.call('approve',{...args,basis:'operator_reply'}),/relaying approvals is off/);
  await assert.rejects(f.call('approve',{...args,choice:'2'}),/persistent options/);
  assert.equal((await f.call('approve',args)).status,'sent');
  await assert.rejects(f.call('approve',args),/already answered/);
  assert.equal(f.calls.filter(row=>row[0]==='approve').length,1);
});
test('single_use relay permits ineligible write when autonomous never but never persistence',async t=>{
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});f.policy.approvals={autonomous:'never',operatorReply:'single_use'};f.pending.autonomous.eligible=false;f.api.remember('test','mini:ck-h-1',f.pending);
  const args={chat:'ck-h-1',promptId:f.pending.promptId,choice:'1',basis:'operator_reply'};
  await assert.rejects(f.call('approve',{...args,basis:'autonomous'}),/not eligible/);
  await assert.rejects(f.call('approve',{...args,choice:'2'}),/persistent/);
  assert.equal((await f.call('approve',args)).status,'sent');
});
test('lifecycle requires prefix, registry actor and ledger; stub gateway refuses honestly',async t=>{
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});
  await assert.rejects(f.call('kill',{chat:'ck-h-1'},'other'),/only chats Hermes started/);
  assert.equal((await f.call('kill',{chat:'ck-h-1'})).status,'killed');
  assert.equal((await f.call('resume',{chat:'ck-h-1'})).status,'resumed');
  await assert.rejects(f.call('say',{chat:'laptop:ck-h-1',text:'hello'}),/laptop not configured/);
});
test('classifier confines paths, disallows shell/config tricks and credential paths',t=>{
  const f=setup(t),check=command=>classifyReadOnly({name:'Bash',input:{command}},{cwd:f.root,envScrubbed:true,workspaceRoot:f.root});
  for(const command of ['wc -l README.md','cat README.md','ls -la','pwd','head -n 2 README.md','grep -n hello README.md']) assert.equal(check(command).readonly,true,command);
  fs.writeFileSync(path.join(f.root,'.env'),'secret');fs.symlinkSync(os.tmpdir(),path.join(f.root,'outside'));fs.symlinkSync(path.join(os.tmpdir(),'absent-hermes-target'),path.join(f.root,'dangling'));
  for(const command of ['touch x','curl example.com','git status','git diff --no-index a b','rg -z x .','rg --pre=x x .','grep -f list .','tail -f README.md','head --bytes=1 README.md','cat ~/.config/gh/hosts.yml','cat ../outside','cat .env','cat outside/no-file','cat dangling/no-file','cat *.md','cat README.md; pwd','cat $(pwd)','cat README.md | wc']) assert.equal(check(command).readonly,false,command);
  assert.equal(classifyReadOnly({name:'Read',input:{file_path:path.join(f.root,'README.md')}},{cwd:f.root,envScrubbed:true,workspaceRoot:f.root}).readonly,true);
  assert.equal(classifyReadOnly({name:'Read',input:{file_path:'/tmp/outside'}},{cwd:f.root,envScrubbed:true,workspaceRoot:f.root}).readonly,false);
  assert.equal(persistentOption('Yes, always allow'),true);
  const started=performance.now();check('x'.repeat(1024*1024));const elapsed=performance.now()-started;if(os.loadavg()[0]<20) assert.ok(elapsed<100,'bounded classifier: '+elapsed);
});
test('ledger distinguishes queued say from create reservations and preserves created cap on late failure',t=>{
  const f=setup(t),put=extra=>f.ledger.append({actorId:'a',host:'laptop',...extra});
  put({kind:'queued',chat:'ck-alex',queueId:'say',status:'queued'});assert.equal(f.ledger.todayCreates(),0);
  put({kind:'create',reservationId:'r',status:'reserved'});put({kind:'approval',reservationId:'r',approvalId:'a',status:'pending'});
  put({kind:'create',reservationId:'r',approvalId:'a',chat:'ck-h-one',status:'started'});put({kind:'approval',approvalId:'a',status:'failed'});
  assert.equal(f.ledger.todayCreates(),1);
});
test('Hermes prompt hashes on operator chats do not grant lifecycle ownership',async t=>{
  const f=setup(t);f.records.push({name:'ck-alex',profile:'nondev',createdBy:{scope:'ui'}});
  await f.call('say',{chat:'ck-alex',text:'my request'});
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-alex'),[promptHash('my request')]);
  assert.equal(f.ledger.owns('test','mini','ck-alex'),false);
});
test('removed dev workspace failure releases pending reservation on next create',async t=>{
  const f=setup(t);f.policy.caps.createsPerDay=1;
  const response=await f.call('create',{workspace:'test',prompt:'hello',profile:'dev'}),id=response.approvalId.slice(5);
  const workspace=f.policy.workspaces.test;delete f.policy.workspaces.test;
  await assert.rejects(f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id)),/unknown workspace/);
  f.policy.workspaces.test=workspace;
  await f.call('create',{workspace:'test',prompt:'now succeeds'});assert.equal(f.records.length,1);assert.equal(f.ledger.todayCreates(),1);
});
test('offline gateway queues creates and input but never approvals or multiline create',async t=>{
  const forwarded=[],items=[];
  const gateway={status:()=>({status:'offline'}),rows:()=>({chats:[{name:'ck-h-remote',profile:'nondev'}]}),forward:async (...args)=>{forwarded.push(args);return {queued:'q'+forwarded.length};},queue:()=>items};
  const f=setup(t,{gateway});
  const made=await f.call('create',{workspace:'remote',prompt:'short'});assert.equal(made.status,'queued');assert.equal(f.ledger.todayCreates(),1);
  assert.equal(forwarded[0][4].requestedBy.scope,'hermes');assert.ok(forwarded[0][4].idempotencyKey);
  await assert.rejects(f.call('create',{workspace:'remote',prompt:'two\nlines'}),/multi-line prompts can't be queued/);
  await assert.rejects(f.call('approve',{chat:'laptop:ck-h-remote',choice:'1',promptId:'abcdefabcdefabcd',basis:'autonomous'}),/permission prompt can't be re-verified/);
  await f.call('say',{chat:'laptop:ck-h-remote',text:'hi'});assert.equal(f.ledger.todayCreates(),1);
  items.push({id:'q1',status:'failed',error:'model not available on laptop: haiku'});assert.equal((await f.call('queue',{}))[0].status,'failed');assert.equal(f.ledger.todayCreates(),0);
});
test('online laptop model rejection releases cap; lifecycle needs ledger proof',async t=>{
  const gateway={status:()=>({status:'online'}),rows:()=>({chats:[{name:'ck-h-other',profile:'nondev'}]}),forward:async()=>({status:400,body:{error:'invalid model'}})};
  const f=setup(t,{gateway});await assert.rejects(f.call('create',{workspace:'remote',prompt:'short'}),/model not available on laptop: haiku/);assert.equal(f.ledger.todayCreates(),0);
  await assert.rejects(f.call('kill',{chat:'laptop:ck-h-other'}),/only chats Hermes started/);
});
test('directory searches reject nested credentials and symlinks; flag grammar rejects control bytes',t=>{
  const f=setup(t);fs.mkdirSync(path.join(f.root,'search'));fs.writeFileSync(path.join(f.root,'search','ok'),'x');
  const check=command=>classifyReadOnly({name:'Bash',input:{command}},{cwd:f.root,envScrubbed:true,workspaceRoot:f.root});
  assert.equal(check('grep -R x search').readonly,true);
  fs.symlinkSync(os.tmpdir(),path.join(f.root,'search','outside'));assert.equal(check('grep -R x search').readonly,false);
  fs.unlinkSync(path.join(f.root,'search','outside'));fs.writeFileSync(path.join(f.root,'search','.env'),'secret');assert.equal(check('rg x search').readonly,false);
  assert.equal(check('cat README.md\x7f').readonly,false);
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'hermes-outside-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
  fs.mkdirSync(path.join(outside,'subdir'));fs.writeFileSync(path.join(outside,'README.md'),'outside secret');
  fs.symlinkSync(path.join(outside,'subdir'),path.join(f.root,'link'));
  assert.equal(check('cat link/../README.md').readonly,false,'kernel symlink/.. traversal must not be lexically collapsed');
});
test('soft inline delivery reconciles prompt hash for later read calls only after proof',async t=>{
  const f=setup(t);f.actions.create=async body=>{f.records.push({...body,name:'ck-h-soft',alive:true,pendingPrompt:body.prompt});return {status:201,body:{name:'ck-h-soft',promptPending:true}};};
  assert.deepEqual(await f.call('create',{workspace:'test',prompt:'hello'}), {status:'started',chat:'mini:ck-h-soft',firstPrompt:'pending'});
  assert.equal(f.ledger.entries().some(e => e.kind === 'first_prompt' && e.status === 'failed'), false);assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-soft'),[]);
  await f.api.reconcile();assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-soft'),[]);
  delete f.records[0].pendingPrompt;f.records[0].firstPromptSentAt=Date.now();await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-soft'),[promptHash('hello')]);
});
test('dev multiline delivery failure still completes approval for the created chat',async t=>{
  const f=setup(t);f.actions.input=()=>({status:409,body:{error:'busy'}});
  const requested=await f.call('create',{workspace:'test',prompt:'hello\nthere',profile:'dev'}),id=requested.approvalId.slice(5);
  const approved=await f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id));
  assert.equal(approved.status,'approved');assert.equal(approved.chatName,'ck-h-1');assert.equal(f.ledger.todayCreates(),1);
  assert.equal(f.ledger.entries().filter(row=>row.kind==='first_prompt').at(-1).status,'failed');
});
test('orchestration rejects 11th daily creation, fifth live creation and weekly stop before launch',async t=>{
  const daily=setup(t);daily.policy.caps.liveHermesChats=20;
  for(let i=0;i<10;i++) await daily.call('create',{workspace:'test',prompt:'work '+i});
  await assert.rejects(daily.call('create',{workspace:'test',prompt:'eleventh'}),/daily create limit/);
  assert.equal(daily.records.length,10);assert.equal(daily.ledger.todayCreates(),10);
  const live=setup(t);
  for(let i=0;i<4;i++) await live.call('create',{workspace:'test',prompt:'live '+i});
  await assert.rejects(live.call('create',{workspace:'test',prompt:'fifth'}),/live Hermes chat limit/);assert.equal(live.records.length,4);
  const weekly=setup(t,{readUsage:()=>({weeklyTokenCap:100,week:{totalTokens:85}})});
  await assert.rejects(weekly.call('create',{workspace:'test',prompt:'stop'}),/weekly limit at 85%/);assert.equal(weekly.records.length,0);assert.equal(weekly.ledger.todayCreates(),0);
});
test('served prompt binding expires after thirty minutes and retains only 500 pairs per token',async t=>{
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});
  const args={chat:'ck-h-1',promptId:f.pending.promptId,choice:'1',basis:'autonomous'};
  f.api.remember('test','mini:ck-h-1',f.pending);f.advance(30*60*1000+1);
  await assert.rejects(f.call('approve',args),/fetch cockpit_status first/);
  f.api.remember('test','mini:ck-h-1',f.pending);
  for(let i=0;i<500;i++) f.api.remember('test','mini:ck-h-other-'+i,{promptId:i.toString(16).padStart(16,'0')});
  await assert.rejects(f.call('approve',args),/fetch cockpit_status first/);
  f.api.remember('test','mini:ck-h-1',f.pending);
  for(let i=0;i<500;i++) f.api.remember('another-token','mini:ck-h-other-'+i,{promptId:i.toString(16).padStart(16,'0')});
  assert.equal((await f.call('approve',args)).status,'sent');
});
test('ledger appends preserve original bytes before rotation and every segment stays private',t=>{
  const f=setup(t),put=n=>f.ledger.append({actorId:'test',host:'mini',kind:'create',reservationId:String(n),chat:'ck-h-'+n,status:'started'});
  put(0);const first=fs.readFileSync(f.ledger.file);
  put(1);put(2);const next=fs.readFileSync(f.ledger.file);
  assert.deepEqual(next.subarray(0,first.length),first);assert.ok(next.length>first.length);
  f.ledger.maxBytes=1;put(3);put(4);put(5);
  for(const suffix of ['','.1','.2']) assert.equal(fs.statSync(f.ledger.file+suffix).mode&0o777,0o600,suffix);
});
test('mutation dispatch source has no raw-key or dev-decision capability',()=>{
  for(const file of ['hermes-actions.js','mcp-tools.js']){
    const source=fs.readFileSync(path.join(__dirname,'..',file),'utf8');
    for(const forbidden of [/\bapprovals\s*\.\s*decide\s*\(/,/\bsendTermKey\s*\(/,/\bsendKey\s*\(/,/['"`]C-c['"`]/,/['"`]Escape['"`]/,/\/api\/approvals\/[^\n]*\/(?:approve|deny)/]) assert.doesNotMatch(source,forbidden,file);
  }
});
test('actual shared wrap action guards Hermes and peers before input and Enter',async()=>{
  const vm=require('node:vm');
  const source=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
  const block=source.split('// --- Phase 4b: shared chat actions ---')[1].split('// --- end Phase 4b shared chat actions ---')[0];
  const chat={name:'ck-h-wrap',provider:'claude',alive:true,createdBy:{scope:'hermes',id:'test'}};
  let state='running',sent=0,prepare=0,lateChange=false,dialog=false;
  // The UI wraps with the queue contract: a running chat is fine, a pending dialog never is.
  const check=(_name,_actor,queue)=>{
    if(dialog)throw Object.assign(new Error('approval pending'),{status:409,conflict:{error:'approval pending'}});
    if(state!=='idle'&&!queue)throw Object.assign(new Error('busy'),{status:409,conflict:{error:'busy',state}});
  };
  const context={answeringChats:new Set(),refuseWhileAnswering(){},controlledChat:()=>chat,buildSessions:()=>[],autowrapMod:{WRAP_MSG:'wrap'},
    prepareInput:async(name,actor,queue)=>{prepare++;check(name,actor,queue);return null;},requireInputReady:check,
    chatsMod:{loadChatsStrict:()=>[chat],inputScreen:()=>'',inputDraft:()=>'',sendInput:(_name,_text,opts)=>{if(lateChange)state='running';opts?.beforeEnter();sent++;}}};
  vm.createContext(context);vm.runInContext(block,context);
  assert.equal((await context.chatWrapAction(chat.name,{scope:'ui'})).status,200);assert.equal(sent,1);
  dialog=true;
  assert.equal((await context.chatWrapAction(chat.name,{scope:'ui'})).status,409);assert.equal(sent,1,'a UI wrap never presses Enter on a dialog');
  dialog=false;
  for(const scope of ['hermes','peer']) {
    const actor={scope,id:scope};chat.createdBy=actor;
    const before=sent,prepared=prepare;
    state='running';lateChange=false;
    assert.equal((await context.chatWrapAction(chat.name,actor)).status,409);assert.equal(sent,before);
    assert.equal(prepare,prepared+1,'every automation actor must run idle preflight');
    state='idle';lateChange=true;
    assert.equal((await context.chatWrapAction(chat.name,actor)).status,409);assert.equal(sent,before,'beforeEnter must block a late state change');
    lateChange=false;state='idle';
    assert.equal((await context.chatWrapAction(chat.name,actor)).status,200);assert.equal(sent,before+1);
    const send = context.chatsMod.sendInput;
    context.chatsMod.sendInput = () => { throw new Error('send failed'); };
    const failed = await context.chatWrapAction(chat.name, actor);
    assert.equal(failed.status, 400);
    assert.equal(failed.body.error, 'send failed');
    context.chatsMod.sendInput = send;
  }
});
test('approved launch rechecks weekly usage and lowered caps but preserves its reserved slot',async t=>{
  let usage=0;const f=setup(t,{readUsage:()=>({weeklyTokenCap:100,week:{totalTokens:usage}})});
  f.policy.caps.createsPerDay=1;f.policy.caps.liveHermesChats=1;
  const request=async()=>{const response=await f.call('create',{workspace:'test',prompt:'hello',profile:'dev'});return response.approvalId.slice(5);};
  const approve=id=>f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id));
  const first=await request();usage=85;await assert.rejects(approve(first),/weekly limit at 85%/);assert.equal(f.records.length,0);
  usage=0;const second=await request();f.policy.caps.liveHermesChats=0;await assert.rejects(approve(second),/live Hermes chat limit/);assert.equal(f.records.length,0);
  f.policy.caps.liveHermesChats=1;const third=await request();f.policy.caps.createsPerDay=0;await assert.rejects(approve(third),/daily create limit/);assert.equal(f.records.length,0);
  f.policy.caps.createsPerDay=1;const fourth=await request();assert.equal(f.ledger.todayCreates(),1);
  assert.equal((await approve(fourth)).status,'approved');assert.equal(f.records.length,1,'at-cap reserved request must retain its slot');
});
test('approved launch rejects inactive reservations and does not discount yesterday against today',async t=>{
  const f=setup(t);f.policy.caps.createsPerDay=1;
  const requested=await f.call('create',{workspace:'test',prompt:'hello',profile:'dev'}),id=requested.approvalId.slice(5),entry=f.approvals.get(id);
  await assert.rejects(f.api.startApproved(entry.body,entry.requestedBy,id),/reservation is not active/);
  await f.approvals.decide(id,'deny');await assert.rejects(f.api.startApproved(entry.body,entry.requestedBy,id),/reservation is not active/);assert.equal(f.records.length,0);
  const g=setup(t);g.policy.caps.createsPerDay=1;
  const older=await g.call('create',{workspace:'test',prompt:'hello',profile:'dev'}),oldId=older.approvalId.slice(5);
  g.advance(24*60*60*1000);await g.call('create',{workspace:'test',prompt:'today'});
  await assert.rejects(g.approvals.decide(oldId,'approve',(body,actor)=>g.api.startApproved(body,actor,oldId)),/daily create limit/);
  assert.equal(g.records.length,1);
});

test('reconciliation restores retained owned chats after dead or missing reads',async t=>{
  const f=setup(t);f.policy.caps.liveHermesChats=1;
  await f.call('create',{workspace:'test',prompt:'hello'});
  const row=f.records[0];row.alive=false;await f.api.reconcile();assert.equal(f.ledger.liveChats().length,0);
  row.alive=true;await f.api.reconcile();assert.equal(f.ledger.liveChats().length,1);
  await assert.rejects(f.call('create',{workspace:'test',prompt:'over cap'}),/live Hermes chat limit/);
  f.records.pop();await f.api.reconcile();assert.equal(f.ledger.liveChats().length,0);
  f.records.push(row);await f.api.reconcile();assert.equal(f.ledger.liveChats().length,1);
});
test('approval status polling appends only changed status',async t=>{
  const f=setup(t),made=await f.call('create',{workspace:'test',profile:'dev',prompt:'hello'});
  const before=f.ledger.entries().length;
  for(let i=0;i<10;i++)await f.call('approval_status',{approvalId:made.approvalId});
  assert.equal(f.ledger.entries().length,before);
  await f.approvals.decide(made.approvalId.slice(5),'deny');
  await f.call('approval_status',{approvalId:made.approvalId});assert.equal(f.ledger.entries().length,before+1);
  await f.call('approval_status',{approvalId:made.approvalId});assert.equal(f.ledger.entries().length,before+1);
});
test('slow first prompt releases launch mutex for unrelated approved create',async t=>{
  let release,entered;const gate=new Promise(resolve=>{release=resolve;}),waiting=new Promise(resolve=>{entered=resolve;});
  const f=setup(t,{actions:{input:async()=>{entered();await gate;return {status:200,body:{ok:true}};}}});
  const request=await f.call('create',{workspace:'test',profile:'dev',prompt:'short'}),id=request.approvalId.slice(5);
  const slow=f.call('create',{workspace:'test',prompt:'long\nprompt'});await waiting;
  try {
    const approved=await Promise.race([f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id)),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('launch mutex held during paste')),1000);timer.unref();})]);
    assert.equal(approved.status,'approved');assert.equal(f.records.length,2);
  } finally {release();await slow;}
});
test('approval binds served command and passes binding to final shared action',async t=>{
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});
  const args={chat:'ck-h-1',promptId:f.pending.promptId,choice:'1',basis:'autonomous'};
  f.api.remember('test','mini:ck-h-1',f.pending);
  f.pending.approvalBinding={...f.pending.approvalBinding,inputHash:'b'.repeat(64)};
  await assert.rejects(f.call('approve',args),/prompt changed/);
  f.api.remember('test','mini:ck-h-1',f.pending);await f.call('approve',args);
  assert.deepEqual(f.calls.find(row=>row[0]==='approve')[2].approvalBinding,f.pending.approvalBinding);
  assert.deepEqual(f.calls.find(row=>row[0]==='approve')[2].approvalOptions,f.pending.options);
});

for (const basis of ['autonomous', 'operator_reply']) test('2.1.289 project reading grant is refused under ' + basis, async t => {
  const f = setup(t);
  await f.call('create', { workspace: 'test', prompt: 'hello' });
  f.policy.approvals.operatorReply = 'single_use';
  f.pending.options[1].label = 'Yes, allow reading from /tmp/fixture from this project';
  f.api.remember('test', 'mini:ck-h-1', f.pending);
  await assert.rejects(f.call('approve', { chat: 'ck-h-1', promptId: f.pending.promptId, choice: '2', basis }), /persistent options/);
  assert.equal(f.calls.filter(row => row[0] === 'approve').length, 0);
  assert.equal((await f.call('approve', { chat: 'ck-h-1', promptId: f.pending.promptId, choice: '1', basis })).status, 'sent');
});

test('autonomous approvals require option 1 with the exact Yes label', async t => {
  const f=setup(t);await f.call('create',{workspace:'test',prompt:'hello'});
  const args={chat:'ck-h-1',promptId:f.pending.promptId,choice:'1',basis:'autonomous'};
  for (const [key,label] of [['2','Yes'],['1','yes'],['1',' Yes'],['1','Yes '],['1','Yes, once'],['1','Yes, proceed']]) {
    f.pending.options=[{key,label}];f.api.remember('test','mini:ck-h-1',f.pending);
    await assert.rejects(f.call('approve',{...args,choice:key}),/not eligible/);
  }
  for (const label of ['Yes, allow reading','Yes, this project','Yes, working directory']) assert.equal(persistentOption(label),true,label);
  assert.equal(f.calls.filter(row=>row[0]==='approve').length,0);
  f.pending.options=[{key:'1',label:'Yes'}];f.api.remember('test','mini:ck-h-1',f.pending);
  assert.equal((await f.call('approve',args)).status,'sent');
});

test('Hermes rejects controls before local or remote say/create, including short and long prompts', async t => {
  const remoteCalls = [];
  const f = setup(t, { gateway: { status: () => ({ status: 'online' }), rows: () => ({ chats: [{ name: 'ck-remote', profile: 'nondev' }] }), forward: (...args) => remoteCalls.push(args) } });
  f.records.push({ name: 'ck-local', profile: 'nondev' });
  for (const control of ['\x03', '\x1b', '\x1b[A', '\x7f', '\x80', '\x9f', '\r', '\t\n\x03\x1b[A\x7f']) {
    for (const text of ['hello' + control, 'x'.repeat(1001) + control]) {
      for (const chat of ['mini:ck-local', 'laptop:ck-remote']) {
        await assert.rejects(f.call('say', { chat, text }), error => error.status === 400 && /control characters/.test(error.message));
      }
      for (const workspace of ['test', 'remote']) {
        await assert.rejects(f.call('create', { workspace, prompt: text }), error => error.status === 400 && /control characters/.test(error.message));
      }
    }
  }
  assert.equal(f.calls.length, 0); assert.equal(remoteCalls.length, 0);
  assert.equal(f.ledger.entries().length, 0);
});

test('Windows automation text is normalized before delivery; bare CR is rejected', async t => {
  const f = setup(t);
  await f.call('create', { workspace: 'test', prompt: 'one\r\ntwo' });
  assert.equal(f.calls.find(c => c[0] === 'input' && c[2].text)?.[2].text, 'one\ntwo');
});
test('Hermes continuation inherits identity and consumes both creation caps', async t => {
  for (const cap of ['createsPerDay', 'liveHermesChats']) {
    const f = setup(t); f.policy.caps[cap] = 2;
    await f.call('create', { workspace: 'test', prompt: 'parent' });
    const parent = f.records[0]; parent.cwd = f.root + '/ws-old-isolated';
    await f.api.restart(parent, { prompt: 'continue', model: 'haiku', profile: 'nondev' });
    assert.deepEqual(f.records[1].createdBy, { ...parent.createdBy, reservationId: f.ledger.accounting()[1].reservationId });
    assert.notEqual(f.records[1].createdBy.reservationId, parent.createdBy.reservationId);
    assert.equal(f.records[1].namePrefix, 'ck-h-');
    assert.equal(f.ledger.todayCreates(), 2);
    assert.equal(f.ledger.liveChats().length, 2);
    await assert.rejects(f.api.restart(parent, { prompt: 'again', model: 'haiku', profile: 'nondev' }), /limit reached/);
    assert.equal(f.records.length, 2);
  }
});

test('resume shares the serialized live slot with create and refuses at the cap', async t => {
  const f = setup(t); f.policy.caps.liveHermesChats = 1;
  await f.call('create', { workspace: 'test', prompt: 'parent' });
  const parent = f.records[0]; parent.alive = false;
  await f.call('create', { workspace: 'test', prompt: 'replacement' });
  await assert.rejects(f.call('resume', { chat: parent.name }), /live Hermes chat limit/);
  assert.equal(f.calls.filter(c => c[0] === 'resume').length, 0);
  f.records[1].alive = false;
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.actions.resume = async () => { entered(); await gate; parent.alive = true; return { status: 200, body: {} }; };
  const resume = f.call('resume', { chat: parent.name }); await started;
  const create = f.call('create', { workspace: 'test', prompt: 'concurrent' });
  const refused = assert.rejects(create, /live Hermes chat limit/);
  release(); assert.equal((await resume).status, 'resumed'); await refused;
  assert.equal(f.ledger.liveChats().length, 1);
  parent.alive = false;
  f.actions.resume = async () => ({ status: 500, body: { error: 'launch failed' } });
  await assert.rejects(f.call('resume', { chat: parent.name }), /launch failed/);
  await f.call('create', { workspace: 'test', prompt: 'released slot' });
  assert.equal(f.ledger.liveChats().length, 1);
});

test('continuation checks current token and consumes the shared MCP call window', async t => {
  const { createCallLimiter } = require('../mcp');
  let active = true;
  const f = setup(t, { actorActive: () => active, consumeCall: () => consume() });
  f.policy.caps.callsPerMinute = 2;
  const consume = createCallLimiter({ policy: { get: () => f.policy }, audit: { rateLimited() {} } });
  await f.call('create', { workspace: 'test', prompt: 'parent' });
  const parent = f.records[0]; active = false;
  await assert.rejects(f.api.restart(parent, { prompt: 'continue', profile: 'nondev' }), /token revoked/);
  assert.equal(f.records.length, 1);
  assert.equal(consume(), null, 'one ordinary MCP call fits after the refused restart');
  active = true;
  await assert.rejects(f.api.restart(parent, { prompt: 'continue', profile: 'nondev' }), /slow down/);
  assert.equal(f.records.length, 1);
});

test('pending dev creation reserves live capacity against resume', async t => {
  const f = setup(t); f.policy.caps.liveHermesChats = 1;
  await f.call('create', { workspace: 'test', prompt: 'parent' });
  f.records[0].alive = false;
  await f.call('create', { workspace: 'test', prompt: 'approval', profile: 'dev' });
  await assert.rejects(f.call('resume', { chat: f.records[0].name }), /live Hermes chat limit/);
  assert.equal(f.calls.filter(c => c[0] === 'resume').length, 0);
});

test('short continuation delivery failure carries started chat and retains live accounting', async t => {
  const f = setup(t);
  await f.call('create', { workspace: 'test', prompt: 'parent' });
  const parent = f.records[0];
  f.actions.create = async body => {
    const row = { ...body, name: 'ck-h-inline-failed', alive: true, pendingPrompt: body.prompt, promptUndelivered: true };
    f.records.push(row);
    return { status: 201, body: row };
  };
  await assert.rejects(f.api.restart(parent, { prompt: 'continue', profile: 'nondev' }),
    error => error.chat === 'mini:ck-h-inline-failed' && /started but the first prompt was not delivered/.test(error.message));
  assert.equal(f.ledger.todayCreates(), 2);
  assert.equal(f.ledger.liveChats().length, 2);
  assert.ok(f.ledger.entries().some(e => e.kind === 'first_prompt' && e.chat === 'ck-h-inline-failed' && e.status === 'failed'));
});

for (const failure of [{promptUndelivered:true, promptUndeliveredReason:'REPL footer never appeared within 600s'}, {closed:true}, {alive:false}]) {
  test('inline pending launch reports real failure: ' + JSON.stringify(failure), async t => {
    const f = setup(t);
    f.actions.create = async body => {
      f.records.push({...body, name:'ck-h-hard', alive:true, pendingPrompt:body.prompt, ...failure});
      return {status:201, body:{name:'ck-h-hard', promptPending:true}};
    };
    await assert.rejects(f.call('create',{workspace:'test',prompt:'hello'}), error => error.chat === 'mini:ck-h-hard' && /first prompt was not delivered/.test(error.message));
    assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-hard'), []);
    assert.ok(f.ledger.entries().some(e => e.kind === 'first_prompt' && e.status === 'failed'));
  });
}

test('slow inline continuation returns pending and reconciles delivery', async t => {
  const f = setup(t);
  await f.call('create', {workspace:'test',prompt:'parent'});
  f.actions.create = async body => {
    f.records.push({...body,name:'ck-h-cont',alive:true,pendingPrompt:body.prompt});
    return {status:201,body:{name:'ck-h-cont',promptPending:true}};
  };
  assert.deepEqual(await f.api.restart(f.records[0], {prompt:'continue',profile:'nondev'}), {status:'started',chat:'mini:ck-h-cont',firstPrompt:'pending'});
  delete f.records[1].pendingPrompt; f.records[1].firstPromptSentAt = Date.now();
  await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-cont'), [promptHash('continue')]);
});

test('registry pendingPrompt alone keeps inline delivery pending', async t => {
  const f = setup(t);
  f.actions.create = async body => {
    f.records.push({...body,name:'ck-h-pending',alive:true,pendingPrompt:body.prompt});
    return {status:201,body:{name:'ck-h-pending'}};
  };
  assert.deepEqual(await f.call('create',{workspace:'test',prompt:'hello'}), {status:'started',chat:'mini:ck-h-pending',firstPrompt:'pending'});
  assert.equal(f.ledger.entries().some(e => e.kind === 'first_prompt' && e.status === 'failed'), false);
  f.records[0].promptUndelivered = true;
  await f.api.reconcile();
  assert.deepEqual(f.ledger.promptHashes('test','mini','ck-h-pending'), []);
});

function questionSetup(t) {
  const f = setup(t);
  f.records.push({ name: 'ck-alex', provider: 'claude', profile: 'dev' });
  f.policy.approvals.operatorReply = 'questions';
  Object.assign(f.pending, { kind: 'question', autonomous: { eligible: false }, commandExact: false,
    options: [{ key: '1', label: 'Customers' }, { key: '2', label: 'Partners' }],
    approvalBinding: { tool: 'AskUserQuestion', inputHash: 'menu-hash', sessionId: 'one', episodeAt: 1 } });
  const args = { chat: 'ck-alex', choice: '1', promptId: f.pending.promptId, basis: 'operator_reply' };
  return { ...f, args };
}
test('questions relay requires recently served actor/chat/key and operator reply', async t => {
  const f = questionSetup(t);
  await assert.rejects(f.call('approve', f.args), /fetch cockpit_status first/);
  f.api.remember('test', 'mini:ck-other', f.pending);
  await assert.rejects(f.call('approve', f.args), /fetch cockpit_status first/);
  f.api.remember('other', 'mini:ck-alex', f.pending);
  await assert.rejects(f.call('approve', f.args), /fetch cockpit_status first/);
  f.api.remember('test', 'mini:ck-alex', f.pending);
  await assert.rejects(f.call('approve', { ...f.args, basis: 'autonomous' }), /questions require operator reply/);
  f.pending.options.push({ key: '3', label: 'New option not served' });
  await assert.rejects(f.call('approve', { ...f.args, choice: '3' }), /prompt changed/);
  assert.equal((await f.call('approve', f.args)).status, 'sent');
  assert.equal(f.calls.find(row => row[0] === 'approve')[2].basis, 'operator_reply');
  await assert.rejects(f.call('approve', f.args), /already answered/);
});
for (const policy of ['off', 'single_use']) test(`question relay refuses ${policy}`, async t => {
  const f = questionSetup(t); f.policy.approvals.operatorReply = policy;
  f.api.remember('test', 'mini:ck-alex', f.pending);
  await assert.rejects(f.call('approve', f.args), /question relay is off/);
});
test('question relay refuses persistent/free text options and expired observation', async t => {
  const f = questionSetup(t);
  for (const label of ["Yes, don't ask again", 'Type something.', 'Chat about this']) {
    f.pending.options[0].label = label; f.api.remember('test', 'mini:ck-alex', f.pending);
    await assert.rejects(f.call('approve', f.args), /persistent options|free-text option forbidden/);
  }
  f.advance(30 * 60 * 1000 + 1);
  await assert.rejects(f.call('approve', f.args), /fetch cockpit_status first/);
  assert.equal(f.calls.length, 0);
});
test('questions policy does not enable operator permission replies', async t => {
  const f = questionSetup(t); f.pending.kind = 'permission';
  f.api.remember('test', 'mini:ck-alex', f.pending);
  await assert.rejects(f.call('approve', f.args), /relaying approvals is off/);
});
