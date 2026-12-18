const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AuditLog } = require('../security.js');

test('tool audit has only approved metadata, private mode, and no prompt', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mcp-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audit = new AuditLog(dir, { now: () => Date.parse('2026-10-03T12:00:00Z') });
  await audit.appendTool({ actorId: 'test-actor', scope: 'ui', tool: 'cockpit_read', chat: 'mini:ck-h-demo', host: 'mini', status: 'ok', ms: 10.4,
    prompt: 'PRIVATE_PROMPT', arguments: { text: 'PRIVATE_TEXT' }, token: 'PRIVATE_TOKEN' });
  const file = path.join(dir, 'audit.jsonl');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    ts: '2026-10-03T12:00:00.000Z', scope: 'hermes', actorId: 'test-actor', tool: 'cockpit_read', chat: 'mini:ck-h-demo', host: 'mini', status: 'ok', ms: 10,
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const payload = 'PRIVATE_PROMPT\n{"scope":"ui"}';
  await audit.appendTool({ actorId: payload, tool: payload, chat: payload, host: payload, status: payload, ms: -1 });
  const log = fs.readFileSync(file, 'utf8');
  const records = log.trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 2);
  assert.deepEqual(records[1], { ts: '2026-10-03T12:00:00.000Z', scope: 'hermes', actorId: null, tool: 'unknown', status: 'error', ms: 0 });
  assert.doesNotMatch(log, /PRIVATE_/);
});
