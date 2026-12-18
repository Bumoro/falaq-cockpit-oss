const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { stopServer } = require('./_server-helper');

test('stopServer kills a process that ignores SIGTERM instead of waiting forever', async () => {
  const proc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.stdout.write('ready')"], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(resolve => proc.stdout.once('data', resolve));
  const started = Date.now();
  await stopServer(proc);
  assert.equal(proc.signalCode, 'SIGKILL');
  assert.ok(Date.now() - started < 8000);
});
