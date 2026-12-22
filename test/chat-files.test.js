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

test('extraRoots defaults to the Falaq folders plus Desktop and Movies and honours config, resolving ~/', () => {
  const home = os.homedir();
  assert.deepStrictEqual(cf.extraRoots({}), ['Falaq/Audits', 'Falaq/Codex Handoffs', 'Documents/Obsidian Vault', 'Downloads', 'Desktop', 'Movies'].map(p => path.join(home, p)));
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

const jsonl = (name, rows) => { const tx = path.join(projects, name + '.jsonl'); fs.writeFileSync(tx, rows.map(r => JSON.stringify(r)).join('\n')); return tx; };
const now = () => new Date().toISOString();
const bash = (id, command, ts = now()) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
const mcp = (id, name, input, ts = now()) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name, input }] } });
const done = (id, content = 'ok', is_error = false) => ({ type: 'user', timestamp: now(), message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } });

test('video, audio, svg and heic types: video previews, the rest download', () => {
  for (const ext of ['mp4', 'MOV', 'webm', 'm4v']) assert.equal(cf.previewType('/a/x.' + ext), 'video', ext);
  for (const ext of ['svg', 'mp3', 'm4a', 'wav', 'heic']) assert.equal(cf.previewType('/a/x.' + ext), 'download', ext);
  assert.equal(cf.responseHeaders('video', '/a/x.mov', false)['Content-Type'], 'video/quicktime');
  assert.equal(cf.responseHeaders('video', '/a/x.m4v', false)['Content-Type'], 'video/mp4');
  assert.equal(cf.servedType('/a/clip.mp4', '/a/evil.html'), 'download', 'a disguised video symlink is download-only');
});

test('Range: single ranges parse, malformed ones are ignored, out-of-bounds ones are unsatisfiable', () => {
  assert.deepStrictEqual(cf.parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepStrictEqual(cf.parseRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepStrictEqual(cf.parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepStrictEqual(cf.parseRange('bytes=990-5000', 1000), { start: 990, end: 999 });
  for (const h of [undefined, '', 'bytes=0-1,5-6', 'items=0-1', 'bytes=-', 'bytes=5-2']) assert.equal(cf.parseRange(h, 1000), null, String(h));
  for (const h of ['bytes=1000-', 'bytes=-0']) assert.equal(cf.parseRange(h, 1000), 'unsatisfiable', h);
});

test('a video over the preview cap streams in ranges without buffering; growth mid-read is bounded', async () => {
  const root = tmp('ckcf-video-');
  const video = path.join(root, 'out.mp4');
  const tx = jsonl('video', [bash('v', 'ffmpeg -i in.mov -c:v libx264 out.mp4', new Date(Date.now() - 1000).toISOString()), done('v')]);
  fs.writeFileSync(video, Buffer.alloc(12 * 1024 * 1024, 7));
  const listed = (await cf.listChatFiles(tx, root, [])).files;
  assert.deepStrictEqual(listed.map(f => [f.name, f.kind, f.type, f.exists]), [['out.mp4', 'command', 'video', true]]);
  const drain = async stream => { const parts = []; for await (const c of stream) parts.push(c); return Buffer.concat(parts); };
  const whole = await cf.readChatFile(tx, root, [], video, false);
  assert.equal(whole.status, 200);
  assert.equal(whole.data, undefined, 'never buffered');
  assert.equal(whole.headers['Accept-Ranges'], 'bytes');
  assert.equal(whole.headers['Content-Length'], String(12 * 1024 * 1024));
  whole.stream.destroy();
  const part = await cf.readChatFile(tx, root, [], video, false, { range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.equal(part.headers['Content-Range'], 'bytes 100-199/' + 12 * 1024 * 1024);
  assert.equal((await drain(part.stream)).length, 100);
  const bad = await cf.readChatFile(tx, root, [], video, false, { range: 'bytes=99999999-' });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['Content-Range'], 'bytes */' + 12 * 1024 * 1024);
  const tail = await cf.readChatFile(tx, root, [], video, false, { range: 'bytes=-10' });
  fs.appendFileSync(video, Buffer.alloc(50, 1));
  assert.equal((await drain(tail.stream)).length, 10, 'bounded by the size at open');
  const text = path.join(root, 'big.txt');
  const tx2 = jsonl('video-text', [bash('t', 'make big.txt', new Date(Date.now() - 1000).toISOString()), done('t')]);
  fs.writeFileSync(text, Buffer.alloc(11 * 1024 * 1024, 65));
  assert.equal((await cf.readChatFile(tx2, root, [], text, false, { range: 'bytes=0-9' })).status, 413, 'only video lifts the preview cap');
});

test('Bash and MCP paths become command rows only when they exist inside the roots and changed during the chat', async () => {
  const root = tmp('ckcf-cmd-'), outside = tmp('ckcf-cmd-out-');
  const pdf = path.join(root, 'Out.pdf'), mp4 = path.join(root, 'out.mp4'), published = path.join(root, 'site', 'index.html');
  const old = path.join(root, 'README.md'), secret = path.join(root, '.env'), alias = path.join(root, 'notes.txt'), away = path.join(outside, 'x.pdf');
  fs.mkdirSync(path.dirname(published));
  for (const f of [pdf, mp4, published, old, secret, away]) fs.writeFileSync(f, 'x');
  fs.symlinkSync(secret, alias);
  const past = new Date('2020-01-01');
  fs.utimesSync(old, past, past);
  const start = new Date(Date.now() - 60000).toISOString();
  const tx = jsonl('commands', [
    { type: 'user', timestamp: start, message: { content: 'make the pdf' } },
    bash('b1', `python3 build.py content.html ${pdf}`), done('b1'),
    bash('b2', 'ffmpeg -y -i in.mov out.mp4'), done('b2'),
    bash('b3', `ls /etc && cat ${old} ${secret} ${alias} ${away}`), done('b3', '/etc/hosts\n/etc/passwd'),
    bash('b4', `rm ${path.join(root, 'gone.pdf')}`), done('b4', 'x', true),
    mcp('p1', 'mcp__claude-artifacts__publish_files', { files: [{ as: 'index.html', path: published }], title: 'Site' }), done('p1', '{"ok":true}'),
  ]);
  const files = (await cf.listChatFiles(tx, root, [])).files;
  assert.deepStrictEqual(files.map(f => [f.name, f.kind]).sort(), [['Out.pdf', 'command'], ['index.html', 'command'], ['out.mp4', 'command']]);
  assert.equal(files.find(f => f.name === 'Out.pdf').type, 'pdf');
  assert.equal((await cf.readChatFile(tx, root, [], pdf, false)).status, 200);
  for (const f of [secret, alias, away, '/etc/hosts', old]) assert.equal((await cf.readChatFile(tx, root, [], f, false)).status, 404, f);
});

test('artifact publish results become claude.ai link rows; other URLs and other tools do not', async () => {
  const root = tmp('ckcf-art-');
  const tx = jsonl('artifacts', [
    mcp('a1', 'mcp__claude-artifacts__publish_version', { content: '<!doctype html>' }),
    done('a1', [{ type: 'text', text: JSON.stringify({ title: 'Q4 report', url: 'https://claude.ai/artifact/abc-123', version: 'v1' }) }]),
    mcp('a2', 'mcp__claude-artifacts__publish_files', { files: [] }),
    done('a2', JSON.stringify({ title: 'Evil', url: 'https://claude.ai.evil.example/artifact/x', mirror: 'https://evil.example/claude.ai/artifact/y', u: 'https://user@claude.ai/artifact/z' })),
    mcp('a3', 'mcp__claude-artifacts__list_artifacts', {}), done('a3', JSON.stringify({ items: [{ url: 'https://claude.ai/artifact/other' }] })),
    mcp('a4', 'mcp__claude-artifacts__publish_version', {}), done('a4', 'https://claude.ai/artifact/failed', true),
  ]);
  const { files } = await cf.listChatFiles(tx, root, []);
  assert.deepStrictEqual(files.map(f => [f.path, f.name, f.kind, f.type, f.exists]), [['https://claude.ai/artifact/abc-123', 'Q4 report', 'artifact', 'link', true]]);
  assert.deepStrictEqual(files[0].events.map(e => e.ref), ['a1'], 'the card sits under the publishing call');
  assert.equal((await cf.readChatFile(tx, root, [], files[0].path, false)).status, 404, 'a link is never read server-side');
});

test("a chat's own uploads list and read even inside .claude; another chat's uploads and other .claude files do not", async () => {
  const base = tmp('ckcf-up-'), work = path.join(base, 'work');
  const state = path.join(base, '.claude', 'agent-dashboard');
  const mine = path.join(state, 'uploads', 'ck-mine'), theirs = path.join(state, 'uploads', 'ck-theirs');
  for (const d of [work, mine, theirs]) fs.mkdirSync(d, { recursive: true });
  const shot = path.join(mine, '1700-shot.png'), other = path.join(theirs, '1700-other.png'), settings = path.join(base, '.claude', 'settings.json');
  fs.writeFileSync(shot, 'png'); fs.writeFileSync(other, 'png'); fs.writeFileSync(settings, '{}');
  fs.writeFileSync(path.join(mine, '1701-tokens.txt'), 'SECRET');
  fs.symlinkSync(settings, path.join(mine, '1702-link.json'));
  fs.symlinkSync(other, path.join(mine, '1703-borrowed.png'));
  const tx = jsonl('uploads', [{ type: 'assistant', uuid: 'm', timestamp: now(), message: { content: [{ type: 'text', text: `Read ${settings} and ${other}` }] } }]);
  const list = async dir => (await cf.listChatFiles(tx, work, [], dir)).files.map(f => [f.name, f.kind, f.exists]);
  assert.deepStrictEqual(await list(mine), [['shot.png', 'uploaded', true]]);
  assert.deepStrictEqual(await list(theirs), [['other.png', 'uploaded', true]]);
  assert.deepStrictEqual(await list(path.join(state, 'uploads', 'ck-none')), []);
  assert.equal((await cf.readChatFile(tx, work, [], shot, false, { uploadsDir: mine })).status, 200);
  for (const f of [other, settings, path.join(mine, '1702-link.json'), path.join(mine, '1703-borrowed.png'), path.join(mine, '1701-tokens.txt')]) {
    assert.equal((await cf.readChatFile(tx, work, [], f, false, { uploadsDir: mine })).status, 404, f);
  }
  assert.equal(cf.isSecretPath(shot), true, 'without its own uploads folder a .claude path stays secret');
  assert.equal(cf.isSecretPath(shot, fs.realpathSync(mine)), false);
  assert.equal(cf.isSecretPath(path.join(mine, 'sub', 'x.png'), fs.realpathSync(mine)), true, 'only direct children');
});

test('media tickets are minted only for a listed file and bound to one chat, transcript and file', async () => {
  const root = tmp('ckcf-ticket-');
  const tx = jsonl('ticket', [bash('v', 'ffmpeg out.mp4', new Date(Date.now() - 1000).toISOString()), done('v')]);
  const video = path.join(root, 'out.mp4');
  fs.writeFileSync(video, 'v');
  assert.equal(await cf.mintTicket('ck-a', tx, root, [], path.join(root, 'other.mp4'), '', 1000), '', 'no ticket for an unlisted path');
  const t = await cf.mintTicket('ck-a', tx, root, [], video, '', 1000);
  const q = (over = {}) => new URLSearchParams({ t, path: tx, file: video, ...over });
  assert.equal(cf.ticketValid('ck-a', q(), 1001), true);
  assert.equal(cf.ticketValid('ck-b', q(), 1001), false);
  assert.equal(cf.ticketValid('ck-a', q({ path: '/p/u.jsonl' }), 1001), false);
  assert.equal(cf.ticketValid('ck-a', q({ file: '/w/other.mp4' }), 1001), false);
  assert.equal(cf.ticketValid('ck-a', q(), 1000 + 10 * 60 * 1000), false);
  assert.equal(cf.ticketValid('ck-a', q({ t: 'nope' }), 1001), false);
  assert.equal(cf.ticketValid('ck-a', new URLSearchParams({ path: tx, file: video }), 1001), false);
});

test('fix-up: an upload keeps the secret rule on the name the user chose', async () => {
  const base = tmp('ckcf-upsec-'), mine = path.join(base, '.claude', 'agent-dashboard', 'uploads', 'ck-mine');
  fs.mkdirSync(mine, { recursive: true });
  const own = fs.realpathSync(mine);
  for (const name of ['1700-.env', '1700-deadbeef-.env.local', '1700-id_rsa', '1700-server.pem']) {
    fs.writeFileSync(path.join(mine, name), 'SECRET');
    assert.equal(cf.isSecretPath(path.join(own, name), own), true, name);
  }
  fs.writeFileSync(path.join(mine, '1700-photo.png'), 'png');
  fs.mkdirSync(path.join(mine, '1700-sub'));
  const tx = jsonl('upsec', [{ type: 'user', timestamp: now(), message: { content: 'hi' } }]);
  assert.deepStrictEqual((await cf.listChatFiles(tx, base, [], mine)).files.map(f => f.name), ['photo.png'], 'secrets and folders are not listed');
});

test('fix-up: a symlinked or misplaced uploads folder gets no root and no exemption', async () => {
  const base = tmp('ckcf-uplink-'), uploads = path.join(base, '.claude', 'agent-dashboard', 'uploads'), elsewhere = path.join(base, '.claude', 'other');
  fs.mkdirSync(uploads, { recursive: true }); fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'settings.json'), '{}');
  fs.symlinkSync(elsewhere, path.join(uploads, 'ck-evil'));
  const tx = jsonl('uplink', [{ type: 'user', timestamp: now(), message: { content: 'hi' } }]);
  assert.deepStrictEqual((await cf.listChatFiles(tx, base, [], path.join(uploads, 'ck-evil'))).files, []);
  assert.equal((await cf.readChatFile(tx, base, [], path.join(uploads, 'ck-evil', 'settings.json'), false, { uploadsDir: path.join(uploads, 'ck-evil') })).status, 404);
});

test('fix-up: a cat of a file named in a reply stays "mentioned"; no chat start means no command rows', async () => {
  const root = tmp('ckcf-label-');
  const readme = path.join(root, 'README.md'), out = path.join(root, 'out.pdf');
  fs.writeFileSync(readme, 'r'); fs.writeFileSync(out, 'p');
  const past = new Date('2020-01-01'); fs.utimesSync(readme, past, past);
  const tx = jsonl('label', [
    { type: 'assistant', uuid: 'm', timestamp: now(), message: { content: [{ type: 'text', text: 'See ' + readme }] } },
    bash('c', 'cat ' + readme), done('c'),
  ]);
  const files = (await cf.listChatFiles(tx, root, [])).files;
  assert.deepStrictEqual(files.map(f => [f.name, f.kind, f.events.map(e => e.kind)]), [['README.md', 'mentioned', ['mentioned']]]);
  const noStart = jsonl('nostart', [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'touch ' + out } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } },
  ]);
  assert.deepStrictEqual((await cf.listChatFiles(noStart, root, [])).files, [], 'fails closed');
});

test('fix-up: quoted and escaped shell paths stay whole; MCP path strings are taken as they are', async () => {
  const t = require('../transcript.js');
  assert.deepStrictEqual(t.commandPaths(`ffmpeg -i "/x/My Movies/in.mov" --out="x y.pdf" /x/a\\ b.mp4 OUT=/x/o.png 'q r.pdf' -v`, '/w'),
    ['/x/My Movies/in.mov', '/w/x y.pdf', '/x/a b.mp4', '/x/o.png', '/w/q r.pdf']);
  const root = tmp('ckcf-mcpsp-'), spaced = path.join(root, 'My Site', 'index.html');
  fs.mkdirSync(path.dirname(spaced)); fs.writeFileSync(spaced, '<p>');
  const tx = jsonl('mcpspace', [{ type: 'user', timestamp: new Date(Date.now() - 5000).toISOString(), message: { content: 'go' } },
    mcp('p', 'mcp__claude-artifacts__publish_files', { files: [{ path: spaced }] }), done('p', '{}')]);
  assert.deepStrictEqual((await cf.listChatFiles(tx, root, [])).files.map(f => f.path), [spaced]);
});

test('fix-up: artifact URLs lose trailing punctuation, keep a known title and repeat no event', async () => {
  const t = require('../transcript.js');
  assert.deepStrictEqual(t.artifactLinks('Published: https://claude.ai/artifact/abc.'), [{ url: 'https://claude.ai/artifact/abc', title: '' }]);
  const tx = jsonl('arttitle', [
    mcp('a', 'mcp__claude-artifacts__publish_version', {}), done('a', '{"title":"Deck","url":"https://claude.ai/artifact/d"}'),
    mcp('b', 'mcp__claude-artifacts__edit_version', {}), done('b', 'Updated https://claude.ai/artifact/d and https://claude.ai/artifact/d;'),
  ]);
  const [row] = (await cf.listChatFiles(tx, tmp('ckcf-art2-'), [])).files;
  assert.equal(row.name, 'Deck');
  assert.deepStrictEqual(row.events.map(e => e.ref), ['b', 'a']);
});

test('fix-up: files and links share one cap; read and ticket follow the same membership; probing is bounded', async () => {
  const root = tmp('ckcf-cap-');
  const rows = [{ type: 'user', timestamp: '2026-12-01T00:00:00Z', message: { content: 'go' } }];
  const old = path.join(root, 'old.txt');
  fs.writeFileSync(old, 'o');
  rows.push({ type: 'assistant', timestamp: '2026-12-01T00:00:01Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: old } }] } }, done('w'));
  for (let i = 0; i < 210; i++) {
    const ts = new Date(Date.parse('2026-12-02T00:00:00Z') + i * 1000).toISOString();
    rows.push(mcp('a' + i, 'mcp__claude-artifacts__publish_version', {}, ts), { ...done('a' + i, `{"url":"https://claude.ai/artifact/n${i}"}`), timestamp: ts });
  }
  const tx = jsonl('cap', rows);
  const { files } = await cf.listChatFiles(tx, root, []);
  assert.equal(files.length, 200);
  assert.ok(!files.some(f => f.path === old), 'the older file fell past the combined cap');
  assert.equal((await cf.readChatFile(tx, root, [], old, false)).status, 404, 'and is not readable either');
  assert.equal(await cf.mintTicket('ck-a', tx, root, [], old, ''), '');
});

test('fix-up: a ticket is minted only for a readable file within its size cap', async () => {
  const root = tmp('ckcf-tk2-');
  const tx = jsonl('tk2', [{ type: 'user', timestamp: new Date(Date.now() - 5000).toISOString(), message: { content: 'go' } },
    { type: 'assistant', timestamp: now(), message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: path.join(root, 'gone.mp4') } }] } }, done('w'),
    { type: 'assistant', timestamp: now(), message: { content: [{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: path.join(root, 'big.txt') } }] } }, done('w2')]);
  fs.writeFileSync(path.join(root, 'big.txt'), Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.equal(await cf.mintTicket('ck-a', tx, root, [], path.join(root, 'gone.mp4'), ''), '', 'missing file');
  assert.equal(await cf.mintTicket('ck-a', tx, root, [], path.join(root, 'big.txt'), ''), '', 'over the preview cap');
});

test('fix-up: probing stops at 4x the cap, so a huge transcript cannot make one read stat everything', async () => {
  const root = tmp('ckcf-probe-'), file = path.join(root, 'early.md');
  fs.writeFileSync(file, 'e');
  const rows = [{ type: 'assistant', timestamp: '2026-12-01T00:00:00Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: file } }] } }, done('w')];
  for (let i = 0; i < 4 * 200 + 5; i++) rows.push({ type: 'assistant', uuid: 'm' + i, timestamp: new Date(Date.parse('2026-12-02T00:00:00Z') + i * 1000).toISOString(), message: { content: [{ type: 'text', text: `see /nope/${i}.md` }] } });
  const tx = jsonl('probe', rows);
  const { files, total } = await cf.listChatFiles(tx, root, []);
  assert.deepStrictEqual(files, [], 'the written file is past the probe window');
  assert.equal(total, 806);
});

test('fix-up 2: the cut follows settled times; uploads are enumerated newest first within the probe cap; an empty video is not buffered past the preview cap', async () => {
  const root = tmp('ckcf-fx2-');
  // A file whose newest event is a stale command sorts by its older write once settled.
  const stale = path.join(root, 'stale.md');
  fs.writeFileSync(stale, 's');
  const past = new Date('2020-01-01'); fs.utimesSync(stale, past, past);
  const rows = [{ type: 'user', timestamp: '2026-12-01T00:00:00Z', message: { content: 'go' } },
    { type: 'assistant', timestamp: '2026-12-01T00:00:01Z', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { file_path: stale } }] } }, done('w')];
  for (let i = 0; i < 200; i++) {
    const f = path.join(root, `n${i}.txt`);
    fs.writeFileSync(f, 'x');
    rows.push({ type: 'assistant', timestamp: new Date(Date.parse('2026-12-02T00:00:00Z') + i * 1000).toISOString(), message: { content: [{ type: 'tool_use', id: 'n' + i, name: 'Write', input: { file_path: f } }] } }, done('n' + i));
  }
  rows.push({ ...bash('c', 'cat ' + stale, '2026-12-09T00:00:00Z') }, done('c'));
  const tx = jsonl('fx2cut', rows);
  const { files } = await cf.listChatFiles(tx, root, []);
  assert.equal(files.length, 200);
  assert.ok(!files.some(f => f.path === stale), 'the stale command no longer lifts an old write into the newest 200');

  const up = path.join(tmp('ckcf-fx2up-'), 'uploads', 'ck-a');
  fs.mkdirSync(up, { recursive: true });
  for (let i = 0; i < 4 * 200 + 20; i++) fs.writeFileSync(path.join(up, `${1700000000000 + i}-f${i}.png`), 'p');
  const tx2 = jsonl('fx2up', [{ type: 'user', timestamp: now(), message: { content: 'hi' } }]);
  const listed = (await cf.listChatFiles(tx2, root, [], up)).files.map(f => f.name);
  const upList = await cf.listChatFiles(tx2, root, [], up);
  assert.equal(listed.length, 200);
  assert.equal(listed[0], 'f819.png', 'newest upload first, shown without its stored prefix');
  assert.equal(upList.total, 820, 'every upload counts toward the total');
  assert.ok(upList.files[0].path.endsWith(`${1700000000000 + 819}-f819.png`), 'the real path is kept for reads');

  const empty = path.join(root, 'empty.mp4');
  const tx3 = jsonl('fx2empty', [bash('e', 'ffmpeg empty.mp4', new Date(Date.now() - 1000).toISOString()), done('e')]);
  fs.writeFileSync(empty, '');
  const realOpen = fs.promises.open;
  fs.promises.open = async (...args) => { const h = await realOpen(...args); const hs = h.stat.bind(h); h.stat = async () => Object.assign(await hs(), { size: 0 }); return h; };
  try {
    fs.appendFileSync(empty, Buffer.alloc(10 * 1024 * 1024 + 5));
    const r = await cf.readChatFile(tx3, root, [], empty, false);
    assert.equal(r.status, 413, 'a video that was empty at stat is read under the preview cap, not 1 GB');
  } finally { fs.promises.open = realOpen; }
});

test('fix-up 3: an artifact result names itself by its url field; the text is scanned only without one', () => {
  const t = require('../transcript.js');
  assert.deepStrictEqual(t.artifactLinks(JSON.stringify({ title: 'Deck', url: 'https://claude.ai/artifact/own', note: 'see https://claude.ai/artifact/other and https://claude.ai/artifact/own' })),
    [{ url: 'https://claude.ai/artifact/own', title: 'Deck' }]);
  assert.deepStrictEqual(t.artifactLinks(JSON.stringify({ url: 'https://evil.example/artifact/x', note: 'https://claude.ai/artifact/decoy' })), [], 'a bad url field is not replaced by a scan');
  assert.deepStrictEqual(t.artifactLinks('Published https://claude.ai/artifact/a and https://claude.ai/artifact/a.'), [{ url: 'https://claude.ai/artifact/a', title: '' }]);
});
