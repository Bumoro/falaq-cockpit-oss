'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {HermesLedger}=require('../hermes-ledger');
const {createHermesActions}=require('../hermes-actions');
const {validatePolicy}=require('../hermes-policy');
const {ApprovalsStore}=require('../approvals');
function setup(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-4b-'));
  fs.writeFileSync(path.join(root, 'README.md'), 'hello\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = validatePolicy({ workspaces: { test: { host: 'mini', path: root }, remote: { host: 'laptop', alias: 'test' } }, defaults: {model:'haiku',effort:'low',profile:'nondev'},allowModels:['haiku'],caps:{createsPerDay:10,liveHermesChats:4,weeklyUsageStopPct:85,callsPerMinute:60},readMaxChars:8000 });
  policy.codex = {access:'full'}; policy.allowCodexModels = ['gpt-6-astra']; policy.defaults.codexModel = 'gpt-6-astra';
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

test('Codex defaults to dev and requires the existing human approval', async t=>{
 const f=setup(t); const result=await f.call('create',{workspace:'test',provider:'codex',prompt:'hello'});
 assert.equal(result.status,'pending_approval'); assert.equal(f.calls.length,0);
 const id=result.approvalId.slice(5), approval=f.approvals.get(id);
 assert.equal(approval.body.provider,'codex'); assert.equal(approval.body.profile,'dev'); assert.equal(approval.body.model,'gpt-6-astra');
 await f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id));
 assert.equal(f.calls[0][1].provider,'codex'); assert.equal(f.records[0].createdBy.scope,'hermes');
 assert.equal((await f.call('say',{chat:'ck-h-1',text:'continue'})).status,'sent');
 for(const name of ['approve','resume','wrap']) await assert.rejects(f.call(name,{chat:'ck-h-1',choice:'1',promptId:'abcdefabcdefabcd',basis:'autonomous'}),/unsupported for codex chats|approvals are not supported for codex chats/);
 assert.equal((await f.call('kill',{chat:'ck-h-1'})).status,'killed');
});
test('Codex creation validates profile, model, effort and explicit full access',async t=>{
 for(const args of [{profile:'nondev'},{profile:'dispatch',branch:'work'}]) {
  const f=setup(t); await assert.rejects(f.call('create',{workspace:'test',provider:'codex',prompt:'hello',...args}),/only the dev/); assert.equal(f.calls.length,0);
 }
 for(const args of [{model:'haiku'},{model:'unknown'},{effort:'max'},{effort:'minimal'}]) {
  const f=setup(t); await assert.rejects(f.call('create',{workspace:'test',provider:'codex',prompt:'hello',...args}),/model|effort/);
 }
 for(const effort of ['low','medium','high','xhigh']) {const f=setup(t);assert.equal((await f.call('create',{workspace:'test',provider:'codex',prompt:'hello',effort})).status,'pending_approval');}
 for(const access of ['off','sandboxed','']) {const f=setup(t);f.policy.codex.access=access;await assert.rejects(f.call('create',{workspace:'test',provider:'codex',prompt:'hello'}),/codex.access|full/);}
});
test('Codex prompting requires Hermes ownership even when operator dev prompting is enabled',async t=>{
 const f=setup(t);f.policy.prompting.operatorDevChats='allow';f.records.push({name:'ck-alex',provider:'codex',profile:'dev',createdBy:{scope:'ui'}});
 await assert.rejects(f.call('say',{chat:'ck-alex',text:'hello'}),/own|started/);assert.equal(f.calls.length,0);
});
test('Claude default creation remains nondev and uses the Claude model',async t=>{
 const f=setup(t);assert.equal((await f.call('create',{workspace:'test',prompt:'hello'})).status,'started');assert.equal(f.calls[0][1].model,'haiku');assert.equal(f.calls[0][1].profile,'nondev');assert.equal(f.calls[0][1].provider,undefined);
});
test('peer Codex dev requests forward alias workspace and Hermes provenance for approval',async t=>{
 const sent=[];const gateway={status:()=>({status:'online'}),rows:()=>({chats:[]}),forward:async(...args)=>{sent.push(args);return {status:202,body:{pendingApproval:'remote-request'}};}};
 const f=setup(t,{gateway});const result=await f.call('create',{workspace:'remote',provider:'codex',prompt:'hello'});
 assert.equal(result.status,'pending_approval');assert.equal(sent[0][3].provider,'codex');assert.equal(sent[0][3].profile,'dev');assert.equal(sent[0][3].cwd,'test');assert.equal(sent[0][4].requestedBy.scope,'hermes');assert.equal(f.calls.length,0);
});

test('Codex approved multiline and long first prompts stay in settleChat creation',async t=>{
 for(const prompt of ['first\nsecond','x'.repeat(1500)]) {
  const f=setup(t),response=await f.call('create',{workspace:'test',provider:'codex',prompt}),id=response.approvalId.slice(5);
  await f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id));
  assert.equal(f.calls[0][1].prompt,prompt);assert.equal(f.calls.filter(c=>c[0]==='input').length,0);
 }
});

test('Codex approval rechecks full access instead of grandfathering pending requests',async t=>{
 const f=setup(t),response=await f.call('create',{workspace:'test',provider:'codex',prompt:'hello'}),id=response.approvalId.slice(5);
 f.policy.codex.access='off';await assert.rejects(f.approvals.decide(id,'approve',(body,actor)=>f.api.startApproved(body,actor,id)),/codex.access|full/);assert.equal(f.calls.length,0);
});


test('Codex uses its own default effort and explicit effort overrides it', async t => {
 for (const [codexEffort, explicit, expected] of [[undefined, undefined, 'medium'], ['high', undefined, 'high'], ['high', 'low', 'low']]) {
  const f = setup(t); f.policy.defaults.effort = 'max';
  if (codexEffort) f.policy.defaults.codexEffort = codexEffort;
  const result = await f.call('create', {workspace:'test', provider:'codex', prompt:'hello', ...(explicit ? {effort:explicit} : {})});
  assert.equal(f.approvals.get(result.approvalId.slice(5)).body.effort, expected);
 }
 const f = setup(t); f.policy.defaults.codexEffort = 'high';
 await f.call('create', {workspace:'test', prompt:'hello'});
 assert.equal(f.calls[0][1].effort, 'low');
});
