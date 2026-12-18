const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMcpHandler, createCallLimiter } = require('../mcp');
const { AuditLog } = require('../security');
const { createTools } = require('../mcp-tools');
const template = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
function fixture(t, limit = 100) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mcp-rate-'));
  const audit = new AuditLog(dir);
  t.after(() => { clearInterval(audit.rateTimer); clearInterval(audit.summaryTimer); fs.rmSync(dir, { recursive: true, force: true }); });
  const policy = { get: () => limit === null ? null : ({ ...template, caps: { ...template.caps, callsPerMinute: limit } }) };
  const tools = createTools({ policy, adapters: { readUsage: () => ({}) } });
  const consumeCall = createCallLimiter({ policy, audit });
  const handler = createMcpHandler({ consumeCall, authenticate: () => ({scope:'hermes', id:'test'}), allowedOrigin: () => true, tools, policy, audit });
  async function request(message, authorized = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(message))]);
    req.headers = { 'content-type': 'application/json', ...(authorized ? { authorization: 'Bearer ' + 'a'.repeat(64) } : {}) }; req.method = 'POST';
    const res = {setHeader(){}, writeHead(status){this.status = status;}, end(body){this.body=body;this.writableEnded=true;}};
    await handler(req,res);
    return { status:res.status, body:res.body ? JSON.parse(res.body) : null };
  }
  return { consumeCall, request, audit, rows: () => fs.readFileSync(audit.file, 'utf8').trim().split('\n').map(JSON.parse) };
}
const call = (name, args = {}, id = 1) => ({jsonrpc:'2.0', ...(id === undefined ? {} : {id}), method:'tools/call', params:{name, arguments:args}});
test('MCP protocol invalid names/schema use -32602; failures/stubs use isError', async t => {
  const f = fixture(t);
  for (const [name,args] of [['nope',{}],['cockpit_list',{extra:1}],['cockpit_status',{}],['cockpit_list',{limit:1.5}],['cockpit_list',[]],['cockpit_list',null]]) {
    const r = (await f.request(call(name,args))).body;
    assert.equal(r.error.code, -32602); assert.equal(r.result, undefined);
  }
  assert.equal((await f.request(call('cockpit_create',{prompt:'x', workspace:'cockpit'}))).body.result.isError,true);
  assert.equal((await f.request(call('cockpit_list'))).body.result.isError,true);
});
test('notifications share rate window; denied notifications and invalid calls aggregate audit', async t => {
  const f = fixture(t,3);
  const notification = {jsonrpc:'2.0',method:'tools/call',params:{name:'cockpit_hosts'}};
  for (let i=0;i<2;i++) assert.equal((await f.request(notification)).status,202);
  assert.ok(!(await f.request(call('cockpit_hosts'))).body.result.isError);
  for (let i=0;i<100;i++) assert.equal((await f.request(notification)).status,202);
  for (let i=0;i<100;i++) assert.equal((await f.request(call('nope',[]))).body.result.content[0].text,'slow down');
  assert.equal(f.rows().length,3);
  await f.audit.flushRateLimited();
  assert.equal(f.rows().length,4); assert.equal(f.rows()[3].count,200); assert.equal(f.rows()[3].kind,'rate_limited');
});
test('denied MCP bearers contribute to existing unauth summary', async t => {
  const f = fixture(t);
  for(let i=0;i<4;i++) assert.equal((await f.request(call('cockpit_hosts'), false)).status,401);
  await f.audit.flushUnauth();
  assert.equal(f.rows()[0].count,4); assert.equal(f.rows()[0].paths['/mcp'],4);
});

test('missing policy preserves protocol errors and still rate-limits invalid calls', async t => {
  const f = fixture(t, null);
  assert.equal((await f.request(call('nope'))).body.error.code, -32602);
  const failed = (await f.request(call('cockpit_hosts'))).body;
  assert.equal(failed.result.isError, true); assert.match(failed.result.content[0].text, /policy not configured/);
  for (let i=0;i<58;i++) assert.equal((await f.request(call('nope'))).body.error.code,-32602);
  assert.equal((await f.request(call('nope'))).body.result.content[0].text,'slow down');
  assert.equal(f.rows().length,60);
});

test('internal restart attempts and HTTP tool calls share one rate window', async t => {
  const f = fixture(t, 2);
  assert.equal(f.consumeCall(), null);
  const first = await f.request(call('cockpit_hosts'));
  assert.equal(first.body.result.isError, undefined);
  const denied = await f.request(call('cockpit_hosts'));
  assert.match(JSON.stringify(denied.body), /slow down/);
  assert.equal(f.consumeCall(), 'slow down');
});
