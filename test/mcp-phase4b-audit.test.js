'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { AuditLog } = require('../security');
const { createMcpHandler } = require('../mcp');

test('extended tool names and approval basis/key have bounded audit metadata', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-4b-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audit = new AuditLog(dir);
  await audit.appendTool({ tool: 'cockpit_extension', status: 'ok', basis: 'operator_reply', choice: 'PRIVATE LABEL' });
  await audit.appendTool({ tool: 'cockpit_approve', status: 'ok', basis: 'autonomous', choice: '1' });
  await audit.appendTool({ tool: 'cockpit_approve', status: 'error', basis: 'PRIVATE BASIS', choice: 'PRIVATE LABEL' });
  await audit.appendTool({ tool: 'cockpit_' + 'x'.repeat(41), status: 'invalid' });
  const rows = fs.readFileSync(audit.file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].tool, 'cockpit_extension'); assert.equal(rows[0].basis, undefined);
  assert.equal(rows[1].basis, 'autonomous'); assert.equal(rows[1].choice, '1');
  assert.equal(rows[2].basis, undefined); assert.equal(rows[2].choice, undefined);
  assert.equal(rows[3].tool, 'unknown'); assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});

test('transport normalizes unregistered names and passes authenticated actor to extensions', async () => {
  const rows = [], actor = { scope: 'hermes', id: 'actor-1', label: 'Test' };
  const tools = {
    has: name => name === 'cockpit_extension',
    validate: name => name === 'cockpit_extension',
    call: async (name, args, ctx) => { assert.equal(ctx.actorId, actor.id); assert.deepEqual(ctx.actor, actor); return { content: [{ type: 'text', text: 'ok' }] }; },
  };
  const handle = createMcpHandler({ authenticate: () => actor, allowedOrigin: () => true, tools,
    policy: { get: () => ({ caps: { callsPerMinute: 60 } }) },
    audit: { appendTool: row => rows.push(row), rateLimited() {} },
  });
  async function invoke(name) {
    const req = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }))]);
    req.method = 'POST'; req.headers = { 'content-type': 'application/json', authorization: 'Bearer ' + 'a'.repeat(64) };
    const res = { setHeader() {}, writeHead() {}, end(body) { this.body = JSON.parse(body); } };
    await handle(req, res); return res.body;
  }
  assert.equal((await invoke('cockpit_unregistered')).error.code, -32602);
  assert.equal(rows[0].tool, 'unknown');
  assert.equal((await invoke('cockpit_extension')).result.content[0].text, 'ok');
  assert.equal(rows[1].tool, 'cockpit_extension');
});
