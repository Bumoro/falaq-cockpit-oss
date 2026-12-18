const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseTranscript } = require('../transcript.js');
const { redact } = require('../mcp-output.js');

function fixture(t, rows) {
  const previous = process.env.CK_PROJECTS_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-transcript-mcp-'));
  process.env.CK_PROJECTS_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.CK_PROJECTS_DIR;
    else process.env.CK_PROJECTS_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

test('MCP parser redacts env tool commands before whitespace folding and bypasses warm UI cache', t => {
  const file = fixture(t, [{ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo hi\nAPI_KEY=plainsecret\necho bye' } },
  ] } }]);
  const ui = parseTranscript(file);
  assert.match(ui[0].blocks[0].label, /echo hi API_KEY=plainsecret echo bye/);
  const sanitized = parseTranscript(file, { transformText: redact });
  assert.equal(sanitized[0].blocks[0].label, 'echo hi API_KEY=[redacted] echo bye');
  assert.doesNotMatch(JSON.stringify(sanitized), /plainsecret/);
  assert.strictEqual(parseTranscript(file), ui, 'sanitized reads must not replace the UI cache');
  const otherPolicy = parseTranscript(file, { transformText: () => 'different policy' });
  assert.equal(otherPolicy[0].blocks[0].label, 'different policy', 'callback policies must not share cache entries');
});

test('source hex credentials redact before maxText and maxLabel can expose partial tokens', t => {
  const secret = 'a1b2c3d4e5f6'.repeat(4);
  const file = fixture(t, [
    { type: 'user', message: { content: 'lead ' + secret } },
    { type: 'assistant', message: { content: [
      { type: 'text', text: 'lead ' + secret },
      { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'lead ' + secret } },
    ] } },
  ]);
  const limits = { maxText: 32, maxLabel: 32 };
  const ui = parseTranscript(file, limits);
  assert.match(JSON.stringify(ui), new RegExp(secret.slice(0, 20)));
  const sanitized = parseTranscript(file, { ...limits, transformText: redact });
  assert.equal(sanitized[0].blocks[0].text, 'lead [redacted]');
  assert.equal(sanitized[1].blocks[0].text, 'lead [redacted]');
  assert.equal(sanitized[1].blocks[1].label, 'lead [redacted]');
  assert.doesNotMatch(JSON.stringify(sanitized), new RegExp(secret.slice(0, 12)));
});

test('sanitizing timestamp and tool name preserves raw tool IDs, statuses and normal parser behavior', t => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const file = fixture(t, [
    { type: 'assistant', timestamp: secret, message: { content: [
      { type: 'text', text: 'ordinary output' },
      { type: 'tool_use', id: secret, name: secret, input: { command: 'pwd' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: secret, is_error: true, content: 'failed' }] } },
  ]);
  const sanitized = parseTranscript(file, { transformText: redact });
  assert.equal(sanitized[0].ts, '[redacted]');
  assert.deepEqual(sanitized[0].blocks, [{ type: 'text', text: 'ordinary output' }, { type: 'tool', name: '[redacted]', label: 'pwd', status: 'error' }]);
  const ui = parseTranscript(file);
  assert.equal(ui[0].ts, secret); assert.equal(ui[0].blocks[1].name, secret);
  assert.equal(ui[0].blocks[1].status, 'error');
});


test('a transcript over 4MB can bind its single unmatched tool in the tail', t => {
  const { readMcpTranscript } = require('../transcript.js');
  const file = fixture(t, [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old', name: 'Bash', input: { command: 'echo old' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'old', content: 'x'.repeat(4 * 1024 * 1024) }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'current', name: 'Bash', input: { command: 'echo current' } }] } },
  ]);
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  assert.equal(readMcpTranscript(file).pending.id, 'current');
  fs.appendFileSync(file, '\n{broken json}\n');
  assert.equal(readMcpTranscript(file).pending, null);
});


test('binding ambiguity is private and distinguishes multiple unmatched tools from no pending tool', t => {
  const { readMcpTranscript } = require('../transcript.js');
  const file = fixture(t, [{ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'one', name: 'Bash', input: { command: 'one' } },
    { type: 'tool_use', id: 'two', name: 'Bash', input: { command: 'two' } },
  ] } }]);
  const ambiguous = readMcpTranscript(file);
  assert.equal(ambiguous.pending, null);
  assert.equal(ambiguous.bindingAmbiguous, true);
  assert.deepEqual(Object.keys(ambiguous).sort(), ['pending', 'turns']);
  fs.appendFileSync(file, JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 'one' }, { type: 'tool_result', tool_use_id: 'two' },
  ] } }) + '\n');
  assert.equal(readMcpTranscript(file).bindingAmbiguous, false);
});
