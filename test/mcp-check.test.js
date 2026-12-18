const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { freePort } = require('./_server-helper.js');
const script = path.join(process.env.CK_REPO_ROOT, 'scripts', 'cockpit-mcp-check');
const token = 'abcd1234'.repeat(8);
const names = ['hosts', 'list', 'status', 'read', 'create', 'say', 'approve', 'wait', 'wrap', 'resume', 'kill', 'approval_status', 'queue', 'events'];

function run(args) {
  return new Promise(resolve => execFile(process.execPath, [script, ...args], { timeout: 20000 }, (error, stdout, stderr) => resolve({ code: error?.code || 0, stdout, stderr })));
}
async function fixture(t, failMethod, toolNames = names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mcp-check-'));
  const file = path.join(dir, 'token'); fs.writeFileSync(file, token, { mode: 0o600 });
  const calls = [];
  const server = http.createServer(async (req, res) => {
    assert.equal(req.url, '/mcp'); assert.equal(req.headers.authorization, `Bearer ${token}`);
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); calls.push(body.method);
    if (body.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    let result = {};
    if (body.method === 'initialize') result = { protocolVersion: '2025-06-18', serverInfo: { name: 'falaq-cockpit' }, capabilities: { tools: {} } };
    if (body.method === 'tools/list') result = { tools: toolNames.map(name => ({ name: `cockpit_${name}`, inputSchema: { additionalProperties: false } })) };
    if (body.method === 'tools/call') result = { content: [{ type: 'text', text: '{"hosts":[]}' }] };
    if (body.method === failMethod) result = { isError: true, content: [{ type: 'text', text: token }] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  const port = await freePort();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  return { url: `http://127.0.0.1:${port}`, file, calls };
}

test('check script uses bearer file and passes health, initialize, strict tools, hosts', async t => {
  const f = await fixture(t); const result = await run([f.url, f.file]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /PASS health \(MCP ping\)/);
  assert.match(result.stdout, /RESULT: PASS\n$/);
  assert.deepEqual(f.calls, ['ping', 'initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.ok(!(result.stdout + result.stderr).includes(token));
});

test('check script accepts /mcp and fails tool errors without printing server content', async t => {
  const f = await fixture(t, 'tools/call'); const result = await run([f.url + '/mcp', f.file]);
  assert.equal(result.code, 1); assert.match(result.stdout, /RESULT: FAIL\n$/);
  assert.ok(!(result.stdout + result.stderr).includes(token));
});

test('check script usage failures end RESULT: FAIL', async () => {
  const result = await run([]); assert.equal(result.code, 1);
  assert.match(result.stdout, /RESULT: FAIL\n$/);
  assert.match(result.stderr, /usage:/);
});

test('check script rejects a pre-5b tool set without cockpit_events', async t => {
  const f = await fixture(t, undefined, names.filter(name => name !== 'events'));
  const result = await run([f.url, f.file]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /tools\/list: unexpected tool set/);
  assert.match(result.stdout, /RESULT: FAIL\n$/);
  assert.ok(!(result.stdout + result.stderr).includes(token));
});
