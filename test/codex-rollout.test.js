'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const rollout=require('../codex-rollout');
const event=(type,extra={})=>({timestamp:'2026-10-11T10:00:00.000Z',type:'event_msg',payload:{type,...extra}});
function setup(t,records=[]) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codex-reader-')); const previous=process.env.CK_CODEX_DIR;process.env.CK_CODEX_DIR=root;
 const dir=path.join(root,'sessions/2026/10/11');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'rollout-test.jsonl');
 fs.writeFileSync(file,records.map(JSON.stringify).join('\n')+(records.length?'\n':''));rollout.clearCache();
 t.after(()=>{rollout.clearCache();if(previous===undefined)delete process.env.CK_CODEX_DIR;else process.env.CK_CODEX_DIR=previous;fs.rmSync(root,{recursive:true,force:true});});
 return {root,file,append:e=>fs.appendFileSync(file,JSON.stringify(e)+'\n'),read:opts=>rollout.readRollout(file,opts)};
}
test('rollout explicit matching turns move running to idle; tmux disappearance ends the chat',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'})]);assert.equal(f.read().state,'running');
 f.append(event('task_complete',{turn_id:'other'}));assert.equal(f.read().state,'running');
 f.append(event('task_complete',{turn_id:'a'}));assert.equal(f.read().state,'idle');
 f.append(event('task_started',{turn_id:'b'}));assert.equal(f.read().state,'running');
 assert.equal(f.read({alive:false}).state,'ended');
});
test('real 0.153.4 redacted fixtures retain completed state without exposing reasoning or tool output',t=>{
 const f=setup(t);
 for(const name of ['rollout-real-1.jsonl','rollout-real-2.jsonl']) {
  rollout.clearCache();const data=fs.readFileSync(path.join(__dirname,'fixtures/codex-rollout',name),'utf8');fs.writeFileSync(f.file,data);
  const parsed=f.read();assert.equal(parsed.state,'idle',name);assert.ok(parsed.turns.length>0,name);
  const records=data.trim().split('\n').map(JSON.parse);const hidden=records.filter(e=>e.payload?.type==='reasoning'||/call_output$/.test(e.payload?.type||''));
  for(const e of hidden) for(const field of ['encrypted_content','output']) if(typeof e.payload[field]==='string')assert.ok(!JSON.stringify(parsed.turns).includes(e.payload[field]),field);
 }
});
test('user echo and assistant forms dedupe; summaries never include reasoning or full outputs',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),event('user_message',{message:'hello'}),
 {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'finished'}]}},event('agent_message',{message:'finished'}),
 {type:'response_item',payload:{type:'reasoning',summary:[{text:'PRIVATE REASONING'}]}},
 {type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'tool',arguments:JSON.stringify({cmd:'echo '+ 'x'.repeat(180)})}},
 {type:'response_item',payload:{type:'function_call_output',call_id:'tool',output:'SECRET FULL OUTPUT'}},event('task_complete',{turn_id:'a'})]);
 const read=f.read(),texts=read.turns.flatMap(t=>t.blocks.map(b=>b.text));assert.equal(texts.filter(x=>x==='finished').length,1);assert.ok(texts.includes('hello'));
 assert.ok(texts.some(x=>x.startsWith('ran: echo ')));assert.ok(texts.find(x=>x.startsWith('ran: ')).length<=125);assert.doesNotMatch(JSON.stringify(read.turns),/PRIVATE REASONING|SECRET FULL OUTPUT/);
});
test('partial lines, unknown records and malformed records fail closed until a new completed turn',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),event('task_complete',{turn_id:'a'})]);assert.equal(f.read().state,'idle');
 fs.appendFileSync(f.file,'{"type":"event_msg","payload":{"type":"task_started","turn_id":"b"');assert.equal(f.read().state,'running');
 fs.appendFileSync(f.file,'}}\n');assert.equal(f.read().state,'running');f.append(event('task_complete',{turn_id:'b'}));assert.equal(f.read().state,'idle');
 for(const row of ['{broken\n',JSON.stringify({type:'future_record',payload:{}})+'\n',JSON.stringify(event('future_event'))+'\n']) {
  fs.appendFileSync(f.file,row);assert.equal(f.read().state,'running');f.append(event('task_started',{turn_id:'recovery'}));f.append(event('task_complete',{turn_id:'recovery'}));assert.equal(f.read().state,'idle');
 }
});
test('five megabyte rollout reads only appended bytes after the initial scan',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'})]);const line=JSON.stringify(event('token_count',{padding:'x'.repeat(1024)}))+'\n';fs.appendFileSync(f.file,line.repeat(Math.ceil(5*1024*1024/line.length)));f.append(event('task_complete',{turn_id:'a'}));
 const first=f.read();assert.equal(first.state,'idle');assert.ok(first.bytesRead>=5*1024*1024);
 assert.equal(f.read().bytesRead,0);const extra=JSON.stringify(event('task_started',{turn_id:'b'}))+'\n';fs.appendFileSync(f.file,extra);const next=f.read();assert.equal(next.state,'running');assert.equal(next.bytesRead,Buffer.byteLength(extra));
});
test('rollout jail rejects outside paths, names and symlink escapes',t=>{
 const f=setup(t);assert.ok(rollout.resolveInJail(f.file));const outside=path.join(f.root,'rollout-outside.jsonl');fs.writeFileSync(outside,'');
 assert.equal(rollout.resolveInJail(outside),null);const link=path.join(path.dirname(f.file),'rollout-link.jsonl');fs.symlinkSync(outside,link);assert.equal(rollout.resolveInJail(link),null);
 assert.equal(rollout.resolveInJail(path.join(path.dirname(f.file),'unrelated.jsonl')),null);
});

test('oversize complete and partial lines stay bounded and require a fresh completed turn',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),event('task_complete',{turn_id:'a'})]);assert.equal(f.read().state,'idle');
 fs.appendFileSync(f.file,'x'.repeat(2*1024*1024));assert.equal(f.read().state,'running');
 fs.appendFileSync(f.file,'\n');assert.equal(f.read().state,'running');f.append(event('task_started',{turn_id:'b'}));f.append(event('task_complete',{turn_id:'b'}));assert.equal(f.read().state,'idle');
});
test('completion output belongs only to its own turn',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),event('agent_message',{message:'first answer'}),event('task_complete',{turn_id:'a'}),event('task_started',{turn_id:'b'}),event('task_complete',{turn_id:'b'})]);
 assert.deepEqual(f.read().completions.map(c=>c.lastAssistant),['first answer','']);
});
test('tool summary sanitizes a token before clipping the command',t=>{
 const secret='ghp_'+ 'A'.repeat(90),f=setup(t,[event('task_started',{turn_id:'a'}),{type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'secret',arguments:JSON.stringify({cmd:'echo '+ ' '.repeat(75)+secret})}}]);
 const text=JSON.stringify(f.read().turns);assert.doesNotMatch(text,/ghp_|AAAAAAAA/);assert.match(text,/redacted/);
});
test('run directory correlation refuses multiple matching real rollout metadata',t=>{
 const f=setup(t),cwd=path.join(f.root,'run-unique'),meta={type:'session_meta',payload:{id:'one',cwd}};fs.writeFileSync(f.file,JSON.stringify(meta)+'\n');
 const chat={provider:'codex',cwd};assert.equal(rollout.correlatedRollout(chat),f.file);
 fs.writeFileSync(path.join(path.dirname(f.file),'rollout-second.jsonl'),JSON.stringify({...meta,payload:{id:'two',cwd}})+'\n');
 rollout.clearCache();
 assert.equal(rollout.correlatedRollout(chat),null);
});


test('real multi-agent rollouts finish with exact counts and only public assistant text',t=>{
 const f=setup(t);
 for(const [name,count,lastAssistant] of [
  ['rollout-real-multi-agent-1.jsonl',1,'sanitized-text-1-965'],
  ['rollout-real-multi-agent-2.jsonl',2,'sanitized-text-2-843']
 ]) {
  rollout.clearCache();fs.copyFileSync(path.join(__dirname,'fixtures/codex-rollout',name),f.file);
  const parsed=f.read();assert.equal(parsed.state,'idle',name);assert.equal(parsed.finishedPromptCount,count,name);
  assert.equal(parsed.completions.length,count,name);assert.equal(parsed.lastAssistant,lastAssistant,name);
  assert.equal(parsed.completions.at(-1).lastAssistant,lastAssistant,name);
  assert.doesNotMatch(JSON.stringify(parsed),/PRIVATE_AGENT_MESSAGE_REMOVED|PRIVATE_REASONING_REMOVED|PRIVATE_OUTPUT_REMOVED|PRIVATE_ENCRYPTED_CONTENT_REMOVED/);
 }
});
test('matching task completion resolves in-turn uncertainty but trailing unknown records remain running',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),{type:'future_record'},event('future_event'),
  {type:'response_item',payload:{type:'future_item'}}]);assert.equal(f.read().state,'running');
 f.append(event('task_complete',{turn_id:'other'}));assert.equal(f.read().state,'running');assert.equal(f.read().finishedPromptCount,0);
 f.append(event('agent_message',{message:'public answer'}));f.append(event('task_complete',{turn_id:'a'}));
 assert.equal(f.read().state,'idle');assert.equal(f.read().finishedPromptCount,1);assert.equal(f.read().lastAssistant,'public answer');
 f.append({type:'future_trailing_record'});assert.equal(f.read().state,'running');
 f.append(event('task_complete',{turn_id:'a'}));assert.equal(f.read().state,'running');assert.equal(f.read().finishedPromptCount,1);
});
test('known coordination metadata stays idle and response agent messages never become answers',t=>{
 const f=setup(t,[event('task_started',{turn_id:'a'}),event('agent_message',{message:'public answer'}),event('task_complete',{turn_id:'a'}),
 {type:'inter_agent_communication_metadata',payload:{message:'PRIVATE COORDINATION'}},
 {type:'response_item',payload:{type:'agent_message',message:'PRIVATE AGENT MESSAGE'}},
 {type:'world_state',payload:{text:'PRIVATE WORLD STATE'}},{type:'token_usage_record',payload:{}},event('thread_settings_applied')]);
 const parsed=f.read();assert.equal(parsed.state,'idle');assert.equal(parsed.lastAssistant,'public answer');assert.doesNotMatch(JSON.stringify(parsed),/PRIVATE/);
});
test('sessions root accepts arbitrary direct directories as well as Codex home directories',t=>{
 const f=setup(t);assert.equal(rollout.sessionsRoot(),path.join(f.root,'sessions'));
 process.env.CK_CODEX_DIR=path.dirname(f.file);assert.equal(rollout.sessionsRoot(),path.dirname(f.file));assert.equal(rollout.resolveInJail(f.file),fs.realpathSync(f.file));
 f.append(event('task_started',{turn_id:'a'}));f.append(event('task_complete',{turn_id:'a'}));assert.equal(f.read().state,'idle');
});

test('Codex completed user items count once per turn without collecting injected context', t => {
 const item=event('item_completed',{item:{type:'UserMessage',content:[
  {type:'text',text:'first'},{type:'image',url:'private'},{type:'text',text:'second'}
 ]}});
 const f=setup(t,[event('task_started'),{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'context'}]}},item]);
 assert.equal(f.read().promptCount,1);
 assert.equal(f.read().lastPrompt,'first\nsecond');
 assert.equal(f.read().lastPromptAt,Date.parse(item.timestamp));
 f.append(event('user_message',{message:'first\nsecond'}));
 f.append(event('task_complete'));
 assert.equal(f.read().turns.length,1);
 assert.equal(f.read().state,'idle');
 f.append(event('task_started'));
 f.append(item);
 assert.equal(f.read().promptCount,2);
 assert.deepEqual(require('../codex').readInsights(f.file).prompts,['first second']);
});
