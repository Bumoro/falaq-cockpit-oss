'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const source = fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'src/server.js'), 'utf8');
const block = source.split('// --- Phase 4b: Hermes activity ---')[1].split('// --- end Phase 4b Hermes activity ---')[0];
function helpers(extra = {}) {
  return vm.runInNewContext(block + '\n({hermesAuditCalls, hermesActivity})', { fs, path, Buffer, require, ...extra });
}
test('activity audit reads no more than 256 KB and returns only last 50 Hermes call metadata', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-activity-tail-'));
  try {
    const file = path.join(dir, 'audit.jsonl');
    const row = n => ({ scope: 'hermes', ts: new Date(n).toISOString(), tool: 'cockpit_approve', status: 'ok', ms: n, chat: 'mini:ck-h-test', host: 'mini', basis: 'autonomous', prompt: 'SECRET', output: 'SECRET' });
    fs.writeFileSync(file, JSON.stringify(row(1)) + '\n' + 'x'.repeat(300000) + '\n' + Array.from({length: 60}, (_, i) => JSON.stringify(row(i + 2))).join('\n') + '\n' + JSON.stringify({ ...row(99), scope: 'peer' }) + '\n{bad JSON\n');
    let readBytes = 0;
    const io = Object.create(fs); io.readSync = (...args) => { readBytes += args[3]; return fs.readSync(...args); };
    const result = JSON.parse(JSON.stringify(helpers({fs: io}).hermesAuditCalls(file)));
    assert.equal(readBytes, 256 * 1024); assert.equal(result.length, 50); assert.equal(result[0].ms, 12); assert.equal(result[49].ms, 61);
    assert.deepEqual(Object.keys(result[0]).sort(), ['basis', 'chat', 'host', 'ms', 'status', 'tool', 'ts']);
    assert.ok(!JSON.stringify(result).includes('SECRET'));
    assert.deepEqual(JSON.parse(JSON.stringify(helpers().hermesAuditCalls(path.join(dir, 'missing')))), []);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
});
test('activity shape uses ledger counts, live ownership and metadata-only pending Hermes approvals', () => {
  const rows = [{ name:'ck-h-owned', alive:true }, { name:'ck-h-dead', alive:false }];
  const h = helpers({ STATE_DIR: '/missing', hermesPolicy:{get:()=>({caps:{createsPerDay:10,liveHermesChats:4,weeklyUsageStopPct:85}})},
    chatsMod:{listChats:()=>rows}, buildSessions:()=>[{chatName:'ck-h-owned',state:'idle'}],
    hermesLedger:{todayCreates:()=>3,liveChats:()=>[{host:'mini',chat:'ck-h-owned'},{host:'mini',chat:'ck-h-dead'}]},
    hermesGateway:{activityQueue:()=>[{id:'q1',host:'laptop',status:'pending',age:42,requestedBy:{scope:'hermes',id:'h'}}]},
    countTodayCreates:()=>2, usageMod:{readCache:()=>({})},
    require:()=>({weeklyUsagePct:()=>null}), approvals:{list:()=>[
      {id:'one',status:'pending',requestedBy:{scope:'hermes',id:'h',label:'SECRET'},body:{prompt:'SECRET'}},
      {id:'two',status:'pending',requestedBy:{scope:'peer'}}, {id:'three',status:'approved',requestedBy:{scope:'hermes'}},
    ]},
  });
  const data = JSON.parse(JSON.stringify(h.hermesActivity()));
  assert.equal(data.todayCreates, 3); assert.equal(data.configured,true);
  assert.deepEqual(data.liveChats,[{id:'mini:ck-h-owned',state:'idle'}]);
  assert.deepEqual(data.policy,{autonomous:'readonly',operatorReply:'off',hideOperatorPrompts:true,operatorDevChats:'refuse',createsPerDay:10,liveHermesChats:4,weeklyUsageStopPct:85});
  assert.deepEqual(data.approvals,[{id:'one',status:'pending',requestedBy:{scope:'hermes',id:'h'}}]);
  assert.ok(!JSON.stringify(data).includes('SECRET')); assert.deepEqual(data.queue,[{id:'q1',host:'laptop',status:'pending',age:42,requestedBy:{scope:'hermes',id:'h'}}]);
});

test('auto-restart cap refusal survives audit allowlist and activity projection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-restart-activity-'));
  try {
    const { AuditLog } = require('../security');
    const audit = new AuditLog(dir);
    await audit.appendTool({ actorId:'h', tool:'cockpit_auto_restart', chat:'ck-h-work', status:'error', reason:'Auto-restart refused: live Hermes chat cap reached' });
    const calls = helpers().hermesAuditCalls(path.join(dir, 'audit.jsonl'));
    assert.equal(calls.length, 1); assert.match(calls[0].reason, /live Hermes chat cap/);
    assert.equal(calls[0].status, 'error');
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('activity audit re-parses the tail only when the audit file changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-activity-cache-'));
  try {
    const file = path.join(dir, 'audit.jsonl');
    const row = n => JSON.stringify({ scope: 'hermes', ts: new Date(n).toISOString(), tool: 'cockpit_list', status: 'ok', ms: n }) + '\n';
    fs.writeFileSync(file, row(1) + row(2));
    let reads = 0;
    const io = Object.create(fs); io.readSync = (...args) => { reads++; return fs.readSync(...args); };
    const h = helpers({ fs: io });
    assert.deepEqual(Array.from(h.hermesAuditCalls(file), call => call.ms), [1, 2]);
    assert.equal(reads, 1);
    h.hermesAuditCalls(file).push('caller mutation');
    assert.deepEqual(Array.from(h.hermesAuditCalls(file), call => call.ms), [1, 2]);
    assert.equal(reads, 1, 'an unchanged file is served from the cache');
    fs.appendFileSync(file, row(3));
    assert.deepEqual(Array.from(h.hermesAuditCalls(file), call => call.ms), [1, 2, 3]);
    assert.equal(reads, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
