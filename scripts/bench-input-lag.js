#!/usr/bin/env node
'use strict';
// Input-lag benchmark: an isolated Cockpit seeded at live size (events.jsonl 4 MB, audit.jsonl 1.1 MB,
// 300 Codex rollouts, 50 session cards, 4 tmux chats on a private `tmux -L` socket), polled like an
// open /live tab. Never touches the live server, ~/.codex/sessions or the default tmux socket.
//
//   node scripts/bench-input-lag.js [--src DIR] [--secs 60] [--out DIR] [--e2e]   (--e2e needs --secs >= 15)
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const SRC = path.resolve(arg('src', path.join(__dirname, '..', 'src')));
const SECS = Number(arg('secs', 60));
const OUT = path.resolve(arg('out', fs.mkdtempSync(path.join(os.tmpdir(), 'ck-bench-out-'))));
const E2E = process.argv.includes('--e2e');
const REAL_TMUX = fs.existsSync('/opt/homebrew/bin/tmux') ? '/opt/homebrew/bin/tmux' : 'tmux';
const CHATS = ['ck-bench-cat', 'ck-bench-busy', 'ck-bench-idle', 'ck-bench-codex'];
// Waiting Claude chats; the tmux wrapper fakes a 30 ms permission-pane capture for each.
const WAITING = Array.from({ length: 6 }, (_, i) => 'ck-bench-wait-' + (i + 1));
const PERMISSION_PANE = path.join(__dirname, '..', 'test', 'fixtures', 'dialogs', 'bash-v2.1.289.txt');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function writeLines(file, targetBytes, make) {
  const fd = fs.openSync(file, 'w');
  let bytes = 0;
  for (let i = 0; bytes < targetBytes; i++) { const line = JSON.stringify(make(i)) + '\n'; fs.writeSync(fd, line); bytes += line.length; }
  fs.closeSync(fd);
}

function seed(dir, codexRoot) {
  const now = Date.now();
  const sessionIds = Array.from({ length: 50 }, (_, i) => `bench-${String(i).padStart(2, '0')}-${(i * 7919).toString(16)}`);
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  // The first 10 sessions are live with 3 MB transcripts of edits (duplicate detection and purpose
  // titles parse these); the rest are 40 KB.
  const ts = n => new Date(now - Math.max(0, 6000 - n) * 500).toISOString();
  sessionIds.forEach((sessionId, i) => {
    const transcriptPath = path.join(dir, 'transcripts', sessionId + '.jsonl');
    writeLines(transcriptPath, i < 10 ? 3 * 1024 * 1024 : 40 * 1024, n => n % 4 === 0
      ? { type: 'user', timestamp: ts(n), message: { role: 'user', content: 'Please continue with item ' + n + ' of the cockpit refactor' } }
      : n % 4 === 1
        ? { type: 'assistant', timestamp: ts(n), message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'tool_use', id: 'tu' + n, name: 'Edit', input: { file_path: `src/file-${n % 37}.js`, old_string: 'a'.repeat(200), new_string: 'b'.repeat(200) } }], usage: { input_tokens: 1000 + n, cache_read_input_tokens: 20000, output_tokens: 50 } } }
        : n % 4 === 2
          ? { type: 'user', timestamp: ts(n), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu' + (n - 1), content: 'ok '.repeat(100) }] } }
          : { type: 'assistant', timestamp: ts(n), message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'Working on step ' + n + ' '.repeat(80) }], usage: { input_tokens: 1000 + n, cache_read_input_tokens: 20000, output_tokens: 50 } } });
    const chatName = i < 3 ? CHATS[i] : undefined;
    fs.writeFileSync(path.join(dir, 'sessions', sessionId + '.json'), JSON.stringify({
      sessionId, cwd: path.join(os.homedir(), 'project-' + (i % 5)), state: i < 10 || i % 5 === 0 ? 'running' : 'idle', startedAt: now - 3600e3,
      lastActivityAt: i < 10 ? now : now - i * 60e3, transcriptPath, lastPrompt: 'Please continue with the cockpit refactor ' + i, ...(chatName ? { chatName } : {}),
    }));
  });
  writeLines(path.join(dir, 'events.jsonl'), 4 * 1024 * 1024, i => {
    const sessionId = sessionIds[i % 50], timestamp = now - 7 * 86400e3 + i * 30e3;
    if (i % 50 === 1) return { type: 'agent_spawn', agent: 'Explore', sessionId, timestamp, description: 'look around' };
    if (i % 40 === 2) return { type: 'task_create', task: 'Task ' + i, description: 'bench task ' + i, sessionId, timestamp };
    if (i % 40 === 3) return { type: 'task_update', taskId: String(1 + (i % 7)), status: 'completed', sessionId, timestamp };
    return { type: 'tool_call', tool: ['Bash', 'Read', 'Edit', 'Grep'][i % 4], sessionId, timestamp, agent: 'main', input: { command: 'echo ' + 'x'.repeat(120) } };
  });
  writeLines(path.join(dir, 'audit.jsonl'), 1.1 * 1024 * 1024, i => ({
    ts: new Date(now - (20000 - i) * 1000).toISOString(), scope: i % 3 ? 'hermes' : 'peer', tool: ['cockpit_list', 'cockpit_status', 'cockpit_read'][i % 3],
    status: 'ok', ms: 12, chat: 'ck-bench-idle', host: 'mini', basis: 'autonomous', args: { detail: 'y'.repeat(60) },
  }));
  const codexRun = path.join(dir, 'codex-run', 'run-bench');
  fs.mkdirSync(codexRun, { recursive: true });
  const instructions = 'You are Codex. '.repeat(1500);
  for (let i = 0; i < 300; i++) {
    const day = new Date(now - (i % 2) * 86400e3);
    const dd = path.join(codexRoot, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    fs.mkdirSync(dd, { recursive: true });
    const id = `0199${String(i).padStart(4, '0')}-0000-7000-8000-${String(i).padStart(12, '0')}`;
    const file = path.join(dd, `rollout-${day.toISOString().slice(0, 19).replace(/:/g, '-')}-${id}.jsonl`);
    const cwd = i === 0 ? codexRun : path.join(os.homedir(), 'project-' + (i % 20));
    const lines = [{ timestamp: day.toISOString(), type: 'session_meta', payload: { id, cwd, originator: 'codex_cli_rs', source: 'cli', base_instructions: { text: instructions } } }];
    for (let n = 0; n < 200; n++) lines.push({ timestamp: day.toISOString(), type: 'event_msg', payload: n % 2 ? { type: 'agent_message', message: 'Done with ' + n + ' '.repeat(200) } : { type: 'user_message', message: 'Do item ' + n } });
    // Lifetime token odometer records, read by the usage refresh's Codex block total.
    for (let n = 0; n < 100; n++) lines.push({ timestamp: new Date(now - (100 - n) * 60e3).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 1000 * (n + 1) }, last_token_usage: { total_tokens: 900 }, model_context_window: 272000 }, rate_limits: { primary: { used_percent: 10 } } } });
    fs.writeFileSync(file, lines.map(o => JSON.stringify(o)).join('\n') + '\n');
    const mtime = new Date(now - (i < 5 ? 30e3 : 3600e3 + i * 1000));
    fs.utimesSync(file, mtime, mtime);
  }
  // hostId enables the 2 s Hermes event observer the live laptop runs; no peers, so nothing leaves this host.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hostId: 'laptop', remotePort: 0, update: { check: false, auto: false }, notify: { enabled: false } }));
  const chat = (name, extra) => ({ name, provider: 'claude', cwd: os.homedir(), model: 'opus', effort: 'medium', createdAt: now - 600e3, title: name, ...extra });
  const ollama = ['ck-bench-ollama-1', 'ck-bench-ollama-2', 'ck-bench-ollama-3'];
  fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
    chat('ck-bench-cat'), chat('ck-bench-busy'), chat('ck-bench-idle'), chat('ck-bench-codex', { provider: 'codex', cwd: codexRun, model: 'gpt-5.5' }),
    ...ollama.map(name => chat(name, { provider: 'ollama', mediated: true, model: 'qwen-bench' })),
    ...WAITING.map(name => chat(name)),
  ]));
  WAITING.forEach((chatName, i) => fs.writeFileSync(path.join(dir, 'sessions', 'wait-' + i + '.json'), JSON.stringify({
    sessionId: 'wait-' + i, chatName, cwd: os.homedir(), state: 'needs_you', startedAt: now - 600e3, lastActivityAt: now,
    needsYou: { notification_type: 'permission_prompt', at: now - i * 1000, message: 'Claude needs your permission to use Bash' },
  })));
  fs.mkdirSync(path.join(dir, 'ollama-chats'));
  for (const name of ollama) writeLines(path.join(dir, 'ollama-chats', name + '.jsonl'), 2 * 1024 * 1024, n => n % 2
    ? { role: 'assistant', content: 'Reply ' + n + ' '.repeat(300), ts: new Date(now - (20000 - n) * 1000).toISOString(), tokens: { prompt: 1000 + n, eval: 100 } }
    : { role: 'user', content: 'Question ' + n, ts: new Date(now - (20000 - n) * 1000).toISOString() });
  // ccusage stand-in: an active 5-hour block (so the Codex block total is computed) and weekly rows.
  const ccusage = path.join(dir, 'ccusage');
  const block = { blocks: [{ isActive: true, startTime: new Date(now - 2 * 3600e3).toISOString(), endTime: new Date(now + 3 * 3600e3).toISOString(), totalTokens: 1000,
    modelBreakdowns: [{ modelName: 'claude-opus', inputTokens: 10, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0 }] }] };
  const weekly = { weekly: [{ week: new Date(now).toISOString().slice(0, 10), totalTokens: 1000, modelBreakdowns: [] }] };
  fs.writeFileSync(ccusage, `#!/bin/sh\nif [ "$1" = blocks ]; then echo '${JSON.stringify(block)}'; else echo '${JSON.stringify(weekly)}'; fi\n`, { mode: 0o755 });
}

function startTmux(sock, tmuxDir) {
  const t = args => execFileSync(REAL_TMUX, ['-L', sock, ...args], { env: { ...process.env, TMUX_TMPDIR: tmuxDir, TMUX: '' }, stdio: 'ignore' });
  t(['new-session', '-d', '-s', 'ck-bench-cat', '-x', '220', '-y', '50', 'cat']);
  t(['new-session', '-d', '-s', 'ck-bench-busy', '-x', '220', '-y', '200', 'while :; do date; sleep 0.2; done']);
  t(['new-session', '-d', '-s', 'ck-bench-idle', '-x', '220', '-y', '200', 'cat']);
  t(['new-session', '-d', '-s', 'ck-bench-codex', '-x', '220', '-y', '200', 'cat']);
  for (const name of WAITING) t(['new-session', '-d', '-s', name, '-x', '220', '-y', '200', 'cat']);
  return () => { try { t(['kill-server']); } catch (_) {} };
}

function request(port, pathname, { token, method = 'GET', body } = {}) {
  return new Promise(resolve => {
    const started = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: {
      ...(token ? { 'x-cockpit-token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, ms: Number(process.hrtime.bigint() - started) / 1e6, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', () => resolve({ status: 0, ms: Number(process.hrtime.bigint() - started) / 1e6, body: '' }));
    if (body) req.write(body);
    req.end();
  });
}

// One simulated /live tab: the 2 s tick set, /api/fleet, hermes activity every 10 s, /frame every 1 s.
function livePoller(port, token, stopAt) {
  const tick = ['/api/sessions', '/api/usage', '/api/watchers', '/api/workers', '/api/events', '/api/duplicates', '/api/notify'];
  const loop = async (everyMs, fn) => { while (Date.now() < stopAt) { const t = Date.now(); await fn(); await sleep(Math.max(0, everyMs - (Date.now() - t))); } };
  return Promise.all([
    loop(2000, () => Promise.all([...tick.map(p => request(port, p)), request(port, '/api/chats', { token }), request(port, '/api/fleet', { token })])),
    loop(10000, () => request(port, '/api/hermes/activity', { token })),
    loop(1000, () => request(port, '/api/chats/ck-bench-busy/frame', { token })),
  ]);
}

async function probe(port, stopAt) {
  const samples = [];
  while (Date.now() < stopAt) {
    const r = await request(port, '/api/models');
    samples.push([Date.now(), r.ms]);
    await sleep(10);
  }
  return samples;
}

const quantile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))] : NaN;
function summarize(values) {
  const v = [...values].sort((a, b) => a - b);
  return { n: v.length, p50: +quantile(v, 0.5).toFixed(1), p90: +quantile(v, 0.9).toFixed(1), p99: +quantile(v, 0.99).toFixed(1), max: +(v.at(-1) || 0).toFixed(1),
    over50: v.filter(x => x > 50).length, over150: v.filter(x => x > 150).length };
}

// Longest contiguous non-idle sample runs after warm-up, attributed to the deepest Cockpit frames.
function busyRuns(profileFile, skipMs) {
  const p = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const byId = new Map(p.nodes.map(n => [n.id, n])), parent = new Map();
  for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const name = n => `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`;
  const runs = [];
  let run = null, t = p.startTime;
  for (let i = 0; i < p.samples.length; i++) {
    t += p.timeDeltas[i];
    const n = byId.get(p.samples[i]), dt = p.timeDeltas[i] / 1000;
    if (['(idle)', '(program)'].includes(n.callFrame.functionName)) { if (run) runs.push(run); run = null; continue; }
    if (!run) run = { at: (t - p.startTime) / 1000, ms: 0, stacks: new Map() };
    run.ms += dt;
    const chain = [];
    for (let cur = n.id; cur; cur = parent.get(cur)) { const x = byId.get(cur); if (x.callFrame.url.startsWith('file://' + SRC) || x.callFrame.url.startsWith(SRC)) chain.push(name(x)); }
    const key = chain.slice(-4).reverse().join(' > ') || name(n);
    run.stacks.set(key, (run.stacks.get(key) || 0) + dt);
  }
  if (run) runs.push(run);
  return runs.filter(r => r.at >= skipMs).sort((a, b) => b.ms - a.ms).slice(0, 10)
    .map(r => ({ ms: +r.ms.toFixed(1), at: +(r.at / 1000).toFixed(1), top: [...r.stacks].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${v.toFixed(0)}ms ${k}`) }));
}

// The browser is launched and closed outside the measured window: it shares this process with the
// probe, and Chromium start-up would otherwise show up as probe latency.
async function openTypingPage(port) {
  const { chromium } = require(require.resolve('playwright', { paths: [process.cwd(), '/opt/homebrew/lib/node_modules'] }));
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/live`);
  await page.waitForFunction(() => typeof TOKEN === 'string' && TOKEN && Array.isArray(chatsCache) && chatsCache.length, null, { timeout: 20000 });
  await page.evaluate(() => openPanel('ck-bench-cat', 'claude'));
  await page.waitForFunction(() => document.getElementById('screen').textContent.length > 0, null, { timeout: 10000 }).catch(() => {});
  await page.evaluate(() => {
    window.__echo = { typed: '', pressed: [], seen: [] };
    const el = document.getElementById('screen');
    el.addEventListener('keydown', e => { if (e.key.length === 1) { window.__echo.typed += e.key; window.__echo.pressed.push(performance.now()); } }, true);
    new MutationObserver(() => {
      const text = el.textContent, s = window.__echo;
      while (s.seen.length < s.typed.length && text.includes(s.typed.slice(0, s.seen.length + 1))) s.seen.push(performance.now());
    }).observe(el, { childList: true, subtree: true, characterData: true });
    el.focus();
  });
  return {
    async type() {
      // Type after a third of the window so typing overlaps steady-state polling; 30 keys take ~5 s.
      await sleep(SECS * 1000 / 3);
      const text = 'zqxjkvbpwmyfhgtcdlnrsueoai7395';
      for (const ch of text) { await page.keyboard.press(ch); await sleep(150); }
      await page.waitForFunction(n => window.__echo.seen.length >= n, text.length, { timeout: 15000 }).catch(() => {});
      const { pressed, seen } = await page.evaluate(() => window.__echo);
      return { typed: text.length, echoed: seen.length, latency: summarize(seen.map((t, i) => t - pressed[i])), ms: seen.map((t, i) => +(t - pressed[i]).toFixed(1)) };
    },
    close: () => browser.close(),
  };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-bench-state-'));
  const tmuxDir = fs.mkdtempSync('/tmp/ckb.');
  const sock = 'ckbench' + process.pid;
  const codexRoot = path.join(scratch, 'codex-sessions');
  seed(scratch, codexRoot);
  const tmuxWrapper = path.join(scratch, 'tmux');
  fs.writeFileSync(tmuxWrapper, `#!/bin/sh\nunset TMUX TMUX_PANE\n` +
    `case "$*" in *capture-pane*=ck-bench-wait-*) sleep 0.03; cat '${PERMISSION_PANE}'; exit 0;; esac\n` +
    `TMUX_TMPDIR='${tmuxDir}' exec '${REAL_TMUX}' -L '${sock}' "$@"\n`, { mode: 0o755 });
  const launchctl = path.join(scratch, 'launchctl-not-found');
  fs.writeFileSync(launchctl, '#!/bin/sh\nexit 113\n', { mode: 0o755 });
  const stopTmux = startTmux(sock, tmuxDir);
  const port = await freePort();
  // Ollama stand-in: one loaded model, so the 2.5 s Ollama session refresh computes mediated context.
  const ollamaServer = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ models: [{ name: 'qwen-bench', context_length: 32768 }] })); });
  await new Promise(resolve => ollamaServer.listen(0, '127.0.0.1', resolve));
  const ollamaPort = ollamaServer.address().port;
  const profDir = path.join(OUT, 'cpuprofile');
  const env = { ...process.env, COCKPIT_DIR: scratch, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_TMUX_BIN: tmuxWrapper,
    TMUX_TMPDIR: tmuxDir, CK_CODEX_DIR: codexRoot, CK_LAUNCHCTL: launchctl, CK_MODELS_DISABLE_REFRESH: '1',
    CK_MODELS_CACHE: path.join(scratch, 'none.json'), CK_CODEX_BIN: path.join(scratch, 'no-codex'), CK_AGY_BIN: path.join(scratch, 'no-agy'),
    CK_CODEX_MODELS_CACHE: path.join(scratch, 'none2.json'), CK_CODEX_CONFIG: path.join(scratch, 'none.toml'),
    CK_CCUSAGE_CMD: path.join(scratch, 'ccusage'), CK_LOCAL_LLM_BIN: '/usr/bin/false', CK_PROJECTS_DIR: path.join(scratch, 'transcripts'),
    CK_OLLAMA_URL: `http://127.0.0.1:${ollamaPort}` };
  for (const key of ['TMUX', 'TMUX_PANE', 'CK_CHAT', 'CK_LAUNCHD', 'CK_TEST_MODE']) delete env[key];
  const spawnedAt = Date.now();
  const logFd = fs.openSync(path.join(OUT, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--cpu-prof', '--cpu-prof-dir', profDir, path.join(SRC, 'server.js')], { env, stdio: ['ignore', 'ignore', logFd] });
  fs.closeSync(logFd);
  const exited = new Promise(resolve => server.once('exit', resolve));
  try {
    let token = '';
    for (const deadline = Date.now() + 20000; !token; await sleep(100)) {
      if (Date.now() > deadline || server.exitCode !== null) throw new Error('server did not start; see ' + path.join(OUT, 'server.log'));
      const r = await request(port, '/api/token');
      if (r.status === 200) token = r.body.trim();
    }
    const page = E2E ? await openTypingPage(port) : null;
    const warmUntil = Date.now() + 5000;
    await livePoller(port, token, warmUntil);
    const loadStartMs = Date.now() - spawnedAt;
    const stopAt = Date.now() + SECS * 1000;
    const [samples, , e2e] = await Promise.all([probe(port, stopAt), livePoller(port, token, stopAt), page ? page.type() : null]);
    if (page) await page.close();
    const stalls = samples.filter(([, ms]) => ms > 50).map(([at, ms]) => ({ at: new Date(at).toISOString().slice(11, 23), ms: +ms.toFixed(0) }));
    server.kill('SIGTERM');
    await exited;
    const prof = fs.readdirSync(profDir).filter(f => f.endsWith('.cpuprofile')).map(f => path.join(profDir, f))[0];
    const result = { src: SRC, secs: SECS, probe: summarize(samples.map(s => s[1])), stalls: stalls.slice(0, 40), e2e,
      busyRuns: prof ? busyRuns(prof, loadStartMs) : null, profile: prof };
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    console.log('evidence:', OUT);
  } finally {
    if (server.exitCode === null) { server.kill('SIGTERM'); await exited; }
    stopTmux();
    ollamaServer.close();
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(tmuxDir, { recursive: true, force: true });
  }
}

main().catch(e => { console.error(e); process.exit(1); });
