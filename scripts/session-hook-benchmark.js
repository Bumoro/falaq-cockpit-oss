#!/usr/bin/env node
// Disposable real-process benchmark; never reads or writes live Cockpit state.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const hook = path.resolve(__dirname, '../src/session-hook.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hook-bench-'));
const load = Number(process.argv.find(a => a.startsWith('--load='))?.split('=')[1] || 0);
const workers = [];
const uptime = () => execFileSync('/usr/bin/uptime', { encoding: 'utf8' }).trim();
function invoke(event, extra = {}, args = [hook], extraEnv = {}) {
  const start = performance.now();
  const child = spawn(process.execPath, args, { env: { ...process.env, COCKPIT_DIR: dir, ...extraEnv }, stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', c => err += c);
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ session_id: 'bench', hook_event_name: event, tool_name: 'Read', ...extra }));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(performance.now() - start) : reject(new Error(err)));
  });
}
function report(name, times, before) {
  times.sort((a, b) => a - b);
  console.log(JSON.stringify({ name, n: times.length, p50: +times[Math.ceil(times.length * .5) - 1].toFixed(2),
    p95: +times[Math.ceil(times.length * .95) - 1].toFixed(2), max: +times.at(-1).toFixed(2), uptimeBefore: before, uptimeAfter: uptime() }));
}
(async () => {
  console.log(JSON.stringify({ node: process.version, cpus: os.availableParallelism(), syntheticLoadWorkers: load, uptime: uptime() }));
  for (let n = 0; n < load; n++) workers.push(spawn(process.execPath, ['-e', 'while (true) Math.sqrt(Math.random())'], { stdio: 'ignore' }));
  let before = uptime(), times = [];
  for (let i = 0; i < 50; i++) times.push(await invoke(null, {}, ['-e', '']));
  report('empty Node process', times, before);
  before = uptime(); const prompts = [], stops = [];
  for (let i = 0; i < 50; i++) {
    prompts.push(await invoke('UserPromptSubmit'));
    stops.push(await invoke('Stop'));
  }
  report('sequential UserPromptSubmit', prompts, before);
  report('sequential Stop', stops, before);
  await invoke('PostToolUse');
  before = uptime(); times = [];
  for (let i = 0; i < 100; i++) {
    // Keep every sample on the throttled branch even if 100 process launches
    // take longer than five seconds. Fixture preparation is outside the timer.
    const file = path.join(dir, 'sessions', 'bench.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...state, lastActivityAt: Date.now() }));
    times.push(await invoke('PostToolUse'));
  }
  report('PostToolUse-only throttled', times, before);
  before = uptime(); times = [];
  for (let i = 0; i < 5; i++) {
    times.push(...await Promise.all(Array.from({ length: 20 }, () => invoke('UserPromptSubmit'))));
    times.push(...await Promise.all(Array.from({ length: 20 }, () => invoke('Stop'))));
  }
  report('20-parallel UserPromptSubmit/Stop', times, before);
  // In-process hot-path timings exclude startup; compare with spawn-to-exit above.
  const profile = path.join(dir, 'profile.jsonl'), preload = path.join(dir, 'profile.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'), exit = process.exit, append = fs.appendFileSync;
const began = performance.now(); let ioMs = 0, calls = {};
for (const op of ['readFileSync','openSync','fstatSync','readSync','writeFileSync','writeSync','mkdirSync','renameSync','unlinkSync','statSync','chmodSync']) {
  const original = fs[op]; fs[op] = function(...args) {
    const start = performance.now(); calls[op] = (calls[op] || 0) + 1;
    try { return original.apply(this, args); } finally { ioMs += performance.now() - start; }
  };
}
process.exit = function(code) { append(${JSON.stringify(profile)}, JSON.stringify({event: process.env.BENCH_EVENT, bodyMs: performance.now()-began, nestedIoMs: ioMs, calls})+'\\n'); exit(code); };`);
  for (const event of ['PostToolUse', 'UserPromptSubmit', 'Stop']) {
    await invoke(event, {}, [hook], { NODE_OPTIONS: `--require=${preload}`, BENCH_EVENT: event });
  }
  console.log(fs.readFileSync(profile, 'utf8').trim());
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  for (const worker of workers) worker.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});
