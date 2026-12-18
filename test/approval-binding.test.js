'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {approvalBinding,sameApprovalBinding}=require('../approval-binding');
const {toolInputHash}=require('../mcp-tools');
test('binding canonicalizes input object keys and binds command bytes and episode',()=>{
  const session={sessionId:'session',needsYou:{at:42}};
  const tool={name:'Bash',input:{command:'wc -l README.md',timeout:500}};
  const binding=approvalBinding(tool,session);
  assert.ok(sameApprovalBinding(binding,approvalBinding({...tool,input:{timeout:500,command:'wc -l README.md'}},session)));
  assert.ok(!sameApprovalBinding(binding,approvalBinding({...tool,input:{command:'rm important'}},session)));
  assert.ok(!sameApprovalBinding(binding,approvalBinding(tool,{...session,needsYou:{at:43}})));
  assert.ok(!sameApprovalBinding(binding,approvalBinding({...tool,executionCwd:'/workspace'},session)));
  assert.ok(!sameApprovalBinding(approvalBinding({...tool,executionCwd:'/workspace'},session),approvalBinding({...tool,executionCwd:'/outside'},session)));
  assert.equal(approvalBinding(tool,{}),null);
});
test('shared approval rejects replacement command with identical menu before key; UI response unchanged',()=>{
  const source=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
  const identity=source.slice(source.indexOf('function approvalToolIdentity('),source.indexOf('function bindPending('));
  const block=source.split('function chatApproveAction(name, body, actor) {')[1].split('\nasync function chatWrapAction')[0];
  const session={sessionId:'session',state:'needs_you',needsYou:{at:42}};
  const original={id:'tool-original',name:'Bash',input:{command:'wc -l README.md'},command:'wc -l README.md'};
  let current=original, sent=0, checkedFresh=false, lateEpisode=false;
  const screen='partial\n────────────────────────────────────────\n Bash command\n wc -l README.md\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n────────────────────────────────────────';
  let finalScreen=screen, captureError=false, capturedJoined=false;
  const promptReader=require('../prompt-reader');
  const bindBlock=source.split('function bindPending(')[1].split('\nfunction pendingFor(')[0];
  const boundNative=()=>Object.assign(promptReader.parsePrompt(screen,{continuations:true}),{provider:'claude',toolUse:original,evidenceStable:true,approvalScope:['session',42]});
  const nativeId=promptReader.promptId(boundNative(),{scope:'hermes'});
  assert.ok(nativeId);
  const context={controlledChat:()=>({name:'ck-test',provider:'claude'}),promptReader,toolInputHash,require:name=>require(name.startsWith('./') ? '.' + name : name),Date,console,actionResult:(status,body)=>({status,body}),_pendingCache:new Map(),_chatLifeCache:{t:0},_sessionsCache:{},answered:new Map(),
    buildSessionsFresh:()=>[{...session,chatName:'ck-test'}],pendingFor:()=>{if(lateEpisode)session.needsYou={at:43};return {...boundNative(),promptId:nativeId};},
    chatsMod:{inputScreen:(_name,opts)=>{capturedJoined=opts.joined;if(captureError)throw new Error('capture failed');return finalScreen;},loadChatsStrict:()=>[{name:'ck-test'}],isAlive:()=>true,sendKey:()=>sent++,recordAnswer:()=>Date.now()},
    hermesAdapters:{pendingFor:name=>{
      // #16 captures first and carries the stable post-capture session into pendingTool.
      const before=structuredClone(session);
      const pane=context.chatsMod.inputScreen(name,{joined:true});
      const captured=promptReader.parsePrompt(pane,{strict:true});
      Object.defineProperties(captured,{
        nativePending:{value:promptReader.parsePrompt(pane,{continuations:true})},
        evidenceStable:{value:JSON.stringify(before)===JSON.stringify(session)},
        bindingContext:{value:{session:structuredClone(session)}},
      });
      return captured;
    },pendingTool:(_chat,currentSession,captured)=>{
      checkedFresh=captured.evidenceStable===true && currentSession===captured.bindingContext.session;
      return captured.evidenceStable ? current : null;
    }}};
  context.answeringChats=new Set();vm.createContext(context);vm.runInContext(identity+'function bindPending('+bindBlock+'\nfunction chatApproveAction(name, body, actor) {'+block,context);
  const body={choice:'1',promptId:nativeId,approvalBinding:approvalBinding(original,session),approvalOptions:require('../prompt-reader').parsePrompt(screen,{strict:true}).options};
  context.controlledChat=()=>({name:'ck-test',provider:'codex'});
  const codex=context.chatApproveAction('ck-test',body,{scope:'hermes'});
  assert.equal(codex.status,400);assert.equal(codex.body.error,'approvals are not supported for codex chats');assert.equal(sent,0);assert.equal(checkedFresh,false);
  context.controlledChat=()=>({name:'ck-test',provider:'claude'});
  current={name:'Bash',input:{command:'rm important-file'}};
  const denied=context.chatApproveAction('ck-test',body,{scope:'hermes'});
  assert.equal(denied.status,409);assert.equal(denied.body.error,'prompt changed');assert.equal(sent,0);assert.ok(checkedFresh);
  assert.equal(context.chatApproveAction('ck-test',{choice:'1',promptId:nativeId},{scope:'hermes'}).status,409);
  current={...original,executionCwd:'/outside'};
  assert.equal(context.chatApproveAction('ck-test',body,{scope:'hermes'}).status,409);assert.equal(sent,0);
  current=original;lateEpisode=true;
  assert.equal(context.chatApproveAction('ck-test',body,{scope:'hermes'}).status,409);assert.equal(sent,0);
  lateEpisode=false;session.needsYou={at:42};
  // Native menu id, hook episode, and transcript all lag behind a changed pane.
  for (const changed of [screen.replace('wc -l README.md','rm important-file'),
    screen.replace('1. Yes','1. Yes, allow reading from /outside from this project'),
    screen.replace('2. No','2. No\n      unexpected continuation'), '', 'unrecognized pane']) {
    finalScreen=changed;
    const refusal=context.chatApproveAction('ck-test',body,{scope:'hermes'});
    assert.equal(refusal.status,409);assert.equal(refusal.body.error,'prompt changed');assert.equal(sent,0);
  }
  finalScreen=screen;captureError=true;
  const captureRefusal=context.chatApproveAction('ck-test',body,{scope:'hermes'});
  assert.equal(captureRefusal.status,409);assert.equal(captureRefusal.body.error,'prompt changed');assert.equal(sent,0);
  captureError=false;
  const allowed=context.chatApproveAction('ck-test',body,{scope:'hermes'});assert.equal(allowed.status,200);assert.equal(allowed.body.ok,true);assert.equal(sent,1);assert.equal(capturedJoined,true);
  context.answered.clear();current={name:'Bash',input:{command:'rm important-file'}};
  const ui=context.chatApproveAction('ck-test',{choice:'1',promptId:nativeId},{scope:'ui'});
  assert.equal(ui.status,200);assert.equal(ui.body.ok,true);assert.equal(sent,2);
});
