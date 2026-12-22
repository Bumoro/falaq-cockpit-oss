const { stopServer, freePort, waitForServer } = require('./_server-helper');
const http = require('http');
const { TokenStore } = require('../security');
// files-routes.test.js — transcript-derived file listing and bounded, safe file delivery.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const DIR = path.join(__dirname, '..');
const PORT = 3941;
const BASE = `http://localhost:${PORT}`;
const result = (id, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } });
const write = (id, file, ts) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Write', input: { file_path: file } }] } });

test('files routes enforce transcript/file membership, bounds, types, and mediation', async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'ckfiles-proj-'));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ckfiles-state-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ckfiles-work-'));
  fs.mkdirSync(path.join(state, 'sessions'));
  const text = path.join(work, 'notes.md');
  const svg = path.join(work, 'unsafe.svg');
  const binary = path.join(work, 'unknown.bin');
  const large = path.join(work, 'large.txt');
  const missing = path.join(work, 'deleted.txt');
  const outside = path.join(os.tmpdir(), 'ckfiles-outside-' + Date.now() + '.txt');
  const link = path.join(work, 'escape.txt');
  fs.writeFileSync(text, '# hello');
  fs.writeFileSync(svg, '<svg onload="alert(1)"></svg>');
  fs.writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(large, Buffer.alloc(10 * 1024 * 1024 + 1, 65));
  fs.writeFileSync(outside, 'SECRET');
  fs.symlinkSync(outside, link);
  const tx = path.join(proj, 'good.jsonl');
  const rows = [
    write('text', text, '2026-08-18T10:00:00Z'), result('text'),
    write('svg', svg, '2026-08-18T10:01:00Z'), result('svg'),
    write('binary', binary, '2026-08-18T10:01:30Z'), result('binary'),
    write('large', large, '2026-08-18T10:02:00Z'), result('large'),
    write('missing', missing, '2026-08-18T10:03:00Z'), result('missing'),
    write('link', link, '2026-08-18T10:04:00Z'), result('link'),
  ];
  fs.writeFileSync(tx, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(state, 'sessions', 'good.json'), JSON.stringify({ sessionId: 'good', chatName: 'ck-files', cwd: work, transcriptPath: tx }));
  const jailed = path.join(state, 'outside-transcript.jsonl');
  fs.writeFileSync(jailed, JSON.stringify(write('x', text, '2026-08-18T10:00:00Z')) + '\n' + JSON.stringify(result('x')) + '\n');
  fs.writeFileSync(path.join(state, 'sessions', 'jailed.json'), JSON.stringify({ sessionId: 'jailed', chatName: 'ck-files', cwd: work, transcriptPath: jailed }));
  const pruned = path.join(proj, 'pruned.jsonl');
  fs.writeFileSync(pruned, [write('p', text, '2026-08-18T10:00:00Z'), result('p')].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([
    { name: 'ck-files', cwd: work, model: 'haiku', effort: 'low', provider: 'claude' },
    { name: 'ck-pruned', cwd: work, model: 'haiku', effort: 'low', provider: 'claude', transcriptPath: pruned },
    { name: 'ck-local', cwd: work, model: 'qwen:7b', effort: 'medium', provider: 'ollama', mediated: true },
  ]));

  const srv = spawn('node', [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(PORT), COCKPIT_DIR: state, CK_PROJECTS_DIR: proj, CK_TMUX_BIN: '/bin/echo' },
    stdio: 'ignore',
  });
  try {
    let token = '';
    for (let i = 0; i < 40 && !token; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      try { token = await (await fetch(`${BASE}/api/token`)).text(); } catch (e) {}
    }
    assert.ok(token, 'server did not become ready');
    const H = { 'x-cockpit-token': token };
    const filesUrl = (name, transcript) => `${BASE}/api/chats/${name}/files?path=${encodeURIComponent(transcript)}`;
    const fileUrl = (file, extra = '') => `${BASE}/api/chats/ck-files/file?path=${encodeURIComponent(tx)}&file=${encodeURIComponent(file)}${extra}`;

    const denied = await fetch(filesUrl('ck-files', tx));
    assert.equal(denied.status, 403);
    assert.match(denied.headers.get('content-type'), /application\/json/);
    assert.equal(denied.headers.get('x-content-type-options'), 'nosniff');
    const deniedFile = await fetch(fileUrl(text));
    assert.equal(deniedFile.status, 403);
    assert.match(deniedFile.headers.get('content-type'), /application\/json/);
    assert.equal(deniedFile.headers.get('x-content-type-options'), 'nosniff');

    const listRes = await fetch(filesUrl('ck-files', tx), { headers: H });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get('x-content-type-options'), 'nosniff');
    const list = await listRes.json();
    assert.deepStrictEqual(list.map(file => file.path), [link, missing, large, binary, svg, text]);
    assert.equal(list.find(file => file.path === text).exists, true);
    assert.equal(list.find(file => file.path === text).name, 'notes.md');
    assert.equal(list.find(file => file.path === text).size, 7);
    assert.equal(typeof list.find(file => file.path === text).mtime, 'number');
    assert.equal(list.find(file => file.path === missing).exists, false);
    assert.equal(list.find(file => file.path === link).exists, false);

    const prunedRes = await fetch(filesUrl('ck-pruned', pruned), { headers: H });
    assert.equal(prunedRes.status, 200, 'a chat whose session file was pruned still lists its files');
    assert.deepStrictEqual((await prunedRes.json()).map(file => file.path), [text]);
    assert.equal((await fetch(filesUrl('ck-files', pruned), { headers: H })).status, 404, 'another chat cannot borrow that transcript');

    const wrongMethod = await fetch(filesUrl('ck-files', tx), { method: 'POST', headers: H });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('x-content-type-options'), 'nosniff');
    assert.match(wrongMethod.headers.get('content-type'), /application\/json/);

    const unknown = await fetch(fileUrl(path.join(work, 'not-recorded.txt')), { headers: H });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get('x-content-type-options'), 'nosniff');

    const escaped = await fetch(fileUrl(link), { headers: H });
    assert.equal(escaped.status, 404);
    assert.doesNotMatch(await escaped.text(), /SECRET/);

    const tooLarge = await fetch(fileUrl(large), { headers: H });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.headers.get('x-content-type-options'), 'nosniff');
    assert.match((await tooLarge.json()).error, /too large to preview; open it on the Mac/i);

    const svgRes = await fetch(fileUrl(svg), { headers: H });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(svgRes.headers.get('content-disposition'), /^attachment;/);
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');

    const binaryRes = await fetch(fileUrl(binary), { headers: H });
    assert.equal(binaryRes.status, 200);
    assert.equal(binaryRes.headers.get('content-type'), 'application/octet-stream');
    assert.match(binaryRes.headers.get('content-disposition'), /^attachment;/);
    assert.equal(binaryRes.headers.get('x-content-type-options'), 'nosniff');

    const textRes = await fetch(fileUrl(text), { headers: H });
    assert.equal(textRes.status, 200);
    assert.match(textRes.headers.get('content-type'), /^text\/plain/);
    assert.equal(textRes.headers.get('content-disposition'), null);
    assert.equal(await textRes.text(), '# hello');
    const download = await fetch(fileUrl(text, '&download=1'), { headers: H });
    assert.match(download.headers.get('content-disposition'), /^attachment;/);

    const jailRes = await fetch(filesUrl('ck-files', jailed), { headers: H });
    assert.equal(jailRes.status, 404);
    const mediated = await fetch(filesUrl('ck-local', tx), { headers: H });
    assert.equal(mediated.status, 200);
    assert.deepStrictEqual(await mediated.json(), []);
  } finally {
    await stopServer(srv);
    fs.rmSync(state, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

const say = (uuid, text, ts) => ({ type: 'assistant', uuid, timestamp: ts, message: { content: [{ type: 'text', text }] } });
const edit = (id, file, ts) => ({ type: 'assistant', timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: file } }] } });

test('chat files: kinds, extra roots, secrets omitted, sandboxed HTML, auth gate', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckfiles2-')));
  const proj = path.join(base, 'projects'), state = path.join(base, 'state'), work = path.join(base, 'work'), audits = path.join(base, 'Audits');
  for (const dir of [proj, path.join(state, 'sessions'), path.join(work, 'src'), path.join(audits, 'x')]) fs.mkdirSync(dir, { recursive: true });
  const outside = path.join(os.tmpdir(), 'ckfiles2-outside-' + process.pid + '.md');
  fs.writeFileSync(outside, 'OUTSIDE');
  const report = path.join(work, 'report.md'), code = path.join(work, 'src', 'a.js');
  const pdf = path.join(audits, 'x', 'REPORT.pdf'), page = path.join(audits, 'x', 'index.html');
  fs.writeFileSync(report, '# Report\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  fs.writeFileSync(code, 'const a = 1;\n');
  fs.writeFileSync(pdf, '%PDF-1.4\n%%EOF\n');
  fs.writeFileSync(page, '<h1>Hi</h1><script>alert(1)</script><img src=x onerror="alert(2)">');
  for (const secret of ['.env', 'id_ed25519', 'tokens.json']) fs.writeFileSync(path.join(work, secret), 'SECRET');
  fs.symlinkSync('/etc/hosts', path.join(work, 'link'));
  const evil = path.join(work, 'evil.html'), fakePdf = path.join(work, 'report.pdf'), fakePng = path.join(work, 'x.png');
  fs.writeFileSync(evil, '<script>fetch("/api/token")</script>');
  fs.symlinkSync(evil, fakePdf);
  fs.symlinkSync(evil, fakePng);
  const blocked = ['.env', 'id_ed25519', 'tokens.json', 'link'].map(name => path.join(work, name));
  const rows = [
    write('w-report', report, '2026-12-04T10:00:00Z'), result('w-report'),
    edit('e-code', code, '2026-12-04T10:01:00Z'), result('e-code'),
    write('w-out', outside, '2026-12-04T10:02:00Z'), result('w-out'),
    ...blocked.flatMap((file, i) => [write('w-s' + i, file, '2026-12-04T10:03:0' + i + 'Z'), result('w-s' + i)]),
    write('w-fake', fakePdf, '2026-12-04T10:04:00Z'), result('w-fake'),
    write('w-fakepng', fakePng, '2026-12-04T10:04:30Z'), result('w-fakepng'),
    say('m-1', 'Done. Report: `' + pdf + '` and [the page](' + page + '). Also /etc/hosts and `' + path.join(audits, 'missing.md') + '`.', '2026-12-04T10:05:00Z'),
  ];
  const tx = path.join(proj, 'chat.jsonl');
  fs.writeFileSync(tx, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(state, 'sessions', 's.json'), JSON.stringify({ sessionId: 's', chatName: 'ck-files', cwd: work, transcriptPath: tx }));
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-files', cwd: work, model: 'haiku', effort: 'low', provider: 'claude' }]));
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ files: { extraRoots: [audits] }, update: { check: false, auto: false }, notify: { enabled: false } }));
  const tokens = new TokenStore(state);
  const peer = tokens.mint('peer', 'files-peer').token, hermes = tokens.mint('hermes', 'files-hermes').token;
  const port = await freePort(), remotePort = await freePort();
  const srv = spawn(process.execPath, [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(remotePort), CK_ALLOWED_HOSTS: 'files.test.ts.net', COCKPIT_DIR: state, CK_PROJECTS_DIR: proj, CK_TMUX_BIN: '/bin/echo', CK_CCUSAGE_CMD: '/usr/bin/false' },
    stdio: 'ignore',
  });
  t.after(async () => { await stopServer(srv); fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(outside, { force: true }); });
  const BASE2 = `http://127.0.0.1:${port}`;
  await waitForServer(BASE2, srv);
  const token = await (await fetch(`${BASE2}/api/token`)).text();
  const H = { 'x-cockpit-token': token };
  const q = `path=${encodeURIComponent(tx)}`;
  const filesUrl = `${BASE2}/api/chats/ck-files/files?${q}`;
  const fileUrl = (file, extra = '') => `${BASE2}/api/chats/ck-files/file?${q}&file=${encodeURIComponent(file)}${extra}`;

  const listResponse = await fetch(filesUrl, { headers: H });
  const all = await listResponse.json();
  assert.equal(listResponse.headers.get('x-files-total'), null, 'only a cut list reports a total');
  // A symlink whose name and target types disagree is listed and served download-only.
  for (const disguised of [fakePdf, fakePng]) {
    assert.equal(all.find(f => f.path === disguised).type, 'download', disguised);
    const r = await fetch(fileUrl(disguised), { headers: H });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream');
    assert.match(r.headers.get('content-disposition'), /^attachment;/);
  }
  const list = all.filter(f => ![fakePdf, fakePng].includes(f.path));
  assert.deepStrictEqual(list.map(f => [f.name, f.kind, f.exists]), [
    ['index.html', 'mentioned', true], ['REPORT.pdf', 'mentioned', true], ['link', 'created', false], [path.basename(outside), 'created', false],
    ['a.js', 'edited', true], ['report.md', 'created', true],
  ]);
  assert.equal(list.find(f => f.name === 'link').reason, 'outside');
  assert.equal(list.find(f => f.path === outside).reason, 'outside');
  assert.deepStrictEqual(list.find(f => f.name === 'REPORT.pdf').events, [{ kind: 'mentioned', ref: 'm-1', ts: '2026-12-04T10:05:00Z' }]);
  assert.deepStrictEqual(list.find(f => f.name === 'report.md').events, [{ kind: 'created', ref: 'w-report', ts: '2026-12-04T10:00:00Z' }]);
  assert.deepStrictEqual(list.map(f => f.type), ['html', 'pdf', 'download', 'markdown', 'text', 'markdown']);
  for (const file of [...blocked, outside, '/etc/hosts']) {
    assert.ok(!list.some(f => f.path === file && f.exists), file + ' must not be readable in the list');
    const r = await fetch(fileUrl(file), { headers: H });
    assert.equal(r.status, 404, file);
    assert.doesNotMatch(await r.text(), /SECRET|OUTSIDE|localhost/);
  }
  assert.ok(!list.some(f => blocked.slice(0, 3).includes(f.path)), 'secrets are omitted, not listed');

  const html = await fetch(fileUrl(page), { headers: H });
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(html.headers.get('content-security-policy'), "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:");
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  const pdfRes = await fetch(fileUrl(pdf), { headers: H });
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('content-disposition'), null);
  assert.match((await fetch(fileUrl(pdf, '&download=1'), { headers: H })).headers.get('content-disposition'), /^attachment; filename="REPORT.pdf"/);
  assert.equal(await (await fetch(fileUrl(report), { headers: H })).text(), fs.readFileSync(report, 'utf8'));

  assert.equal((await fetch(filesUrl)).status, 403);
  assert.equal((await fetch(fileUrl(report))).status, 403);
  for (const [scope, bearer] of [['peer', peer], ['hermes', hermes]]) {
    for (const url of [filesUrl, fileUrl(report)]) {
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + bearer } });
      assert.ok([401, 403].includes(r.status), scope + ' ' + r.status);
      assert.doesNotMatch(await r.text(), /Report/);
    }
  }
  const remote = url => new Promise((resolve, reject) => {
    const u = new URL(url);
    http.get({ host: '127.0.0.1', port: remotePort, path: u.pathname + u.search, headers: { Host: 'files.test.ts.net', 'x-cockpit-token': token } }, res => {
      let body = ''; res.on('data', c => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  for (const url of [filesUrl, fileUrl(report)]) {
    const r = await remote(url);
    assert.equal(r.status, 401, 'unpaired remote ' + url);
    assert.doesNotMatch(r.body, /Report/);
  }
});

test('chat files over HTTP: uploads list, video streams in ranges behind a file ticket, artifact links', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ckfiles3-')));
  const proj = path.join(base, 'projects'), state = path.join(base, 'state'), work = path.join(base, 'work');
  for (const dir of [proj, path.join(state, 'sessions'), work]) fs.mkdirSync(dir, { recursive: true });
  const video = path.join(work, 'out.mp4'), size = 11 * 1024 * 1024, now = new Date().toISOString();
  fs.writeFileSync(video, Buffer.alloc(size, 3));
  const tx = path.join(proj, 'v.jsonl');
  fs.writeFileSync(tx, [
    { type: 'assistant', timestamp: now, message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ffmpeg -i in.mov out.mp4 && ls /etc' } }] } }, result('b'),
    { type: 'assistant', timestamp: now, message: { content: [{ type: 'tool_use', id: 'a', name: 'mcp__claude-artifacts__publish_files', input: {} }] } },
    { type: 'user', timestamp: now, message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: '{"title":"Deck","url":"https://claude.ai/artifact/d1"}' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(state, 'sessions', 'v.json'), JSON.stringify({ sessionId: 'v', chatName: 'ck-vid', cwd: work, transcriptPath: tx }));
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([
    { name: 'ck-vid', cwd: work, model: 'haiku', effort: 'low', provider: 'claude' },
    { name: 'ck-other', cwd: work, model: 'haiku', effort: 'low', provider: 'claude' },
  ]));
  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(DIR, 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: String(await freePort()), COCKPIT_DIR: state, CK_PROJECTS_DIR: proj, CK_TMUX_BIN: '/bin/echo', CK_CCUSAGE_CMD: '/usr/bin/false' },
    stdio: 'ignore',
  });
  t.after(async () => { await stopServer(srv); fs.rmSync(base, { recursive: true, force: true }); });
  const B = `http://127.0.0.1:${port}`;
  await waitForServer(B, srv);
  const H = { 'x-cockpit-token': await (await fetch(`${B}/api/token`)).text() };
  const post = (chat, filename) => fetch(`${B}/api/chats/${chat}/upload`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ filename, dataBase64: Buffer.from('img').toString('base64') }) });
  const mine = (await (await post('ck-vid', 'phone.png')).json()).path;
  assert.equal((await post('ck-other', 'theirs.png')).status, 200);

  const q = `path=${encodeURIComponent(tx)}`;
  const list = await (await fetch(`${B}/api/chats/ck-vid/files?${q}`, { headers: H })).json();
  assert.deepStrictEqual(list.map(f => [f.name, f.kind, f.type]).sort(), [
    ['Deck', 'artifact', 'link'], ['out.mp4', 'command', 'video'], ['phone.png', 'uploaded', 'image'],
  ].sort());
  assert.equal(list.find(f => f.kind === 'artifact').path, 'https://claude.ai/artifact/d1');
  assert.equal((await fetch(`${B}/api/chats/ck-vid/file?${q}&file=${encodeURIComponent(mine)}`, { headers: H })).status, 200);
  const borrowed = await (await fetch(`${B}/api/chats/ck-other/files?${q}`, { headers: H })).json();
  assert.ok(!borrowed.some(f => f.kind === 'uploaded'), 'another chat route with this transcript gets no uploads root');
  assert.equal((await fetch(`${B}/api/chats/ck-other/file?${q}&file=${encodeURIComponent(mine)}`, { headers: H })).status, 404);

  const fileUrl = file => `${B}/api/chats/ck-vid/file?${q}&file=${encodeURIComponent(file)}`;
  const ticketUrl = file => fileUrl(file).replace('/file?', '/ticket?');
  assert.equal((await fetch(ticketUrl(video))).status, 403, 'minting needs the token');
  assert.equal((await fetch(ticketUrl(path.join(work, 'nope.mp4')), { headers: H })).status, 404, 'only for a listed file');
  const { ticket } = await (await fetch(ticketUrl(video), { headers: H })).json();
  const ranged = await fetch(fileUrl(video) + '&t=' + ticket, { headers: { Range: 'bytes=1000-1999' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-type'), 'video/mp4');
  assert.equal(ranged.headers.get('content-range'), `bytes 1000-1999/${size}`);
  assert.equal(ranged.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await ranged.arrayBuffer()).byteLength, 1000);
  const whole = await fetch(fileUrl(video) + '&t=' + ticket);
  assert.equal(whole.status, 200);
  assert.equal(Number(whole.headers.get('content-length')), size);
  assert.equal((await whole.arrayBuffer()).byteLength, size);
  assert.equal((await fetch(fileUrl(video) + '&t=' + ticket, { headers: { Range: `bytes=${size}-` } })).status, 416);
  assert.equal((await fetch(fileUrl(mine) + '&t=' + ticket)).status, 403, 'a ticket opens only its own file');
  assert.equal((await fetch(`${B}/api/chats/ck-other/file?${q}&file=${encodeURIComponent(video)}&t=${ticket}`)).status, 403, 'and only in its own chat');
  assert.equal((await fetch(`${B}/api/chats/ck-vid/files?${q}&t=${ticket}`)).status, 403, 'and never the list');
  assert.equal((await fetch(ticketUrl(video) + '&t=' + ticket)).status, 403, 'a ticket cannot mint another ticket');
});
