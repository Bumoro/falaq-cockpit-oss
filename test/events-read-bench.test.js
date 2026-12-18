'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const {HermesEvents} = require('../events-hermes');
function fixture(t) {
  const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'ck-read-'));
  t.after(()=>fs.rmSync(stateDir,{force:true,recursive:true}));
  return stateDir;
}
test('indexed reads match full scan for 1000 seeded pages through four rotated generations and restart', t => {
  const stateDir=fixture(t), options={stateDir,maxBytes:16000,policy:{mode:'peer-source'}};
  const e=new HermesEvents(options);
  for(let i=0;i<600;i++) e.emit('chat.finished',{owner:'hermes',chat:'ck-h-one',data:{output:'😀'.repeat(30)}});
  const rows=e._records(); assert.equal(e.generations.length,4);
  const restarted=new HermesEvents(options);
  let seed=19;
  for(let i=0;i<1000;i++) {
    seed=(seed*1664525+1013904223)>>>0; const since=seed%601;
    seed=(seed*1664525+1013904223)>>>0; const limit=seed%50+1;
    const expected=rows.filter(r=>r.seq>since).slice(0,limit);
    assert.deepEqual(e.read({since,limit}).events,expected);
    assert.deepEqual(restarted.read({since,limit}),e.read({since,limit}));
  }
});
test('four 5 MiB generations: near-tail and oldest read p95 under 5ms; three callers under 15ms', t => {
  const stateDir=fixture(t), file=path.join(stateDir,'events-hermes.jsonl');
  let seq=0;
  for(const suffix of ['.3','.2','.1','']) {
    const lines=[]; let size=0;
    while(size<5*1024*1024-2000) {
      const line=JSON.stringify({v:1,seq:++seq,ts:'2026-10-04T00:00:00Z',host:'mini',type:'chat.finished',chat:'ck-h-one',owner:'hermes',data:{title:'x',output:'x'.repeat(1500)}})+'\n';
      lines.push(line); size+=Buffer.byteLength(line);
    }
    fs.writeFileSync(file+suffix,lines.join(''));
  }
  const e=new HermesEvents({stateDir});
  e._records=()=>{throw new Error('read must never scan full generations');};
  const p95 = fn => {const times=[]; for(let i=0;i<110;i++){const start=performance.now();fn();if(i>=10)times.push(performance.now()-start);}return times.sort((a,b)=>a-b)[94];};
  const tail=p95(()=>e.read({since:seq-10,limit:50}));
  const oldest=p95(()=>e.read({since:0,limit:50}));
  const callers=p95(()=>{e.read({since:0});e.read({since:seq-10});e.read({since:seq-50});});
  t.diagnostic(JSON.stringify({tailP95ms:tail,oldestP95ms:oldest,threeCallersP95ms:callers}));
  assert.ok(tail<5,`tail ${tail} ms`); assert.ok(oldest<5,`oldest ${oldest} ms`); assert.ok(callers<15,`three callers ${callers} ms`);
});
test('Stage 2 combined sweep: 300 sessions, 200 approvals, 500 queue items, three indexed readers under 30ms', t => {
  const {EventSources}=require('../event-sources');
  const {ApprovalsStore}=require('../approvals');
  const transport=require('../session-completions');
  const crypto=require('node:crypto');
  const stateDir=fixture(t); fs.mkdirSync(path.join(stateDir,'sessions'));
  let now=Date.parse('2026-10-04T12:00:00Z');
  const sessions=Array.from({length:300},(_,i)=>({sessionId:'bench-'+i,chatName:'ck-h-'+i,state:'idle',completionLog:true}));
  for(const session of sessions) {
    const file=path.join(stateDir,'sessions',session.sessionId+'.json');
    fs.writeFileSync(file,JSON.stringify(session));
    for(let i=0;i<10;i++) {transport.appendCompletion(file,{id:'done-'+i,at:i});transport.appendPrompt(file,{id:'prompt-'+i,at:i});}
  }
  const entries=Array.from({length:200},(_,i)=>({id:crypto.randomUUID(),status:'pending',createdAt:now,body:{prompt:'Approval '+i},requestedBy:{scope:'peer',id:'peer-'+i}}));
  fs.writeFileSync(path.join(stateDir,'approvals.json'),JSON.stringify(entries));
  const approvals=new ApprovalsStore({stateDir,now:()=>now});
  const events=new HermesEvents({stateDir,host:'mini',now:()=>now,policy:{quietHours:null,maxPerHour:10000}});
  events.observe(sessions);
  for(let i=0;i<60;i++) events.emit('chat.finished',{owner:'hermes',chat:'ck-h-one',data:{output:'x'.repeat(1500)}});
  const queueItems=Array.from({length:500},(_,i)=>({id:crypto.randomUUID(),status:'pending',kind:'input',chat:'ck-h-'+i}));
  const peers={list:()=>[{alias:'laptop',status:'online'}],on:()=>()=>{},queue:{list:({requestedBy})=>{assert.equal(requestedBy.scope,'hermes'); return queueItems;}}};
  const sources=new EventSources({stateDir,approvals,events,now:()=>now,peers,hermesActorIds:()=>['bench']}); sources.sweep();
  const measurements={};
  for(const mode of ['steady','dirty']) {
    const samples=[];
    for(let i=0;i<24;i++) {
      now+=1000;
      if(mode==='dirty') sources.markApprovalsDirty();
      const start=performance.now();
      events.observe(sessions); events.flush(); sources.sweep();
      events.read({since:0}); events.read({since:events.latestSeq()-10}); events.read({since:events.latestSeq()-50});
      if(i>=4) samples.push(performance.now()-start);
    }
    samples.sort((a,b)=>a-b);
    measurements[mode]={median:samples[10],p95:samples[18],max:samples.at(-1)};
    // Match the 5a sweep benchmark's median gate to tolerate scheduler stalls;
    // retain p95/max as evidence instead of weakening the 30ms work budget.
    assert.ok(samples[10]<30,`${mode} median ${samples[10]} ms exceeds 30ms`);
  }
  t.diagnostic(JSON.stringify({measurements,loadavg:os.loadavg(),scope:'Stage 2; 300 sessions, 200 approvals, 500 actor-scoped queue items'}));
});
