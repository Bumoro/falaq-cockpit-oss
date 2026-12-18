'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');
function functionSource(html, name) {
 const start = html.indexOf('function ' + name + '(');
 const end = html.indexOf('\n}', start);
 // Card helpers end with their return template on the same line as the brace.
 if (name === 'cardHtml') return html.slice(start, html.indexOf('\nfunction providerKey', start));
 if (name === 'codexAttention') return html.slice(start, html.indexOf('\n', start));
 return html.slice(start, end + 2);
}
for (const file of ['live.html', 'mobile.html']) {
 const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
 test(file + ' discloses full access only for Hermes Codex approvals', () => {
  const nodes = Object.fromEntries(['peerApprovals', 'peerApprovalStatus', 'peerApprovalList'].map(id => [id, {textContent:''}]));
  const ctx = vm.createContext({ document:{getElementById:id=>nodes[id]}, esc:String, peerApprovalEntries:[], peerApprovalBusy:new Set(), peerApprovalMarkup:null, approvalAnchor:null, restoreApprovalAnchor(){}, resolveApprovalAnchor(){}, renderChatList(){} });
  vm.runInContext(functionSource(html, 'renderPeerApprovals'), ctx);
  for (const [provider, owner, requester, expected] of [['codex','hermes','peer',true], ['codex',null,'hermes',true], ['codex','ui','peer',false], ['claude','hermes','hermes',false]]) {
   ctx.rows = [{id:'fixture', status:'pending', requestedBy:{scope:requester}, body:{provider, createdBy:{scope:owner}}}];
   vm.runInContext('renderPeerApprovals(rows)', ctx);
   assert.equal(nodes.peerApprovalList.innerHTML.includes('Full access — no sandbox, no prompts'), expected);
  }
 });
 test(file + ' renders Codex attention guidance without answer buttons locally and on peers', () => {
  const ctx = vm.createContext({ esc:String, cardColor:()=>({hex:'#000'}), stateClass:String, stateLabelHtml:String, colorTag:()=>'', providerName: p => ({claude:"Claude",codex:"Codex",antigravity:"Antigravity"}[p] || p), providerKey:x=>x.provider, agentsOf:()=>[], ago:()=>'', ctxHtml:()=>'', controlledActionsHtml:()=>'', isAnswered:()=>false, pendingKey:()=>'', fleetHosts:[],fleetLocal:()=>false,fleetIsLocal:c=>!c.host,cardAgo:()=>'',shortCwd:String,fleetPeer:()=>({}), fleetApproveDisabled:()=>false, fleetOwned:()=>false, WARN:1 });
  require('./_chat-list.js')(ctx);
  vm.runInContext(['codexAttention', 'cardHtml', 'fleetCardHtml'].map(name=>functionSource(html,name)).join('\n'),ctx);
  ctx.card = {provider:'codex',controlled:true,chat:{name:'test',provider:'codex'},_d:'needs_you',state:'needs_you',pending:{kind:'attention',options:[]}};
  for (const expression of ['cardHtml(card)', 'fleetCardHtml(card)']) {
   const markup = vm.runInContext(expression,ctx);
   assert.match(markup,/Codex needs attention — open the chat/);
   assert.doesNotMatch(markup,/data-action="answer-card"|data-fleet-action="approve"|class="approve"/);
  }
 });
}
