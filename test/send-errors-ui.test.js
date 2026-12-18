'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=process.env.CK_REPO_ROOT||path.join(__dirname,'..');
const helpers=['mobile','live','chat'].map(page=>fs.readFileSync(path.join(root,'src',page+'.html'),'utf8').match(/function errorText\([\s\S]*?\n}/)[0]);
test('all three self-contained pages use the identical errorText helper',()=>{
  assert.equal(helpers[0],helpers[1]);assert.equal(helpers[0],helpers[2]);
});
test('send errors explain recovery, including post-paste refusal and unknown delivery',()=>{
  const ctx=vm.createContext({});vm.runInContext(helpers[0],ctx);
  const text=(code,extra={})=>ctx.errorText(code,{host:'laptop',...extra});
  assert.equal(text('busy'),'The laptop chat is still working.');
  assert.equal(text('draft present'),"There's unsent text in that chat's input box on laptop. Clear it there, then send again.");
  assert.equal(text('busy',{detail:'left in input box'}),text('draft present'));
  assert.equal(text('approval pending'),'That chat is waiting on a question. Answer it first.');
  assert.equal(text('pane unavailable'),"Couldn't read the chat screen.");
  for(const code of ['laptop offline','laptop stale','offline','stale'])assert.equal(text(code),'laptop is offline.');
  assert.equal(text('504'),'Not sure it was delivered. Refresh before retrying.');
  assert.equal(text('peer outcome unknown; refresh before retrying'),text('504'));
  assert.equal(text('pair this device'),'This phone needs to be paired again.');
  assert.match(text('forbidden origin'),/Open Cockpit directly/);
  assert.equal(text('text exceeds 4000 characters; use paste mode'),'Too long; use paste mode.');
  assert.match(text('control characters are not allowed'),/Remove control characters/);
  assert.equal(text('unexpected refusal'),'unexpected refusal');
});
test('chat approval displays the server error and resets the answer for retry',async()=>{
  const html=fs.readFileSync(path.join(root,'src/chat.html'),'utf8');
  const start=html.indexOf('async function answerCard('),end=html.indexOf('\nasync function ',start+1);
  const button={dataset:{chat:'ck-test',key:'1',pkey:'p1',promptId:'p1'},innerHTML:'Yes',textContent:'Yes'};
  const notices=[];
  const ctx=vm.createContext({H:()=>({}),CK_NAME:/^ck-/,answeredPending:new Map(),lastJSON:'',lastPendingJSON:'',
    document:{querySelectorAll:()=>[button]},fetch:async()=>({ok:false,status:409,json:async()=>({error:'approval pending'})}),
    approvalToast:message=>notices.push(message),setTimeout:()=>assert.fail('failure must not schedule success'),tick:()=>{}});
  vm.runInContext(helpers[0]+'\n'+html.slice(start,end),ctx);
  await ctx.answerCard(button);
  assert.deepEqual(notices,['That chat is waiting on a question. Answer it first.']);
  assert.equal(button.disabled,false);assert.equal(ctx.answeredPending.size,0);
});

test('mobile mutation failures use nonblocking readable notices',()=>{
  const html=fs.readFileSync(path.join(root,'src/mobile.html'),'utf8');
  assert.doesNotMatch(html,/\balert\(/);
  assert.match(html,/approvalToast\(errorText\(e.message\)\)/);
});
