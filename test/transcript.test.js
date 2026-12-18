// transcript.test.js — the "read the whole session" renderer + its read jail.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cktx-'));
  process.env.CK_PROJECTS_DIR = dir;
  delete require.cache[require.resolve('../transcript.js')];
  return { t: require('../transcript.js'), dir };
}
function writeJsonl(dir, name, rows) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, rows.map(o => JSON.stringify(o)).join('\n') + '\n');
  return f;
}

test('isAllowed jails reads to the projects dir', () => {
  const { t, dir } = fresh();
  const f = writeJsonl(dir, 't.jsonl', [{ type: 'user', message: { role: 'user', content: 'hi' } }]);
  assert.equal(t.isAllowed(f), true);
  assert.equal(t.isAllowed('/etc/passwd'), false);
  assert.equal(t.isAllowed(path.join(os.tmpdir(), 'not-in-jail.jsonl')), false);
  assert.equal(t.isAllowed(''), false);
  assert.equal(t.isAllowed(null), false);
});

test('a symlink inside the jail pointing outside is refused (realpath escape)', () => {
  const { t, dir } = fresh();
  const outside = path.join(os.tmpdir(), 'ck-outside-' + Date.now() + '.txt');
  fs.writeFileSync(outside, 'SECRET');
  const link = path.join(dir, 'escape.jsonl');
  fs.symlinkSync(outside, link);                 // symlink lives in the jail, target does not
  assert.equal(t.isAllowed(link), false);
  assert.equal(t.readTranscript(link), '');      // and the read never leaks the target
});

test('renders user prompts, assistant text and tool calls; drops thinking/tool_result/noise', () => {
  const { t, dir } = fresh();
  const f = writeJsonl(dir, 's.jsonl', [
    { type: 'mode', message: {} },                                            // bookkeeping noise
    { type: 'ai-title', message: {} },                                        // bookkeeping noise
    { type: 'user', timestamp: '2026-07-09T15:00:00Z', message: { role: 'user', content: 'do the thing' } },
    { type: 'assistant', timestamp: '2026-07-09T15:00:05Z', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'SECRET internal reasoning' },
      { type: 'text', text: 'On it.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } },
    ] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'HUGEOUTPUT'.repeat(9999) }] } },
  ]);
  const out = t.readTranscript(f);
  assert.match(out, /❯ you: do the thing/);
  assert.match(out, /● claude: On it\./);
  assert.match(out, /⛭ Bash/);
  assert.match(out, /ls -la/);
  assert.doesNotMatch(out, /SECRET internal reasoning/); // thinking dropped
  assert.doesNotMatch(out, /HUGEOUTPUT/);                // tool_result dropped
});

test('returns empty for a path outside the jail and for a missing file', () => {
  const { t } = fresh();
  assert.equal(t.readTranscript('/etc/hosts'), '');
  assert.equal(t.readTranscript(path.join(os.tmpdir(), 'ghost-' + Date.now() + '.jsonl')), '');
});

test('bounds the READ of a huge transcript to a tail window (never slurps the whole file)', () => {
  const { t, dir } = fresh();
  const rows = [];
  for (let i = 0; i < 2000; i++) rows.push({ type: 'user', message: { role: 'user', content: 'ROW' + i + ' '.repeat(200) } });
  const f = writeJsonl(dir, 'huge.jsonl', rows);
  assert.ok(fs.statSync(f).size > 4096, 'file exceeds the read cap');
  const out = t.readTranscript(f, { readCap: 4096 });   // force the tail-read path
  assert.match(out, /earlier session truncated/);         // truncation is disclosed
  assert.match(out, /ROW1999\b/);                          // newest content is present
  assert.doesNotMatch(out, /ROW0\b/);                      // earliest content was never read
});

test('caps very large transcripts and keeps the tail', () => {
  const { t, dir } = fresh();
  const many = [];
  for (let i = 0; i < 5000; i++) many.push({ type: 'user', message: { role: 'user', content: 'line ' + i } });
  const f = writeJsonl(dir, 'big.jsonl', many);
  const out = t.readTranscript(f, { maxTurns: 100 });
  assert.match(out, /earlier lines truncated/);
  assert.match(out, /line 4999/);                        // the tail is kept
  assert.ok(out.split('\n').length < 500);
});

test('filesTouched includes only successful paired mutating tools and normalizes relative paths', () => {
  const { t, dir } = fresh();
  const cwd = path.join(dir, 'work');
  fs.mkdirSync(cwd);
  const f = writeJsonl(dir, 'files.jsonl', [
    { type: 'assistant', timestamp: '2024-01-01T10:00:00Z', message: { content: [
      { type: 'tool_use', id: 'ok-write', name: 'Write', input: { file_path: 'src/a.js' } },
      { type: 'tool_use', id: 'failed-edit', name: 'Edit', input: { file_path: '/tmp/no.js' } },
      { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: '/tmp/read.js' } },
      { type: 'tool_use', id: 'unpaired', name: 'NotebookEdit', input: { path: '/tmp/unpaired.ipynb' } },
    ] } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'ok-write', is_error: false },
      { type: 'tool_result', tool_use_id: 'failed-edit', is_error: true },
      { type: 'tool_result', tool_use_id: 'read', is_error: false },
    ] } },
  ]);
  assert.deepStrictEqual(t.filesTouched(f, { cwd }), [
    { path: path.join(cwd, 'src/a.js'), lastTs: '2024-01-01T10:00:00Z', kind: 'created', ref: 'ok-write',
      events: [{ kind: 'created', ref: 'ok-write', ts: '2024-01-01T10:00:00Z' }] },
  ]);
});

test('filesTouched has no freshness window, dedupes newest-first, and caps at 100', () => {
  const { t, dir } = fresh();
  const rows = [];
  for (let i = 0; i < 105; i++) {
    rows.push({ type: 'assistant', timestamp: `2001-01-01T00:${String(i % 60).padStart(2, '0')}:00Z`, message: { content: [
      { type: 'tool_use', id: 'w' + i, name: i % 2 ? 'Edit' : 'NotebookEdit', input: { file_path: path.join(dir, 'file-' + i) } },
    ] } });
    rows.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' + i, is_error: false }] } });
  }
  rows.push({ type: 'assistant', timestamp: '2001-01-02T00:00:00Z', message: { content: [
    { type: 'tool_use', id: 'again', name: 'MultiEdit', input: { path: path.join(dir, 'file-104') } },
  ] } });
  rows.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'again' }] } });
  const f = writeJsonl(dir, 'many-files.jsonl', rows);
  const got = t.filesTouched(f);
  assert.equal(got.length, 100);
  assert.deepStrictEqual(got[0], { path: path.join(dir, 'file-104'), lastTs: '2001-01-02T00:00:00Z', kind: 'edited', ref: 'again', events: [
    { kind: 'edited', ref: 'again', ts: '2001-01-02T00:00:00Z' }, { kind: 'edited', ref: 'w104', ts: '2001-01-01T00:44:00Z' },
  ] });
  assert.equal(new Set(got.map(x => x.path)).size, 100);
  assert.ok(got.some(x => x.path.endsWith('file-5')), 'keeps the newest 100 unique files');
  assert.ok(!got.some(x => x.path.endsWith('file-0')), 'drops oldest files over the cap');
});

test('filesMentioned extracts absolute, ~/ and markdown-link paths from replies, newest first', () => {
  const { t, dir } = fresh();
  const cwd = path.join(dir, 'work');
  const f = writeJsonl(dir, 'mentions.jsonl', [
    { type: 'assistant', uuid: 'u1', timestamp: '2024-01-01T10:00:00Z', message: { content: [
      { type: 'text', text: 'Saved `~/Falaq/Audits/x/REPORT.pdf` and [the page](x/index.html). See https://example.com/a and `npm test`.' },
    ] } },
    { type: 'user', uuid: 'u2', timestamp: '2024-01-01T10:01:00Z', message: { content: 'look at /tmp/user-said.md' } },
    { type: 'assistant', uuid: 'u3', isSidechain: true, timestamp: '2024-01-01T10:02:00Z', message: { content: [{ type: 'text', text: '/tmp/sidechain.md' }] } },
    { type: 'assistant', uuid: 'u4', timestamp: '2024-01-01T10:03:00Z', message: { content: [{ type: 'text', text: 'Wrote /tmp/out.md:12, and [notes](<~/Documents/Obsidian Vault/n.md>).' }] } },
  ]);
  const got = t.filesMentioned(f, { cwd });
  assert.deepStrictEqual(got.map(x => x.path), [
    path.join(os.homedir(), 'Documents/Obsidian Vault/n.md'), '/tmp/out.md',
    path.join(cwd, 'x/index.html'), path.join(os.homedir(), 'Falaq/Audits/x/REPORT.pdf'),
  ]);
  assert.deepStrictEqual(got[1], { path: '/tmp/out.md', lastTs: '2024-01-01T10:03:00Z', kind: 'mentioned', ref: 'u4', events: [{ kind: 'mentioned', ref: 'u4', ts: '2024-01-01T10:03:00Z' }] });
});

test('parseTranscript carries tool and message ids on the UI view only', () => {
  const { t, dir } = fresh();
  const f = writeJsonl(dir, 'ids.jsonl', [
    { type: 'assistant', uuid: 'msg-1', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'tool-1', name: 'Write', input: { file_path: '/tmp/a' } }] } },
  ]);
  const ui = t.parseTranscript(f);
  assert.equal(ui[0].blocks[0].id, 'msg-1');
  assert.equal(ui[0].blocks[1].id, 'tool-1');
  const projected = t.parseTranscript(f, { transformText: x => x });
  assert.ok(projected[0].blocks.every(b => !('id' in b)));
});

test('mentions decode markdown link destinations and skip relative paths when no cwd is known', () => {
  const { t, dir } = fresh();
  const cwd = path.join(dir, 'work');
  const rows = [{ type: 'assistant', uuid: 'u1', timestamp: '2024-01-01T10:00:00Z', message: { content: [
    { type: 'text', text: 'See [Report](audit%20report.pdf), [bad](50%zz.md) and [abs](/tmp/a%20b.md).' },
  ] } }];
  const f = writeJsonl(dir, 'decode.jsonl', rows);
  assert.deepStrictEqual(t.filesMentioned(f, { cwd }).map(x => x.path).sort(),
    ['/tmp/a b.md', path.join(cwd, '50%zz.md'), path.join(cwd, 'audit report.pdf')].sort());
  const g = writeJsonl(dir, 'nocwd.jsonl', [...rows,
    { type: 'assistant', timestamp: '2024-01-01T10:01:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: 'rel/x.md' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
  ]);
  assert.deepStrictEqual(t.filesMentioned(g, { cwd: '' }).map(x => x.path), ['/tmp/a b.md']);
  assert.deepStrictEqual(t.filesTouched(g, { cwd: '' }), [], 'a relative write has no base without a cwd');
});
