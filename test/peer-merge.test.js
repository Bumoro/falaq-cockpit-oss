'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {HermesEvents} = require('../events-hermes');
function fixture(t, extra = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(),'ck-merge-'));
  t.after(()=>fs.rmSync(stateDir,{force:true,recursive:true}));
  const options = {stateDir,host:'mini',policy:{quietHours:null,chats:'all'},peerOrigins:{laptop:'https://laptop.example'},...extra};
  return {options,e:new HermesEvents(options)};
}
const event = (seq, data = {}, extra = {}) => ({seq,type:'chat.needs_you',chat:'ck-h-private',owner:'other',data:{title:'private prompt text',pending:{promptId:'0123456789abcdef',kind:'permission',title:'/private',options:[{key:'1',label:'Yes /private/file'}]},...data},...extra});
test('merge minimizes, reclips, preserves hashes, expands nested legacy digests and validates URL origin', t => {
  const {e} = fixture(t,{hideOperatorPrompts:false});
  const id = '11111111-1111-1111-1111-111111111111';
  e.mergePeer('laptop',{epoch:'epoch-1',cursor:4,events:[event(1), {seq:2,type:'digest',data:{events:[{type:'digest',data:{events:[event(0)]}}]}},event(3,{id,prompt:'a\nb',url:'https://evil.example/m#approval-'+id},{type:'approval.pending'}),event(4,{id,prompt:'ok',url:'https://laptop.example/m#approval-'+id},{type:'approval.pending'})]});
  const rows = e.read().events;
  assert.equal(rows.length,4);
  assert.equal(rows[0].data.title,'ck-h-private');
  assert.equal(rows[1].data.title,'ck-h-private');
  assert.equal(rows[0].data.pending.promptId,'0123456789abcdef');
  assert.equal(rows[0].data.pending.options[0].label,'Yes…');
  assert.equal(rows[0].data.pending.title,undefined);
  assert.equal(rows[2].data.url,undefined);
  assert.equal(rows[3].data.url,'https://laptop.example/m#approval-'+id);
  assert.deepEqual(rows[1].origin,{epoch:'epoch-1',seq:2});
  assert.ok(rows.every(row=>row.host==='laptop'));
  e.mergePeer('laptop',{epoch:'epoch-1',cursor:4,events:[event(1)]});
  assert.equal(e.latestSeq(),4);
});
test('journal atomically recovers merged append and cursor after append-before-state crash', t => {
  const {e,options} = fixture(t);
  const append = e._append.bind(e);
  e._append = record => {append(record); throw new Error('crash after append');};
  const batch = {epoch:'epoch-1',cursor:1,events:[event(1)]};
  assert.throws(()=>e.mergePeer('laptop',batch),/crash/);
  const recovered = new HermesEvents(options);
  recovered.mergePeer('laptop',batch);
  assert.equal(recovered.latestSeq(),1);
  assert.deepEqual(recovered.state.peerCursors.laptop,{epoch:'epoch-1',seq:1});
});
test('peer urgency is bounded per host and gap notices do not replay', t => {
  const {e} = fixture(t,{policy:{quietHours:null,maxPerHour:0,urgentPerHour:20}});
  e.mergePeer('laptop',{epoch:'epoch-1',cursor:21,events:Array.from({length:21},(_,i)=>event(i+1,{id:String(i)},{type:'approval.pending'}))});
  assert.equal(e.latestSeq(),20);
  assert.equal(e.state.buffer.length,1);
  assert.ok(e.emit('approval.pending',{data:{id:'mini'}}));
  const {e:gapEvents} = fixture(t);
  gapEvents.mergePeer('laptop',{epoch:'one',cursor:1,events:[event(1)]});
  const batch = {epoch:'two',cursor:0,events:[],gap:{reason:'epoch_changed'}};
  gapEvents.mergePeer('laptop',batch); gapEvents.mergePeer('laptop',batch);
  assert.equal(gapEvents.read().events.filter(row=>row.type==='peer.online').length,1);
});
test('malicious nested digest expansion shares its per-record budget and cannot partially advance cursor', t => {
  const {e} = fixture(t);
  const nested = {seq:1,type:'digest',data:{events:Array.from({length:3},()=>({type:'digest',data:{events:Array.from({length:200},()=>event(0))}}))}};
  assert.throws(()=>e.mergePeer('laptop',{epoch:'one',cursor:1,events:[nested]}),/expansion limit/);
  assert.equal(e.latestSeq(),0);
  assert.equal(e.state.peerCursors.laptop,undefined);
  assert.deepEqual(e.read().events,[]);
});
test('missing approval URL is omitted, peer approval prompt is hidden, invalid stored promptId is not recomputed', t => {
  const {e}=fixture(t);
  const rows=e.mergePeer('laptop',{epoch:'one',cursor:2,events:[event(1,{id:'a',prompt:'first\rprivate'},{type:'approval.pending'}),event(2,{pending:{promptId:'invalid',title:'Will hash?',options:[{key:'1',label:'Yes'}]}})]});
  assert.equal(rows[0].data.prompt,'Dev approval requested');
  assert.equal(Object.hasOwn(rows[0].data,'url'),false);
  assert.equal(rows[1].data.pending.promptId,null);
});

test('peer approval minimization follows the mini privacy switch even for legacy targets', t => {
  let hide = true;
  const {e}=fixture(t,{hideOperatorPrompts:()=>hide});
  const approval=seq=>({seq,type:'approval.pending',data:{id:'a',prompt:'Alex private prompt\rsecond line'}});
  assert.equal(e.mergePeer('laptop',{epoch:'one',cursor:1,events:[approval(1)]})[0].data.prompt,'Dev approval requested');
  hide=false;
  assert.equal(e.mergePeer('laptop',{epoch:'one',cursor:2,events:[approval(2)]})[0].data.prompt,'Alex private prompt');
});

test('two full legacy digests expand independently and atomically advance the page cursor', t => {
  const {e}=fixture(t,{policy:{quietHours:null,chats:'all',maxPerHour:1000}});
  const nested=()=>({type:'chat.finished',chat:'ck-work',owner:'other',data:{title:'private title',output:'done'}});
  const digests=[1,2].map(seq=>({seq,type:'digest',data:{events:Array.from({length:50},nested),overflowEvents:Array.from({length:200},nested)}}));
  const rows=e.mergePeer('laptop',{epoch:'one',cursor:2,events:digests});
  assert.equal(rows.length,500);
  assert.equal(e.latestSeq(),500);
  assert.deepEqual(e.state.peerCursors.laptop,{epoch:'one',seq:2});
  assert.ok(rows.every(row=>row.data.title==='ck-work'));
  assert.equal(rows.filter(row=>row.origin.seq===1).length,250);
  assert.equal(rows.filter(row=>row.origin.seq===2).length,250);
});
test('peer merge rejects a page above the route 50-record bound before mutation', t => {
  const {e}=fixture(t);
  assert.throws(()=>e.mergePeer('laptop',{epoch:'one',cursor:51,events:Array.from({length:51},(_,i)=>event(i+1))}),/invalid peer batch/);
  assert.equal(e.latestSeq(),0);
  assert.equal(e.state.peerCursors.laptop,undefined);
  assert.equal(e.failed,undefined);
});
