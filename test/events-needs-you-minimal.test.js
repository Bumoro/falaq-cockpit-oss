'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HermesEvents, validateNotify, DEFAULT_NOTIFY } = require('../events-hermes');
const { promptId } = require('../prompt-reader');
function fixture(t, options = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-minimal-'));
  t.after(() => fs.rmSync(stateDir, { force: true, recursive: true }));
  return new HermesEvents({ stateDir, host: 'mini', policy: { quietHours: null }, ...options });
}
test('notify validates every field and unknown keys', () => {
  assert.deepEqual(validateNotify(), DEFAULT_NOTIFY);
  for (const bad of [null, [], {unknown:1}, {chats:'bad'}, {needsYou:'bad'}, {maxPerHour:-1}, {maxPerHour:1.5}, {urgentPerHour:0}, {mode:'bad'}, {quietHours:{}}, {quietHours:{tz:'bad',from:'00:00',to:'01:00'}}, {quietHours:{tz:'UTC',from:'24:00',to:'01:00'}}]) assert.throws(() => validateNotify(bad));
});
test('needs-you drops command-bearing title and shortens every unsafe label delimiter without changing hash', t => {
  const e = fixture(t);
  const pending = { title: 'Run `npm test` in /Users/alex/x.js?', options: ['`', '/', '~', '\\', '\n', '"'].map((x,i) => ({key:String(i+1),label:'Yes '+x+'npm test /Users/alex/x.js'})) };
  const event = e.emit('chat.needs_you', {owner:'hermes',chat:'ck-h-one', data:{pending,notificationType:'permission_prompt'}});
  assert.equal(event.data.pending.promptId, promptId(pending));
  assert.equal(event.data.pending.kind, 'permission');
  assert.ok(event.data.pending.options.every(o => o.label === 'Yes…'));
  for (const forbidden of ['npm test','/Users','x.js']) assert.ok(!JSON.stringify(event).includes(forbidden));
});
test('registry ownership overrides deceptive names, privacy switch and peer-source mode', t => {
  for (const name of ['ck-personal','ck-h-deceptive']) {
    const e = fixture(t); e.observe([]);
    const chat = {name,createdBy:{scope:'ui'}};
    const session = {sessionId:name,chatName:name,state:'needs_you',purposeTitle:'six private words that must never escape',needsYou:{notification_type:'permission_prompt',at:1}};
    e.observe([session],[chat]);
    const event = e.read().events[0];
    assert.equal(event.owner,'other'); assert.equal(event.data.title,name);
    assert.ok(!JSON.stringify(event).includes(session.purposeTitle));
    e.observe([{...session,state:'ended'}],[chat]); assert.equal(e.latestSeq(),2);
    assert.equal(e.read().events[1].type,'chat.cleared');
    const visible = fixture(t,{hideOperatorPrompts:false}); visible.observe([]); visible.observe([session],[chat]);
    assert.equal(visible.read().events[0].data.title,session.purposeTitle);
    const quiet = fixture(t,{policy:{quietHours:{tz:'UTC',from:'00:00',to:'23:59'}},now:()=>Date.parse('2026-10-04T12:00Z')}); quiet.observe([]); quiet.observe([session],[chat]); assert.equal(quiet.latestSeq(),0);
  }
  const e = fixture(t,{policy:{mode:'peer-source',chats:'none',maxPerHour:0,urgentPerHour:1}}); e.observe([]);
  e.observe([{sessionId:'one',chatName:'ck-peer',state:'ended',title:'Peer title'}],[{name:'ck-peer',createdBy:{scope:'peer'}}]);
  assert.equal(e.read().events[0].owner,'other');
  assert.equal(e.read().events[0].data.title,'ck-peer');
  fs.writeFileSync(path.join(e.stateDir,'config.json'), JSON.stringify({peerPolicy:{},hermesEvents:{mode:'local'}}));
  assert.equal(e.emit('chat.ended',{owner:'hermes',chat:'ck-h-other'}),null);
});
test('urgent host budget releases immediately when oldest ages out, independent of digest window', t => {
  let now = 100000000;
  const e = fixture(t,{now:()=>now,policy:{quietHours:null,maxPerHour:20,urgentPerHour:20}});
  for(let i=0;i<20;i++) e.emit('chat.ended',{owner:'hermes',chat:'ck-h-one'});
  for(let i=0;i<20;i++) e.emit('approval.pending',{data:{id:String(i)}});
  assert.equal(e.latestSeq(),40);
  now += 1000; e.emit('approval.pending',{data:{id:'buffered'}});
  assert.equal(e.state.buffer.length,1);
  e.state.lastDigestAt = now;
  now += 3599000;
  assert.equal(e.flush().data.id,'buffered');
  assert.equal(e.state.buffer.length,0);
});
test('injected server config wins mode selection and survives journal recovery', t => {
  let now=100000;
  const e=fixture(t,{now:()=>now,config:{peerPolicy:{},hermesEvents:{mode:'peer-source'}},policy:{chats:'none',maxPerHour:0}});
  const append=e._append.bind(e); e._append=()=>{throw new Error('disk');};
  assert.throws(()=>e.emit('chat.ended',{owner:'hermes',chat:'ck-any'}),/disk/);
  e._append=append; now+=2000;
  e.flush();
  assert.equal(e.latestSeq(),1);
  assert.ok(e.emit('chat.ended',{owner:'hermes',chat:'ck-any'}));
});
