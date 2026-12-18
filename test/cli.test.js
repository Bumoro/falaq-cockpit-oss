const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');
const { createClient } = require('../client');
const ROOT = path.join(__dirname, '..');
function run(env, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin/ck'), ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject); child.once('exit', code => resolve({ code, stdout, stderr })); child.stdin.end(input);
  });
}

test('CLI drives an isolated Cockpit, resolves names, pastes, safely approves, and reports exit codes', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-cli-test-'));
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const log = path.join(state, 'tmux.log'); const stub = path.join(state, 'tmux'); const screen = path.join(state, 'screen');
  for (const dir of ['sessions', 'codex-empty', 'antigravity-empty']) fs.mkdirSync(path.join(state, dir));
  fs.writeFileSync(screen, 'SCREEN-CONTENT\n──────\n❯ \n──────\n? for shortcuts\n');
  fs.writeFileSync(stub, `#!/bin/bash\necho "$@" >> "${log}"\nif [ "$1" = "capture-pane" ]; then cat "${screen}"; fi\nif [ "$1" = "load-buffer" ]; then cp "$4" "${state}/last-paste"; fi\nif [ "$1" = "list-sessions" ]; then printf 'ck-cli-test\\nck-cli-other\\nck-file-test\\n'; fi\nexit 0\n`, { mode: 0o755 });
  const config = path.join(state, 'hosts.json'); fs.writeFileSync(config, JSON.stringify({ default: 'test', hosts: { test: { url: base } } }), { mode: 0o600 });
  const env = { ...process.env, CK_CONFIG: config, CK_TOKEN: '', CK_HOST: '', COCKPIT_DIR: state, CK_PROJECTS_DIR: state, CK_REMOTE_PORT: '0', AGENT_DASHBOARD_PORT: String(port), CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_MODELS_DISABLE_REFRESH: '1',
    CK_CODEX_DIR: path.join(state, 'codex-empty'), CK_ANTIGRAVITY_DIR: path.join(state, 'antigravity-empty'),
    CK_OLLAMA_URL: `http://127.0.0.1:${await freePort()}`, CK_CCUSAGE_CMD: '/usr/bin/false', CK_LOCAL_LLM_BIN: '/usr/bin/false' };
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: 'ignore' });
  t.after(async () => { await stopServer(server); fs.rmSync(state, { recursive: true, force: true }); });
  await waitForServer(base, server);
  const cli = (...args) => run(env, args);
  const transcriptPath = path.join(state, 'approval.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cli-fixture', name: 'Bash', input: { command: 'printf fixture' } }] } }) + '\n');
  const session = (name, stateName = 'idle') => fs.writeFileSync(path.join(state, 'sessions', `${name}.json`), JSON.stringify({ sessionId: name, chatName: name, transcriptPath, state: stateName, lastActivityAt: Date.now(), model: 'haiku', cwd: state }));
  const created = await cli('new', 'hello', '--title', 'cli test', '--model', 'haiku', '--cwd', os.homedir(), '--json');
  assert.equal(created.code, 0, created.stderr); assert.equal(JSON.parse(created.stdout).name, 'ck-cli-test');
  const list = await cli('ls', '--json'); assert.equal(list.code, 0, list.stderr); assert.equal(JSON.parse(list.stdout)[0].name, 'ck-cli-test');
  assert.equal(JSON.parse(list.stdout)[0].session, null);
  session('ck-cli-test', 'running');
  const busy = await cli('say', 'cli-test', '.');
  assert.equal(busy.code, 6); assert.match(busy.stderr, /busy; use ck wait first, or --queue/);
  assert.equal((await cli('say', 'cli-test', '.', '--queue')).code, 0);
  session('ck-cli-test');
  const sent = await cli('say', 'cli-t', 'paragraph one\n\nparagraph two'); assert.equal(sent.code, 0, sent.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /paste-buffer -d -p -b ck-[a-f0-9]+ -t =ck-cli-test:0/);
  const stdin = await run(env, ['say', 'cli-test', '-'], 'from stdin'); assert.equal(stdin.code, 0, stdin.stderr);
  const delimiter = await cli('say', 'cli-test', '--', '--'); assert.equal(delimiter.code, 0, delimiter.stderr);
  assert.equal(fs.readFileSync(path.join(state,'last-paste'), 'utf8'), '--');
  assert.equal((await cli('approve', 'cli-test', '1')).code, 6);
  assert.equal((await cli('show', 'does-not-exist')).code, 4);
  assert.equal((await cli('kill', 'cli-test')).code, 2);
  for (const args of [['kill', 'cli-t', '--yes'], ['approve', 'cli-t', '1'], ['wrap', 'cli-t'], ['resume', 'cli-t']]) {
    const rejected = await cli(...args);
    assert.equal(rejected.code, 4, rejected.stderr); assert.match(rejected.stderr, /exact chat name/);
  }
  assert.equal((await cli('keys', 'cli-test', 'q')).code, 2);
  assert.equal((await cli('new', '--title', 'cli other', '--cwd', os.homedir())).code, 0);
  const ambiguous = await cli('show', 'cli'); assert.equal(ambiguous.code, 2); assert.match(ambiguous.stderr, /ck-cli-test/); assert.match(ambiguous.stderr, /ck-cli-other/);
  session('ck-cli-test', 'needs_you');
  fs.writeFileSync(screen, '────────────────────────\n Bash command\n printf fixture\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, always\n  3. No\n');
  // buildSessions caches for one second; ensure the prior empty snapshot expires.
  await new Promise(resolve => setTimeout(resolve, 1100));
  const client = createClient({ baseUrl: base, token: fs.readFileSync(path.join(state, '.token'), 'utf8').trim() });
  await assert.rejects(client.approve('ck-cli-test', 'Y'), { code: 'conflict' });
  await assert.rejects(client.approve('ck-cli-test', '9'), { code: 'conflict' });
  const shown = await cli('show', 'cli-test', '--json'); assert.equal(JSON.parse(shown.stdout).pending.options[0].key, '1');
  assert.match(JSON.parse(shown.stdout).pending.promptId, /^[a-f0-9]{16}$/);
  const before = fs.readFileSync(log, 'utf8').length;
  const blocked = await cli('say', 'cli-test', 'must not approve');
  assert.equal(blocked.code, 6); assert.match(blocked.stderr, /use ck approve/);
  const stale = await cli('approve', 'cli-test', '1', '--prompt', 'stale-id');
  assert.equal(stale.code, 6); assert.match(stale.stderr, /prompt changed/);
  const approved = await cli('approve', 'cli-test', 'yes', '--prompt', JSON.parse(shown.stdout).pending.promptId); assert.equal(approved.code, 0, approved.stderr);
  const repeated = await cli('approve', 'cli-test', '1'); assert.equal(repeated.code, 6, repeated.stderr); assert.match(repeated.stderr, /already answered/);
  const approvalLog = fs.readFileSync(log, 'utf8').slice(before);
  assert.match(approvalLog, /send-keys -t =ck-cli-test:0 -l 1\n/);
  assert.equal((approvalLog.match(/send-keys -t =ck-cli-test:0 -l 1\n/g) || []).length, 1);
  assert.doesNotMatch(approvalLog, /-l (Yes|9)/);
  const hosts = await cli('hosts', '--json'); assert.equal(JSON.parse(hosts.stdout)[0].reachable, true);
  fs.writeFileSync(screen, '\x1b[32mline one\x1b[0m\nline two\n');
  const read = await cli('read', 'cli-test', '--screen', '--last', '1', '--json'); assert.equal(JSON.parse(read.stdout), 'line two');
  // File create must omit the initial prompt, wait for a correlated session, then paste.
  const promptFile = path.join(state, 'prompt.txt'); fs.writeFileSync(promptFile, 'first\n\nsecond\n\nthird');
  fs.writeFileSync(screen, 'SCREEN-CONTENT\n──────\n❯ \n──────\n? for shortcuts\n');
  const beforeFile = fs.readFileSync(log, 'utf8').length;
  const fileCreate = cli('new', '--file', promptFile, '--title', 'file test', '--cwd', os.homedir(), '--ultracode', '--json');
  const deadline = Date.now() + 10000;
  while (!JSON.parse(fs.readFileSync(path.join(state, 'chats.json'), 'utf8')).some(c => c.name === 'ck-file-test')) {
    assert.ok(Date.now() < deadline, 'file chat was created'); await new Promise(resolve => setTimeout(resolve, 30));
  }
  fs.writeFileSync(path.join(state, 'sessions', 'ck-file-test.json'), JSON.stringify({sessionId:'ck-file-test',chatName:'ck-file-test',state:'running',startedAt:Date.now(),promptCount:0}));
  const fileResult = await fileCreate; assert.equal(fileResult.code, 0, fileResult.stderr);
  assert.equal(JSON.parse(fileResult.stdout).ultracode, true);
  assert.equal(fs.readFileSync(path.join(state, 'last-paste'), 'utf8'), 'ultracode\n\nfirst\n\nsecond\n\nthird');
  const fileLog = fs.readFileSync(log, 'utf8').slice(beforeFile);
  assert.equal((fileLog.match(/paste-buffer -d -p -b ck-[a-f0-9]+ -t =ck-file-test:0/g) || []).length, 1);
  assert.doesNotMatch(fileLog, /send-keys -t =ck-file-test:0 -l ultracode/);
  assert.equal((fileLog.match(/send-keys -t =ck-file-test:0 Enter/g) || []).length, 1);
  assert.equal((await cli('kill', 'cli-test', '--yes')).code, 0);
  assert.equal(JSON.parse((await cli('ls', '--json')).stdout).some(c => c.name === 'ck-cli-test'), false);
  await stopServer(server);
  const offline = await cli('ls', '--json'); assert.equal(offline.code, 5, offline.stderr);
});

test('hosts never sends the environment token to a remote alias, even with CK_TOKEN_HOST', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hosts-spy-'));
  const port = await freePort();
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.headers['x-cockpit-token']); res.end('[]'); });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); fs.rmSync(state, { recursive: true, force: true }); });
  const config = path.join(state, 'hosts.json');
  const tokenFile = path.join(state, 'remote.token');
  const host = { url: `http://localhost.:${port}` };
  const writeConfig = () => fs.writeFileSync(config, JSON.stringify({ default: 'remote', hosts: { remote: host } }));
  writeConfig();
  const env = { ...process.env, CK_CONFIG: config, COCKPIT_DIR: state, CK_TOKEN: 'private-env-token', CK_TOKEN_HOST: 'remote' };
  const first = await run(env, ['hosts', '--json']);
  assert.equal(first.code, 0, first.stderr); assert.equal(JSON.parse(first.stdout)[0].error, 'auth'); assert.deepEqual(seen, []);
  const unauthorized = await run({ ...env, CK_TOKEN_HOST: '' }, ['ls']);
  assert.equal(unauthorized.code, 3, unauthorized.stderr); assert.match(unauthorized.stderr, /tokenFile/); assert.deepEqual(seen, []);
  fs.writeFileSync(tokenFile, 'remote-file-token'); host.tokenFile = tokenFile; writeConfig();
  const configured = await run(env, ['hosts', '--json']);
  assert.equal(configured.code, 0, configured.stderr); assert.equal(JSON.parse(configured.stdout)[0].reachable, true);
  assert.deepEqual(seen, ['remote-file-token']);
});

test('new --file polls the shared readiness route and kills the orphan on refusal', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-new-file-'));
  const file = path.join(state, 'prompt.txt'); fs.writeFileSync(file, 'test prompt');
  const seen = []; let checks = 0, fail = false;
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    seen.push({ method:req.method, url:req.url, body });
    res.setHeader('Content-Type','application/json');
    if (req.url === '/api/chats') return res.end(JSON.stringify({name:'ck-file'}));
    if (req.method === 'DELETE') return res.end('{"ok":true}');
    if (body?.checkOnly && checks++ === 0) { res.statusCode = 409; return res.end('{"error":"busy"}'); }
    if (fail) { res.statusCode = 409; return res.end('{"error":"approval pending"}'); }
    res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const config = path.join(state,'hosts.json');
  fs.writeFileSync(config,JSON.stringify({default:'test',hosts:{test:{url:`http://127.0.0.1:${server.address().port}`}}}));
  t.after(async () => { await new Promise(resolve => {server.close(resolve);server.closeAllConnections();}); fs.rmSync(state,{recursive:true,force:true}); });
  const env = {...process.env,CK_CONFIG:config,CK_HOST:'',CK_TOKEN:'test-token'};
  const delivered = await run(env,['new','--file',file]);
  assert.equal(delivered.code,0,delivered.stderr);
  assert.equal(checks,2);
  assert.equal(seen.filter(r => r.body?.text === 'test prompt').length,1);
  fail = true;
  const refused = await run(env,['new','--file',file]);
  assert.equal(refused.code,6,refused.stderr);
  assert.match(refused.stderr,/approval pending; orphan chat killed/);
  assert.equal(seen.at(-1).method,'DELETE');
  assert.equal(seen.at(-1).url,'/api/chats/ck-file');
  assert.equal(seen.filter(r => r.body?.text === 'test prompt').length,1);
});
