const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const http = require('http');
const { freePort, waitForServer } = require('./_server-helper.js');
const { TokenStore } = require('../security.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-server-security-'));
let proc, base, uiToken, tokens, stderr = '';
before(async () => {
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, COCKPIT_DIR: dir, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', CK_ALLOWED_HOSTS: 'security.test.ts.net', CK_CCUSAGE_CMD: '/usr/bin/false' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  proc.stderr.on('data', chunk => { stderr += chunk; });
  await waitForServer(base, proc);
  uiToken = await (await fetch(base + '/api/token')).text(); tokens = new TokenStore(dir);
});
after(async () => {
  if (proc && proc.exitCode === null) { const exited = once(proc, 'exit'); proc.kill(); await exited; }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(!stderr.includes('listen EPERM'), stderr);
});
function audit() {
  try { return fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
async function waitForAudit(count) {
  const deadline = Date.now() + 5000;
  while (audit().length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(audit().length >= count, 'response finish audit was written');
}

test('whoami accepts UI and scoped bearer, but bearer cannot use any existing token route', async () => {
  const minted = tokens.mint('hermes', 'test-hermes');
  const headers = { Authorization: `Bearer ${minted.token}`, Host: '127.0.0.1' };
  let response = await fetch(base + '/api/whoami', { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { scope: 'hermes', id: minted.id, label: 'test-hermes' });
  response = await fetch(base + '/api/chats', { headers }); assert.equal(response.status, 403);
  response = await fetch(base + '/api/chats', { method: 'POST', headers, body: JSON.stringify({ prompt: 'must never launch' }) });
  assert.equal(response.status, 403);
  await waitForAudit(1);
  assert.equal(audit().at(-1).scope, 'hermes'); assert.equal(audit().at(-1).actorId, minted.id);
  tokens.revoke(minted.id);
  assert.equal((await fetch(base + '/api/whoami', { headers })).status, 401);
  assert.equal((await fetch(base + '/api/whoami')).status, 401);
  response = await fetch(base + '/api/whoami', { headers: { 'x-cockpit-token': uiToken } });
  assert.deepEqual(await response.json(), { scope: 'ui' });
});
test('mutations create exactly one audit line with final status and no prompt, token, or query', async () => {
  const beforeCount = audit().length;
  const prompt = 'NEVER_LOG_PRIVATE_PROMPT';
  const response = await fetch(base + '/api/tasks/actions?secret=NEVER_LOG_QUERY', {
    method: 'POST', headers: { 'x-cockpit-token': uiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'invalid', prompt }),
  });
  assert.equal(response.status, 400);
  await waitForAudit(beforeCount + 1);
  const rows = audit(); assert.equal(rows.length, beforeCount + 1);
  assert.deepEqual({ ...rows.at(-1), ts: undefined }, { ts: undefined, scope: 'ui', actorId: null, method: 'POST', path: '/api/tasks/actions', status: 400 });
  const log = JSON.stringify(rows);
  assert.ok(!log.includes(prompt)); assert.ok(!log.includes(uiToken)); assert.ok(!log.includes('NEVER_LOG_QUERY'));
  await fetch(base + '/api/whoami', { headers: { 'x-cockpit-token': uiToken } });
  assert.equal(audit().length, rows.length, 'reads do not append audit entries');
});
test('paired cookies identify a device and pairing/revoke events omit the one-time secret', async () => {
  const started = await fetch(base + '/api/pair/start', { method: 'POST', headers: { 'x-cockpit-token': uiToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Test phone' }) });
  assert.equal(started.status, 200);
  const { code } = await started.json();
  const paired = await fetch(base + '/pair', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code }), redirect: 'manual' });
  assert.equal(paired.status, 302);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  let response = await fetch(base + '/api/whoami', { headers: { Host: '127.0.0.1', Cookie: cookie } });
  assert.equal(response.status, 200);
  const identity = await response.json(); assert.equal(identity.scope, 'ui'); assert.ok(identity.id);
  response = await fetch(base + '/api/pair/revoke', { method: 'POST', headers: { 'x-cockpit-token': uiToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: identity.id }) });
  assert.equal(response.status, 200);
  assert.equal((await fetch(base + '/api/whoami', { headers: { Host: '127.0.0.1', Cookie: cookie } })).status, 401);
  await waitForAudit(5);
  const rows = audit();
  for (const route of ['/api/pair/start', '/pair', '/api/pair/revoke']) assert.ok(rows.some(row => row.path === route));
  const text = JSON.stringify(rows); assert.ok(!text.includes(code)); assert.ok(!text.includes(cookie.split('=')[1]));
});


test('unauthenticated pairing and mutation floods do not append individual audit lines', async () => {
  const count = audit().length;
  for (let i = 0; i < 50; i++) {
    assert.equal((await fetch(base + '/pair?code=bad')).status, 403);
    assert.equal((await fetch(base + '/api/chats/invalid', { method: 'POST' })).status, 403);
  }
  // An authenticated event is a queue barrier for all preceding requests.
  await fetch(base + '/api/tasks/actions', { method: 'POST', headers: { 'x-cockpit-token': uiToken }, body: '{}' });
  await waitForAudit(count + 1);
  const added = audit().slice(count);
  assert.equal(added.filter(row => row.kind !== 'unauth').length, 1);
  assert.equal(added.at(-1).path, '/api/tasks/actions');
});

test('an aborted authenticated mutation writes exactly one aborted audit event', async () => {
  const count = audit().length;
  const request = http.request(base + '/api/tasks/actions', { method: 'POST', headers: { 'x-cockpit-token': uiToken, 'Content-Type': 'application/json', 'Content-Length': '10000' } });
  request.on('error', () => {});
  request.write('{');
  await new Promise(resolve => setTimeout(resolve, 100));
  request.destroy();
  await waitForAudit(count + 1);
  const rows = audit().slice(count).filter(row => row.kind !== 'unauth');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, '/api/tasks/actions');
  assert.equal(rows[0].status, 'aborted');
});

test('missing or malformed token reload retains the last valid token and recovers on replacement', async () => {
  const file = path.join(dir, '.token');
  try {
    for (const invalid of [null, '', 'not-a-token']) {
      if (invalid === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, invalid);
      const response = await fetch(base + '/api/token');
      assert.equal(response.status, 200);
      assert.equal(await response.text(), uiToken);
      assert.equal((await fetch(base + '/api/chats', { headers: { 'x-cockpit-token': uiToken } })).status, 200);
    }
    const replacement = 'b'.repeat(48);
    fs.writeFileSync(file, replacement);
    assert.equal(await (await fetch(base + '/api/token')).text(), replacement);
    assert.equal((await fetch(base + '/api/chats', { headers: { 'x-cockpit-token': uiToken } })).status, 403);
    assert.equal((await fetch(base + '/api/chats', { headers: { 'x-cockpit-token': replacement } })).status, 200);
    assert.match(stderr, /UI token reload failed.*retaining last valid/);
  } finally { fs.writeFileSync(file, uiToken); }
});

test('approver bearer is denied by the real handler outside its narrow decision and pending routes', async () => {
  const minted = tokens.mint('approver', 'telegram-handler');
  const headers = { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' };
  const denied = [
    ['GET', '/api/token'], ['POST', '/api/token/rotate'], ['GET', '/m'],
    ['GET', '/api/whoami'], ['GET', '/api/chats'], ['POST', '/api/chats'],
    ['GET', '/api/sessions'], ['GET', '/api/approvals'], ['POST', '/mcp'],
    ['POST', '/api/pair/start'], ['GET', '/api/pair/devices'], ['POST', '/api/pair/revoke'],
    ['GET', '/pair'], ['POST', '/pair'], ['POST', '/api/chats/ck-demo/input'],
    ['GET', '/api/chats/ck-demo/transcript'], ['GET', '/api/chats/ck-demo/messages'],
    ['GET', '/api/chats/ck-demo/mcp'], ['GET', '/api/chats/ck-demo/screen'],
    ['POST', '/api/chats/ck-demo/keys'], ['DELETE', '/api/chats/ck-demo'],
  ];
  const count = audit().length;
  for (const [method, route] of denied) {
    const response = await fetch(base + route, { method, headers, redirect: 'manual', ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 403, `${method} ${route}`);
  }
  const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  assert.equal((await fetch(base + `/api/approvals/${id}`, { headers })).status, 404);
  assert.equal((await fetch(base + '/api/chats/ck-demo/pending', { headers })).status, 404);
  assert.equal((await fetch(base + '/api/chats/ck-demo/approve', { method: 'POST', headers, body: JSON.stringify({ choice: '1' }) })).status, 409);
  await waitForAudit(count + denied.length + 3);
  const rows = audit().slice(count);
  assert.equal(rows.length, denied.length + 3);
  assert.ok(rows.every(row => row.scope === 'approver' && row.actorId === minted.id));
  assert.ok(!JSON.stringify(rows).includes(minted.token));
});
