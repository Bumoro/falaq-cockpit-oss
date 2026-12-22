'use strict';
const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const {spawn} = require('child_process');
const {freePort,waitForServer,stopServer} = require('./_server-helper');
const {TokenStore} = require('../security');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ck-activity-server-'));
let proc,base,remote,ui,hermes,peer,cookie;
before(async()=>{
  const port=await freePort(),remotePort=await freePort();base='http://127.0.0.1:'+port;remote='http://127.0.0.1:'+remotePort;
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({update:{check:false,auto:false},notify:{enabled:false},dispatch:{enabled:false}}));
  proc=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env:{...process.env,COCKPIT_DIR:dir,CK_PROJECTS_DIR:path.join(dir,'projects'),CK_TMUX_BIN:'/usr/bin/false',CK_CCUSAGE_CMD:'/usr/bin/false',AGENT_DASHBOARD_PORT:String(port),CK_REMOTE_PORT:String(remotePort),CK_ALLOWED_HOSTS:'activity.test.ts.net'},stdio:'ignore'});
  await waitForServer(base,proc);ui=await(await fetch(base+'/api/token')).text();
  const tokens=new TokenStore(dir);hermes=tokens.mint('hermes','test');peer=tokens.mint('peer','test');
  const response=await fetch(base+'/api/pair/start',{method:'POST',headers:{'x-cockpit-token':ui,'Content-Type':'application/json'},body:'{"label":"Activity test"}'});
  const {code}=await response.json();const paired=await fetch(base+'/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code}),redirect:'manual'});
  cookie=paired.headers.get('set-cookie').split(';')[0];
});
after(async()=>{await stopServer(proc);fs.rmSync(dir,{recursive:true,force:true});});
function get(headers={},isRemote=false){return new Promise((resolve,reject)=>{const req=http.get((isRemote?remote:base)+'/api/hermes/activity',{headers:{...(isRemote?{Host:'activity.test.ts.net'}:{}),...headers}},res=>{let body='';res.on('data',data=>body+=data);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body),headers:res.headers}));});req.on('error',reject);});}
test('activity requires UI authority and never admits scoped bearers, even with a paired cookie',async()=>{
  assert.equal((await get()).status,403);
  for (const isRemote of [false,true]) {
    assert.equal((await get({Cookie:cookie},isRemote)).status,403);
    assert.equal((await get({Cookie:cookie,'x-cockpit-token':'wrong'},isRemote)).status,403);
  }
  assert.equal((await get({},true)).status,401);
  assert.equal((await get({'x-cockpit-token':ui},true)).status,401);
  for(const token of [peer.token,hermes.token])for(const isRemote of [false,true]){
    for(const paired of [false,true])assert.ok([401,403].includes((await get({Authorization:'Bearer '+token,...(paired?{Cookie:cookie}:{})},isRemote)).status));
  }
  for(const [headers,isRemote] of [[{'x-cockpit-token':ui},false],[{Cookie:cookie,'x-cockpit-token':ui},false],[{Cookie:cookie,'x-cockpit-token':ui},true]]){
    const result=await get(headers,isRemote);assert.equal(result.status,200);assert.equal(result.body.configured,false);assert.equal(result.headers['cache-control'],'no-store');
  }
});
test('activity configured shape exposes strict switches and excludes prompt data',async()=>{
  const template=JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT,'hermes-policy.json.template')));
  fs.writeFileSync(path.join(dir,'hermes-policy.json'),JSON.stringify(template),{mode:0o600});
  fs.appendFileSync(path.join(dir,'audit.jsonl'),JSON.stringify({scope:'hermes',ts:new Date().toISOString(),tool:'cockpit_say',status:'ok',ms:1,prompt:'SECRET',output:'SECRET'})+'\n');
  const result=await get({'x-cockpit-token':ui});assert.equal(result.status,200);assert.equal(result.body.configured,true);
  assert.deepEqual(Object.keys(result.body).sort(),['approvals','calls','configured','liveChats','policy','queue','todayCreates','weeklyUsagePct']);
  assert.equal(result.body.policy.autonomous,'readonly');assert.equal(result.body.policy.operatorReply,'off');assert.equal(result.body.policy.hideOperatorPrompts,true);assert.equal(result.body.policy.operatorDevChats,'refuse');
  assert.ok(!JSON.stringify(result.body).includes('SECRET'));assert.equal(result.body.calls.at(-1).tool,'cockpit_say');
});
