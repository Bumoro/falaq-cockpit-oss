const {test}=require("node:test");
const assert=require("node:assert/strict");
const http=require("node:http"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createApproverClient}=require("../telegram-service");
test("mini approver client sends dedicated bearer and exact prompt binding to laptop HTTP endpoint",async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ck-tg-peer-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const token="a".repeat(64);fs.writeFileSync(path.join(dir,"approver.token"),token,{mode:0o600});
 const calls=[];const server=http.createServer(async(req,res)=>{let body="";for await(const part of req)body+=part;calls.push({url:req.url,method:req.method,authorization:req.headers.authorization,ui:req.headers["x-cockpit-token"],body:body?JSON.parse(body):null});res.setHeader("content-type","application/json");res.end(JSON.stringify({ok:true}));});await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const client=createApproverClient({stateDir:dir,config:{hostId:"mini",peers:[{alias:"laptop",url:`http://127.0.0.1:${server.address().port}`,approverTokenFile:"approver.token"}]}});
 const ref={host:"laptop",kind:"chat",chat:"ck-demo",promptId:"fresh-prompt",optionKey:"1"};await client(ref);await client(ref,"POST");
 assert.deepEqual(calls.map(x=>[x.method,x.url]),[["GET","/api/chats/ck-demo/pending"],["POST","/api/chats/ck-demo/approve"]]);assert.deepEqual(calls[1].body,{choice:"1",promptId:"fresh-prompt"});assert.equal(calls[0].authorization,`Bearer ${token}`);assert.equal(calls[0].ui,undefined);
 fs.chmodSync(path.join(dir,"approver.token"),0o644);await assert.rejects(client(ref));assert.equal(calls.length,2);
});
