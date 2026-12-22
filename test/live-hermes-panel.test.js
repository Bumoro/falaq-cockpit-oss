'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'src/live.html'), 'utf8');
const script = html.slice(html.indexOf('let hermesActivityLoading=false;'), html.indexOf('/* --- end Hermes panel (Phase 4b) --- */', html.indexOf('let hermesActivityLoading=false;')));
function harness() {
  const elements = new Map(), listeners = {}, timers = [];
  function node() { return { children:[],hidden:false,_text:'',set textContent(value){this._text=String(value);this.children=[];},get textContent(){return this._text;},appendChild(child){this.children.push(child);},set innerHTML(_){throw Error('HTML sink');} }; }
  const document = {hidden:false,getElementById:id=>{if(!elements.has(id))elements.set(id,node());return elements.get(id);},createElement:node,createTextNode:value=>({textContent:value}),addEventListener:(name,cb)=>{listeners[name]=cb;}};
  const context = vm.createContext({ document, H:()=>({}), fetch:async()=>({ok:true,json:async()=>({configured:false})}), AbortController, setTimeout,clearTimeout,setInterval:(cb,ms)=>timers.push({cb,ms}) });
  vm.runInContext(script, context);
  return {context,document,elements,listeners,timers};
}
test('Hermes panel uses text-only rows, four switches, counts and approval link; hides when unconfigured', () => {
  const h = harness(), attack='<img src=x onerror=alert(1)>';
  h.context.renderHermesActivity({configured:true,policy:{autonomous:'readonly',operatorReply:'off',hideOperatorPrompts:true,operatorDevChats:'refuse',createsPerDay:10,liveHermesChats:4,weeklyUsageStopPct:85},todayCreates:2,weeklyUsagePct:12,liveChats:[{id:attack,state:'idle'}],approvals:[{id:attack,status:'pending'}],calls:[{ts:'now',tool:attack,status:'ok',basis:'autonomous',ms:1}]});
  assert.equal(h.elements.get('hermesPanel').hidden,false);
  assert.match(h.elements.get('hermesPolicy').textContent,/readonly.*off.*hidden.*refuse/);
  assert.match(h.elements.get('hermesCounts').textContent,/2 \/ 10.*1 \/ 4.*12%/);
  assert.equal(h.elements.get('hermesChats').children[0].textContent,attack+' · idle');
  assert.equal(h.elements.get('hermesApprovals').children[0].children[1].href,'#peerApprovals');
  assert.match(h.elements.get('hermesCalls').children[0].textContent,/autonomous/);
  h.context.renderHermesActivity({configured:false});assert.equal(h.elements.get('hermesPanel').hidden,true);
  assert.equal(h.timers[0].ms,10000); assert.match(script,/if\(document.hidden\|\|hermesActivityLoading\)return/);
});
test('Hermes requester is accurately labeled while peer template remains byte-identical', () => {
  const start=html.indexOf('function renderPeerApprovals('),end=html.indexOf('async function loadPeerApprovals()',start);
  const code=html.slice(start,end), elements=new Map();
  const doc={getElementById:id=>{if(!elements.has(id))elements.set(id,{textContent:'',innerHTML:''});return elements.get(id);}};
  const ctx=vm.createContext({document:doc,peerApprovalBusy:new Set(),esc:x=>String(x)});
  vm.runInContext(code,ctx);
  const entry={id:'a',status:'pending',body:{},requestedBy:{scope:'peer',label:'Laptop'}};
  ctx.renderPeerApprovals([entry]);const peer=elements.get('peerApprovalList').innerHTML;
  const oldCode=code.replace("${requester.scope==='hermes'?'Requested by Hermes: ':'Requesting peer: '}",'Requesting peer: ');
  vm.runInContext(oldCode,ctx);ctx.renderPeerApprovals([entry]);assert.equal(elements.get('peerApprovalList').innerHTML,peer);
  vm.runInContext(code,ctx);entry.requestedBy={scope:'hermes',label:'Hermes · test'};ctx.renderPeerApprovals([entry]);
  assert.match(elements.get('peerApprovalList').innerHTML,/Requested by Hermes: Hermes · test/);assert.doesNotMatch(elements.get('peerApprovalList').innerHTML,/Requesting peer/);
});
test('activity polling stops while hidden and suppresses overlapping requests', async () => {
  const h=harness();
  await new Promise(resolve=>setImmediate(resolve));
  let calls=0,complete;
  h.context.fetch=()=>{calls++;return new Promise(resolve=>{complete=resolve;});};
  h.document.hidden=true;await h.context.loadHermesActivity();assert.equal(calls,0);
  h.document.hidden=false;const pending=h.context.loadHermesActivity();
  await h.context.loadHermesActivity();assert.equal(calls,1);
  complete({ok:true,json:async()=>({configured:false})});await pending;
});
