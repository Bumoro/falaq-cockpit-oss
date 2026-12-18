const {test}=require("node:test");
const assert=require("node:assert/strict");
const {composeApproval}=require("../telegram-composition");
test("dev composition uses full current record, redacts secrets and marks Hermes Codex full access",()=>{
 const id="11111111-1111-1111-1111-111111111111";
 const record={body:{title:"Fresh title",prompt:"Check password=abcdefgh123456 then continue",provider:"codex",model:"gpt-model",effort:"high",profile:"dev",cwd:"/work/project",createdBy:{scope:"hermes"}}};
 const message=composeApproval({kind:"approval",host:"laptop",approvalId:id},record,{pairHost:"https://laptop.example",workspaces:{project:"/work/project"}});
 assert.match(message.text,/Fresh title/);assert.match(message.text,/Workspace: project/);assert.match(message.text,/Full access — no sandbox, no prompts/);assert.ok(!message.text.includes("abcdefgh123456"));
 assert.equal(message.url,`https://laptop.example/m#approval-${id}`);assert.deepEqual(message.options.map(x=>x.key),["approve","deny"]);
 record.body.title="Updated title";assert.match(composeApproval({kind:"approval",host:"mini",approvalId:id},record).text,/Updated title/);
});
test("permission composition uses command and offered transient labels, excluding persistent options",()=>{
 const record={cwd:"/work/project",pending:{promptId:"p1",toolName:"Bash",commandExact:"git status",readonly:true,options:[{key:"1",label:"Yes"},{key:"2",label:"Always allow"},{key:"3",label:"No"},{key:"4",label:"Allow",persistent:true}]}};
 const message=composeApproval({kind:"chat",host:"mini",chat:"ck-demo"},record,{pairHost:"https://mini.example"});
 assert.match(message.text,/Bash/);assert.match(message.text,/git status/);assert.match(message.text,/Read-only classification: yes/);assert.deepEqual(message.options.map(x=>x.key),["1","3"]);assert.equal(message.url,"https://mini.example/chat?name=ck-demo");
 for(const pairHost of ["http://example.com","https://user:pass@example.com","https://example.com/path"])assert.equal(composeApproval({kind:"chat",chat:"ck-demo"},record,{pairHost}).url,undefined);
});

test('oversized command, structured input and execution prompt require Cockpit review', () => {
 for (const details of [{ commandExact: 'x'.repeat(4100) }, { input: { script: 'x'.repeat(4100) } }, { prompt: 'x'.repeat(4100) }]) {
  const result = composeApproval({kind:'chat',host:'mini',chat:'ck-demo'}, {pending:{...details, options:[{key:'1',label:'Yes'}]}}, {pairHost:'https://mini.example'});
  assert.equal(result.truncated, true); assert.deepEqual(result.options, []);
  assert.match(result.text, /\[truncated — open Cockpit to review\]/); assert.ok(result.text.length <= 3900); assert.ok(result.url);
 }
});
test('combined message overflow suppresses options even when each field fits', () => {
 const result = composeApproval({kind:'chat',host:'mini',chat:'ck-demo'}, {title:'t'.repeat(2000),pending:{commandExact:'x'.repeat(2000),options:[{key:'1',label:'Yes'}]}});
 assert.equal(result.truncated,true);assert.deepEqual(result.options,[]);assert.match(result.text,/truncated — open Cockpit to review/);
});
test('dev prompt is complete beyond 300 characters and oversized prompts require Cockpit review', () => {
 const prompt = 'Review this whole task. '.repeat(35) + 'THE END';
 const complete = composeApproval({kind:'approval',host:'mini',approvalId:'a'},{body:{prompt,workspace:'my-workspace',provider:'claude',model:'my-model'}});
 assert.ok(complete.text.includes(prompt)); assert.equal(complete.truncated,false);assert.equal(complete.options.length,2);
 const result = composeApproval({kind:'approval',host:'mini',approvalId:'a'},{body:{prompt:'x'.repeat(6000),workspace:'my-workspace',provider:'claude',model:'my-model'}});
 assert.match(result.text,/truncated — open Cockpit to review/); assert.match(result.text,/Workspace: my-workspace/); assert.match(result.text,/Provider: claude · Model: my-model/);
 assert.equal(result.truncated,true);assert.deepEqual(result.options,[]);
 const oversized = composeApproval({kind:'approval',host:'mini',approvalId:'a'},{body:{workspace:'w'.repeat(4100)}});
 assert.equal(oversized.truncated,true);assert.deepEqual(oversized.options,[]);
});
test('upstream sanitized truncation and incomplete evidence require explicit review', () => {
 for (const extra of [{commandExact:'[…truncated]…tail'}, {input:{content:'[…truncated]…tail'}}, {truncated:true}]) {
  const result=composeApproval({kind:'chat',host:'mini',chat:'ck-demo'},{pending:{...extra,options:[{key:'1',label:'Yes'}]}});
  assert.equal(result.truncated,true);assert.deepEqual(result.options,[]);assert.match(result.text,/truncated — open Cockpit to review/);
 }
});
