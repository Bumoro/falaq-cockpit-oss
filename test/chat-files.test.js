const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const made = [];
const tmp = prefix => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); made.push(dir); return dir; };
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
const projects = tmp('ckcf-proj-');
process.env.CK_PROJECTS_DIR = projects;
const cf = require('../chat-files.js');

test('secret denylist covers names, extensions and secret folders, case-insensitively', () => {
  for (const p of ['/w/.env', '/w/.env.local', '/w/.ENV', '/w/server.pem', '/w/a.key', '/w/c.p12', '/w/c.PFX', '/w/id_rsa', '/w/id_ed25519.pub',
    '/w/.ssh/config', '/w/.SSH/known_hosts', '/w/.gnupg/x', '/w/.secrets/CREDENTIALS.md', '/w/.git/config', '/w/tokens.json',
    '/w/my-Secret.txt', '/h/.aws/credentials', '/h/.config/gh/hosts.yml', '/h/.docker/config.json', '/h/.kube/config', '/h/.azure/x.json', '/h/.claude/settings.json', '/h/.claude/agent-dashboard/.token', '/w/credentials.csv', '/w/password-list.md', '/w/.netrc', '/w/.npmrc', '/w/.pypirc', '/w/login.keychain-db']) {
    assert.equal(cf.isSecretPath(p), true, p);
  }
  for (const p of ['/w/report.md', '/w/.gitignore', '/w/src/a.js', '/w/keynote.pdf', '/w/env.md', '/w/token-rotate/README.txt']) {
    assert.equal(cf.isSecretPath(p), false, p);
  }
});

test('checkPath: realpath roots, symlink escape, .., case tricks and secrets all fail', async () => {
  const root = tmp('ckcf-root-');
  const outside = tmp('ckcf-out-');
  fs.writeFileSync(path.join(root, 'report.md'), '# r');
  fs.writeFileSync(path.join(root, '.env'), 'X=1');
  fs.writeFileSync(path.join(root, 'id_ed25519'), 'k');
  fs.writeFileSync(path.join(root, 'tokens.json'), '{}');
  fs.writeFileSync(path.join(outside, 'plain.txt'), 'out');
  fs.symlinkSync('/etc/hosts', path.join(root, 'link'));
  fs.symlinkSync(path.join(outside, 'plain.txt'), path.join(root, 'escape.txt'));
  fs.symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.txt'));
  const roots = await cf.resolveRoots(root, ['/definitely/missing/root']);
  assert.deepStrictEqual(roots, [root]);

  const ok = await cf.checkPath(path.join(root, 'report.md'), roots);
  assert.equal(ok.reason, undefined);
  assert.equal(ok.real, path.join(root, 'report.md'));
  for (const name of ['.env', 'id_ed25519', 'tokens.json', 'innocent.txt']) assert.equal((await cf.checkPath(path.join(root, name), roots)).reason, 'secret', name);
  assert.equal((await cf.checkPath(path.join(root, 'link'), roots)).reason, 'outside');
  assert.equal((await cf.checkPath(path.join(root, 'escape.txt'), roots)).reason, 'outside');
  assert.equal((await cf.checkPath(root + '/../' + path.basename(outside) + '/plain.txt', roots)).reason, 'outside');
  assert.equal((await cf.checkPath(path.join(outside, 'plain.txt'), roots)).reason, 'outside');
  // APFS is case-insensitive and realpath canonicalises case, so a case variant is the same file;
  // what matters is that it can never smuggle a secret past the name rules.
  assert.equal((await cf.checkPath(path.join(root, 'REPORT.MD'), roots)).real, path.join(root, 'report.md'));
  assert.equal((await cf.checkPath(path.join(root, '.ENV'), roots)).reason, 'secret');
  assert.equal((await cf.checkPath(path.join(root, 'Tokens.JSON'), roots)).reason, 'secret');
  assert.equal((await cf.checkPath(path.join(root, 'nope.md'), roots)).reason, 'missing');
  assert.equal((await cf.checkPath('relative.md', roots)).reason, 'missing');
  fs.mkdirSync(path.join(root, 'sub'));
  assert.equal((await cf.checkPath(path.join(root, 'sub'), roots)).reason, 'missing', 'a directory is not a file');
  assert.equal((await cf.checkPath(root, roots)).reason, 'outside', 'a root itself is not a file inside it');
});

test('dataless iCloud files are reported, never opened', async () => {
  const root = tmp('ckcf-icloud-');
  const file = path.join(root, 'evicted.md');
  fs.writeFileSync(file, 'not really evicted');
  const tx = path.join(projects, 'icloud.jsonl');
  fs.writeFileSync(tx, [
    { type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: file } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  const realStat = fs.promises.stat, realOpen = fs.promises.open;
  let opens = 0;
  fs.promises.stat = async p => Object.assign(await realStat(p), { flags: 0x40000000 });
  fs.promises.open = async (...args) => { opens++; return realOpen(...args); };
  try {
    assert.equal((await cf.checkPath(file, [root])).reason, 'offline');
    const listed = (await cf.listChatFiles(tx, root, [])).files;
    assert.equal(listed[0].exists, false);
    assert.equal(listed[0].reason, 'offline');
    const read = await cf.readChatFile(tx, root, [], file, false);
    assert.deepStrictEqual(read, { status: 409, error: 'Not downloaded on this Mac' });
    assert.equal(opens, 0, 'a dataless file must not be opened');
  } finally {
    fs.promises.stat = realStat;
    fs.promises.open = realOpen;
  }
  assert.equal(cf.isDataless({ size: 10, blocks: 0 }), true, 'allocated-blocks heuristic');
  assert.equal(cf.isDataless({ size: 10, blocks: 8 }), false);
  assert.equal(cf.isDataless({ size: 0, blocks: 0 }), false);
});

test('preview types and headers: HTML is sandboxed by CSP, unknown types download', () => {
  assert.equal(cf.previewType('/a/x.md'), 'markdown');
  assert.equal(cf.previewType('/a/x.pdf'), 'pdf');
  assert.equal(cf.previewType('/a/x.HTML'), 'html');
  assert.equal(cf.previewType('/a/x.png'), 'image');
  assert.equal(cf.previewType('/a/x.js'), 'text');
  assert.equal(cf.previewType('/a/x.svg'), 'download');
  const headers = (file, download) => cf.responseHeaders(cf.previewType(file), file, download);
  const html = headers('/a/index.html', false);
  assert.equal(html['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(html['Content-Security-Policy'], "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:");
  assert.equal(html['X-Content-Type-Options'], 'nosniff');
  assert.equal(html['Content-Disposition'], undefined);
  assert.equal(headers('/a/r.pdf', false)['Content-Type'], 'application/pdf');
  assert.match(headers('/a/r.pdf', true)['Content-Disposition'], /^attachment; filename="r.pdf"$/);
  assert.match(headers('/a/x.bin', false)['Content-Disposition'], /^attachment;/);
  assert.equal(cf.servedType('/a/report.pdf', '/a/evil.html'), 'download', 'a disguised symlink is download-only');
  assert.equal(cf.servedType('/a/x.png', '/a/evil.html'), 'download');
  assert.equal(cf.servedType('/a/x.png', '/b/real.png'), 'image');
  assert.equal(cf.servedType('/a/gone.md', undefined), 'markdown');
  const disguised = cf.responseHeaders('download', '/a/evil.html', false);
  assert.equal(disguised['Content-Type'], 'application/octet-stream');
  assert.match(disguised['Content-Disposition'], /^attachment;/);
});

test('extraRoots defaults to the four Falaq folders and honours config, resolving ~/', () => {
  const home = os.homedir();
  assert.deepStrictEqual(cf.extraRoots({}), ['Falaq/Audits', 'Falaq/Codex Handoffs', 'Documents/Obsidian Vault', 'Downloads'].map(p => path.join(home, p)));
  assert.deepStrictEqual(cf.extraRoots({ files: { extraRoots: ['~/X', '/abs', 'relative', 7, '  ~/Y  ', '  /z '] } }), [path.join(home, 'X'), '/abs', path.join(home, 'Y'), '/z']);
});

test('the chat-files module never touches the filesystem synchronously', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'chat-files.js'), 'utf8');
  assert.doesNotMatch(source, /\b\w+Sync\s*\(/);
});

test('a chat cwd of HOME, / or an ancestor of HOME is not a root; extra roots still are', async () => {
  const home = tmp('ckcf-home-');
  const extra = path.join(home, 'Falaq', 'Audits');
  fs.mkdirSync(path.join(home, 'random'));
  fs.mkdirSync(extra, { recursive: true });
  fs.writeFileSync(path.join(home, 'random', 'notes.md'), 'private');
  fs.writeFileSync(path.join(extra, 'report.md'), 'ok');
  const realHome = process.env.HOME;
  process.env.HOME = home;
  try {
    for (const cwd of [home, '/', path.dirname(home)]) {
      const roots = await cf.resolveRoots(cwd, [extra]);
      assert.deepStrictEqual(roots, [extra], cwd);
      assert.equal((await cf.checkPath(path.join(home, 'random', 'notes.md'), roots)).reason, 'outside', cwd);
      assert.equal((await cf.checkPath(path.join(extra, 'report.md'), roots)).reason, undefined, cwd);
    }
    assert.deepStrictEqual(await cf.resolveRoots(path.join(home, 'random'), []), [path.join(home, 'random')], 'a project folder inside HOME is fine');
  } finally {
    process.env.HOME = realHome;
  }
});

test('a mention merged into a written file keeps the newest time and events newest first', async () => {
  const root = tmp('ckcf-merge-');
  const older = path.join(root, 'old.md'), newer = path.join(root, 'new.md');
  fs.writeFileSync(older, 'o'); fs.writeFileSync(newer, 'n');
  const tx = path.join(projects, 'merge.jsonl');
  fs.writeFileSync(tx, [
    { type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: older } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
    { type: 'assistant', timestamp: '2026-12-04T10:01:00Z', message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: newer } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w2' }] } },
    { type: 'assistant', uuid: 'm', timestamp: '2026-12-04T10:05:00Z', message: { content: [{ type: 'text', text: 'See ' + older }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  const list = (await cf.listChatFiles(tx, root, [])).files;
  assert.deepStrictEqual(list.map(f => f.name), ['old.md', 'new.md']);
  assert.equal(list[0].ts, '2026-12-04T10:05:00Z');
  assert.deepStrictEqual(list[0].events.map(e => e.kind), ['mentioned', 'created']);
});

test('reads are bounded: a file that grows past the cap after listing is refused', async () => {
  const root = tmp('ckcf-big-');
  const file = path.join(root, 'grow.txt');
  fs.writeFileSync(file, 'small');
  const tx = path.join(projects, 'big.jsonl');
  fs.writeFileSync(tx, [
    { type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: file } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  assert.equal((await cf.readChatFile(tx, root, [], file, false)).status, 200);
  fs.writeFileSync(file, Buffer.alloc(10 * 1024 * 1024 + 1, 65));
  assert.deepStrictEqual(await cf.readChatFile(tx, root, [], file, false), { status: 413, error: 'Too large to preview; open it on the Mac' });
  const source = fs.readFileSync(path.join(__dirname, '..', 'chat-files.js'), 'utf8');
  assert.doesNotMatch(source, /\.readFile\(/, 'no unbounded readFile');
});

test('a file that grows between stat and read is served whole or refused, never truncated', async () => {
  const root = tmp('ckcf-grow-');
  const file = path.join(root, 'grow.txt');
  fs.writeFileSync(file, 'tiny');
  const tx = path.join(projects, 'grow.jsonl');
  fs.writeFileSync(tx, [
    { type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: file } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
  ].map(r => JSON.stringify(r)).join('\n'));
  // Every stat reports the old 4-byte size while the file on disk is bigger.
  const realStat = fs.promises.stat, realOpen = fs.promises.open;
  const shrink = st => Object.assign(st, { size: 4 });
  fs.promises.stat = async p => shrink(await realStat(p));
  fs.promises.open = async (...args) => { const h = await realOpen(...args); const hs = h.stat.bind(h); h.stat = async () => shrink(await hs()); return h; };
  try {
    fs.writeFileSync(file, 'x'.repeat(3 * 1024 * 1024 + 7));
    const grown = await cf.readChatFile(tx, root, [], file, false);
    assert.equal(grown.status, 200);
    assert.equal(grown.data.length, 3 * 1024 * 1024 + 7, 'served whole');
    fs.writeFileSync(file, Buffer.alloc(10 * 1024 * 1024 + 1, 65));
    assert.equal((await cf.readChatFile(tx, root, [], file, false)).status, 413, 'refused past the cap');
  } finally {
    fs.promises.stat = realStat;
    fs.promises.open = realOpen;
  }
});

test('a wrong-case mention of a written file is one row; the cap reports the total', async () => {
  const root = tmp('ckcf-Case-');
  const file = path.join(root, 'Shot.png');
  fs.writeFileSync(file, 'png');
  const rows = [
    { type: 'assistant', timestamp: '2026-12-04T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: file } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w' }] } },
    { type: 'assistant', uuid: 'm', timestamp: '2026-12-04T10:01:00Z', message: { content: [{ type: 'text', text: 'See ' + file.toLowerCase() }] } },
  ];
  for (let i = 0; i < 230; i++) {
    const f = path.join(root, 'bulk-' + i + '.txt');
    fs.writeFileSync(f, String(i));
    rows.push({ type: 'assistant', timestamp: `2026-12-03T10:00:${String(i % 60).padStart(2, '0')}Z`, message: { content: [{ type: 'tool_use', id: 'b' + i, name: 'Write', input: { file_path: f } }] } });
    rows.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b' + i }] } });
  }
  const tx = path.join(projects, 'case.jsonl');
  fs.writeFileSync(tx, rows.map(r => JSON.stringify(r)).join('\n'));
  const { files, total } = await cf.listChatFiles(tx, root, []);
  const shots = files.filter(f => f.name.toLowerCase() === 'shot.png');
  assert.equal(shots.length, 1, 'case variants share one row');
  assert.equal(shots[0].kind, 'created');
  assert.deepStrictEqual(shots[0].events.map(e => e.kind), ['mentioned', 'created']);
  assert.equal(total, 232, 'every distinct recorded path, before the cap');
  assert.ok(files.length <= 200);
});
