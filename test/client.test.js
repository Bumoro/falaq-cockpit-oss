const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { freePort } = require('./_server-helper');
const { createClient, resolveToken, CockpitError, ApprovalError, loadConfig, resolveHost } = require('../client');

async function serve(t, handler) {
  const port = await freePort();
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${port}`;
}
const json = (res, value) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };

test('token discovery honors explicit, env, host file, local file, then loopback HTTP', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-token-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tokenFile = path.join(home, 'host-token');
  const dir = path.join(home, '.claude/agent-dashboard'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tokenFile, 'host-secret\n'); fs.writeFileSync(path.join(dir, '.token'), 'local-secret\n');
  let requests = 0;
  const url = await serve(t, (req, res) => { requests++; assert.equal(req.url, '/api/token'); res.end('http-secret'); });
  const host = { url, tokenFile };
  assert.equal(await resolveToken(host, { token: 'explicit-secret', env: { CK_TOKEN: 'env-secret' }, home }), 'explicit-secret');
  assert.equal(await resolveToken(host, { env: { CK_TOKEN: 'env-secret' }, home }), 'env-secret');
  assert.equal(await resolveToken(host, { env: {}, home }), 'host-secret');
  fs.unlinkSync(tokenFile);
  assert.equal(await resolveToken(host, { env: {}, home }), 'local-secret');
  const override = path.join(home, 'override'); fs.mkdirSync(override); fs.writeFileSync(path.join(override, '.token'), 'override-secret');
  assert.equal(await resolveToken(host, { env: { COCKPIT_DIR: override }, home }), 'override-secret');
  fs.unlinkSync(path.join(dir, '.token'));
  assert.equal(await resolveToken(host, { env: {}, home }), 'http-secret');
  assert.equal(requests, 1);
  await assert.rejects(resolveToken({ url: 'http://remote.invalid' }, { env: {}, home }), { code: 'auth' });
});

test('config selection supports default, env, explicit names, and URLs', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-config-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(loadConfig({ home, env: {} }).hosts.local.url, 'http://127.0.0.1:3847');
  const configFile = path.join(home, 'hosts.json');
  fs.writeFileSync(configFile, JSON.stringify({ default: 'first', hosts: { first: { url: 'http://localhost:1' }, second: { url: 'http://localhost:2' } } }), { mode: 0o600 });
  const config = loadConfig({ env: { CK_CONFIG: configFile }, home });
  assert.equal(resolveHost(undefined, { config, env: {} }).name, 'first');
  assert.equal(resolveHost(undefined, { config, env: { CK_HOST: 'second' } }).name, 'second');
  assert.equal(resolveHost('first', { config, env: { CK_HOST: 'second' } }).name, 'first');
  assert.equal(resolveHost('http://127.0.0.1:3', { config }).url, 'http://127.0.0.1:3');
  assert.throws(() => resolveHost('missing', { config }), { code: 'bad_request' });
});

test('client maps closed port and timeout to offline and HTTP failures to typed errors', async t => {
  const port = await freePort();
  await assert.rejects(createClient({ baseUrl: `http://127.0.0.1:${port}` }).sessions(), e => e instanceof CockpitError && e.code === 'offline' && e.status === null);
  const url = await serve(t, (req, res) => { res.statusCode = 403; json(res, { error: 'forbidden' }); });
  await assert.rejects(createClient({ baseUrl: url }).chats(), { code: 'auth', status: 403 });
  const slow = await serve(t, () => {});
  await assert.rejects(createClient({ baseUrl: slow, timeoutMs: 20 }).sessions(), { code: 'offline' });
});

test('chat merges newest session, resolves transcript path, slices turns and strips screen ANSI', async t => {
  const url = await serve(t, (req, res) => {
    assert.equal(req.headers['x-cockpit-token'], 'test-token');
    if (req.url === '/api/chats?closed=1') return json(res, [{ name: 'ck-test', transcriptPath: '/old', model: 'haiku' }]);
    if (req.url === '/api/sessions') return json(res, [{ chatName: 'ck-test', sessionId: 'old', lastActivityAt: 1 }, { chatName: 'ck-test', sessionId: 'new', lastActivityAt: 2, state: 'idle', transcriptPath: '/new path' }]);
    if (req.url.startsWith('/api/chats/ck-test/messages')) { assert.equal(new URL(req.url, url).searchParams.get('path'), '/new path'); return json(res, [{ role: 'you' }, { role: 'claude' }]); }
    if (req.url.endsWith('/screen')) return res.end('\x1b[32mfirst\x1b[0m\nsecond\n');
    res.statusCode = 404; res.end();
  });
  const client = createClient({ baseUrl: url, token: 'test-token' });
  const chat = await client.chat('ck-test'); assert.equal(chat.session.sessionId, 'new'); assert.equal(chat.model, 'haiku');
  assert.deepEqual(await client.messages('ck-test', { last: 1 }), [{ role: 'claude' }]);
  assert.deepEqual(await client.messages('ck-test', { last: 0 }), []);
  assert.equal(await client.screen('ck-test', { lines: 1 }), 'second');
  assert.equal(await client.screen('ck-test'), 'first\nsecond\n');
  await assert.rejects(client.chat('ck-unknown'), { code: 'not_found' });
});

test('approve rereads pending options, resolves exact labels before prefixes, and sends key plus promptId to approve', async t => {
  let state = 'idle', reads = 0;
  const sent = [];
  const options = [{ key: '1', label: 'Yes' }, { key: '2', label: 'Yes, always' }, { key: '3', label: 'No' }];
  const url = await serve(t, async (req, res) => {
    if (req.url === '/api/sessions') { reads++; return json(res, [{ chatName: 'ck-test', state, pending: { options, promptId: 'prompt-1' } }]); }
    assert.equal(req.url, '/api/chats/ck-test/approve');
    let body = ''; for await (const chunk of req) body += chunk;
    sent.push(JSON.parse(body)); json(res, { ok: true });
  });
  const client = createClient({ baseUrl: url });
  await assert.rejects(client.approve('ck-test', '1'), e => e instanceof ApprovalError && /1: Yes/.test(e.message));
  state = 'needs_you';
  await assert.rejects(client.approve('ck-test', '9'), { code: 'conflict' });
  await assert.rejects(client.approve('ck-test', 'y'), { code: 'conflict' });
  await assert.rejects(client.approve('ck-test', ''), { code: 'conflict' });
  assert.deepEqual(sent, []);
  await client.approve('ck-test', 'nO'); await client.approve('ck-test', '1'); await client.approve('ck-test', 'yes');
  assert.deepEqual(sent, [{ choice: '3', promptId: 'prompt-1' }, { choice: '1', promptId: 'prompt-1' }, { choice: '1', promptId: 'prompt-1' }]); assert.equal(reads, 7);
});

test('approve preserves the server conflict reason, including a recently answered suppressed prompt', async t => {
  let answered = false;
  const url = await serve(t, async (req, res) => {
    if (req.url === '/api/sessions') return json(res, [{ chatName: 'ck-test', state: answered ? 'running' : 'needs_you',
      pending: answered ? { kind: 'none', options: [], promptId: null } : { options: [{ key: '1', label: 'Yes' }], promptId: 'old-prompt' },
      ...(answered ? { answered: { promptId: 'old-prompt', at: Date.now() } } : {}) }]);
    assert.equal(req.url, '/api/chats/ck-test/approve');
    let body = ''; for await (const chunk of req) body += chunk;
    assert.deepEqual(JSON.parse(body), { choice: '1', promptId: 'old-prompt' });
    res.statusCode = 409; json(res, { error: answered ? 'already answered' : 'prompt changed' });
  });
  const client = createClient({ baseUrl: url });
  await assert.rejects(client.approve('ck-test', '1'), { code: 'conflict', status: 409, message: 'prompt changed' });
  answered = true;
  await assert.rejects(client.approve('ck-test', '1'), { code: 'conflict', status: 409, message: 'already answered' });
});

test('approve never sends an approval without a prompt identifier', async t => {
  let posts = 0;
  const url = await serve(t, (req, res) => {
    if (req.method === 'POST') posts++;
    json(res, [{ chatName: 'ck-test', state: 'needs_you', pending: { options: [{ key: '1', label: 'Yes' }] } }]);
  });
  await assert.rejects(createClient({ baseUrl: url }).approve('ck-test', '1'), { code: 'conflict' });
  assert.equal(posts, 0);
});

test('remote aliases cannot receive CK_TOKEN unless their selected host name is explicitly bound', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-token-spy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const seen = [];
  const url = await serve(t, (req, res) => { seen.push(req.headers['x-cockpit-token']); json(res, []); });
  const host = { name: 'remote', url: url.replace('127.0.0.1', 'localhost.') };
  await assert.rejects(resolveToken(host, { env: { CK_TOKEN: 'private-local' }, home }), { code: 'auth' });
  await assert.rejects(resolveToken(host, { env: { CK_TOKEN: 'private-local', CK_TOKEN_HOST: 'another-host' }, home }), { code: 'auth' });
  assert.deepEqual(seen, []);
  const tokenFile = path.join(home, 'remote.token'); fs.writeFileSync(tokenFile, 'remote-secret');
  const token = await resolveToken({ ...host, tokenFile }, { env: { CK_TOKEN: 'private-local' }, home });
  await createClient({ baseUrl: host.url, token }).chats();
  assert.deepEqual(seen, ['remote-secret']);
  assert.equal(await resolveToken(host, { env: { CK_TOKEN: 'remote-bound', CK_TOKEN_HOST: 'remote' }, home }), 'remote-bound');
  assert.equal(await resolveToken(host, { token: 'explicit', env: { CK_TOKEN: 'private-local' }, home }), 'explicit');
});

test('wait requires activity: running→idle, unseen run with newer activity, stale idle times out', async t => {
  let calls = 0, mode = 'running';
  const url = await serve(t, (req, res) => {
    calls++;
    json(res, [{ chatName: 'ck-test', state: mode === 'running' && calls === 1 ? 'running' : 'idle', lastActivityAt: mode === 'advanced' ? Date.now() + 10 : 1 }]);
  });
  const client = createClient({ baseUrl: url });
  const result = await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
  assert.equal(result.state, 'idle'); assert.equal(result.pending, null); assert.ok(calls >= 2);
  mode = 'advanced'; assert.equal((await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5 })).state, 'idle');
  mode = 'stale'; await assert.rejects(client.wait('ck-test', { timeoutMs: 30, pollMs: 5 }), { code: 'conflict' });
});

test('wait compares activity despite clock skew, returns terminal states immediately, and confirms dead chats', async t => {
  let rows, calls = 0;
  const baseline = Date.parse('2020-01-01T12:00:00Z');
  const url = await serve(t, (req, res) => {
    calls++;
    if (req.url === '/api/chats?closed=1') return json(res, rows.length ? [{ name: 'ck-test', alive: false }] : []);
    res.setHeader('Date', new Date(baseline + 86400000).toUTCString());
    if (calls === 2) rows[0].lastActivityAt++;
    json(res, rows);
  });
  const client = createClient({ baseUrl: url });
  rows = [{ chatName: 'ck-test', state: 'idle', lastActivityAt: baseline + 1000 }];
  assert.equal((await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5 })).state, 'idle');
  assert.equal(calls, 2);
  rows = [{ chatName: 'ck-test', state: 'needs_you', lastActivityAt: baseline - 1000, pending: { title: 'Permission' } }];
  const pending = await client.wait('ck-test', { timeoutMs: 3000, until: ['idle'] });
  assert.equal(pending.done, true); assert.equal(pending.state, 'needs_you'); assert.equal(pending.pending.title, 'Permission');
  for (const row of [null, { state: 'ended' }, { state: 'idle', chatAlive: false }, { state: 'idle', alive: false }]) {
    rows = row ? [{ chatName: 'ck-test', ...row }] : [];
    const before = calls;
    assert.equal((await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5 })).state, 'ended');
    assert.equal(calls - before, row?.state === 'ended' ? 1 : row ? 3 : 2);
  }
  assert.equal(calls, 12);
});

test('wait ignores one false chatAlive sample followed by a live idle session', async t => {
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.pathname, '/api/sessions');
    polls++;
    return new Response(JSON.stringify([{ chatName: 'ck-test', state: 'idle', chatAlive: polls > 1, lastActivityAt: polls }]));
  });
  const result = await createClient().wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
  assert.equal(result.state, 'idle');
  assert.equal(polls, 2);
});

test('wait requires consecutive false liveness polls and resets confirmation on unknown', async t => {
  let polls = 0;
  const samples = [false, true, false, undefined, false, false];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/api/chats') {
      assert.equal(url.search, '?closed=1');
      return new Response(JSON.stringify([{ name: 'ck-test', alive: false }]));
    }
    assert.equal(url.pathname, '/api/sessions');
    const chatAlive = samples[polls++];
    return new Response(JSON.stringify([{ chatName: 'ck-test', state: 'idle', chatAlive, lastActivityAt: 1 }]));
  });
  const result = await createClient().wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
  assert.equal(result.state, 'ended');
  assert.equal(polls, samples.length);
});

test('wait ignores unchanged idle activity within the HTTP Date second until session activity advances', async t => {
  let calls = 0;
  const second = Date.parse('2020-01-01T12:00:00Z');
  const url = await serve(t, (req, res) => {
    calls++;
    res.setHeader('Date', new Date(second).toUTCString());
    json(res, [{ chatName: 'ck-test', state: 'idle', lastActivityAt: second + (calls < 3 ? 100 : 200) }]);
  });
  const result = await createClient({ baseUrl: url }).wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
  assert.equal(result.state, 'idle');
  assert.equal(calls, 3, 'stale activity must not satisfy either of the first two polls');
});

test('wait preserves normal poll timeout and reports its deadline even when the last poll fails', async t => {
  let finish;
  const url = await serve(t, (req, res) => { finish = () => json(res, [{ chatName: 'ck-test', state: 'idle', lastActivityAt: 1 }]); });
  const client = createClient({ baseUrl: url, timeoutMs: 3000 });
  let settled = false;
  const waiting = assert.rejects(client.wait('ck-test', { timeoutMs: 30, pollMs: 5 }), { code: 'conflict' }).then(() => { settled = true; });
  while (!finish) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(settled, false, 'overall deadline must not shorten a pending request');
  finish(); await waiting;
  const stalled = await serve(t, () => {});
  await assert.rejects(createClient({ baseUrl: stalled, timeoutMs: 60 }).wait('ck-test', { timeoutMs: 20, pollMs: 5 }), { code: 'conflict' });
});


test('explicit approval binding posts the caller ID and choice without fetching sessions', async t => {
  const seen = [];
  const url = await serve(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, body: JSON.parse(body) });
    res.statusCode = 409; json(res, { error: 'prompt changed' });
  });
  await assert.rejects(createClient({ baseUrl: url }).approve('ck-test', 'Yes', { promptId: 'caller-stale-id' }), { status: 409, code: 'conflict' });
  assert.deepEqual(seen, [{ url: '/api/chats/ck-test/approve', body: { choice: 'Yes', promptId: 'caller-stale-id' } }]);
});

test('wait treats an alive starting chat as not ready until a session runs and completes', async t => {
  let polls = 0, chatReads = 0;
  const url = await serve(t, (req, res) => {
    if (req.url === '/api/chats?closed=1') { chatReads++; return json(res, [{ name: 'ck-test', alive: true }]); }
    polls++;
    json(res, polls < 3 ? [] : [{ chatName: 'ck-test', state: polls === 3 ? 'running' : 'idle', lastActivityAt: polls }]);
  });
  const result = await createClient({ baseUrl: url }).wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
  assert.equal(result.done, true); assert.equal(result.state, 'idle'); assert.equal(polls, 4); assert.equal(chatReads, 2);
});

test('wait ends missing sessions only for absent, closed, dead chats or expired startup grace', async t => {
  let record = null;
  const url = await serve(t, (req, res) => json(res, req.url.startsWith('/api/chats') && record ? [record] : []));
  const client = createClient({ baseUrl: url });
  for (const value of [null, { name: 'ck-test', alive: true, closed: true }, { name: 'ck-test', alive: false }]) {
    record = value;
    assert.equal((await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5 })).state, 'ended');
  }
  record = { name: 'ck-test', alive: true };
  const result = await client.wait('ck-test', { timeoutMs: 3000, pollMs: 5, startupGraceMs: 40 });
  assert.equal(result.state, 'ended'); assert.ok(result.waitedMs >= 40);
  await assert.rejects(client.wait('ck-test', { timeoutMs: 30, pollMs: 5 }), { code: 'conflict' });
});

test('bearer request allowlists headers, returns raw statuses and never follows redirects or leaks secrets', async t => {
  const { request } = require('../client');
  const bearer = 'a'.repeat(64);
  const seen = [];
  const base = await serve(t, (req, res) => {
    seen.push(req.headers);
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/landing' }); return res.end(); }
    res.statusCode = 409; res.setHeader('X-Cockpit-Peer-Api', '1'); json(res, { error: bearer });
  });
  const raw = await request(base, 'ui-secret', '/test', { bearer, rawStatus: true, headers: { 'Idempotency-Key': 'key', 'x-cockpit-first-attempt-at': '0', Cookie: 'bad', Authorization: 'bad' } });
  assert.equal(raw.status, 409); assert.equal(raw.headers['x-cockpit-peer-api'], '1');
  assert.equal(seen[0].authorization, `Bearer ${bearer}`); assert.equal(seen[0]['x-cockpit-token'], undefined);
  assert.equal(seen[0].cookie, undefined); assert.equal(seen[0]['idempotency-key'], 'key');
  assert.equal(seen[0]['x-cockpit-first-attempt-at'], '0');
  await assert.rejects(request(base, null, '/test', { bearer }), e => !e.message.includes(bearer) && !e.stack.includes(bearer) && !e.cause);
  await assert.rejects(request(base, null, '/redirect', { bearer }), { code: 'offline' });
  assert.equal(seen.length, 3);
});
test('via-peer client rewrites routes and preserves queue responses and idempotency keys', async t => {
  const calls = [];
  const baseUrl = await serve(t, async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    calls.push({ route: req.url, headers: req.headers, body: text && JSON.parse(text) });
    if (req.method === 'POST') { res.statusCode = 202; return json(res, { queued: 'q', host: 'laptop', reason: 'offline' }); }
    return json(res, []);
  });
  const client = createClient({ baseUrl, token: 'local-ui', peer: 'laptop' });
  await client.sessions(); await client.chats({ closed: true });
  assert.equal((await client.create({ prompt: 'x', idempotencyKey: 'create' })).queued, 'q');
  await client.say('ck-demo', 'hi', { idempotencyKey: 'say' });
  await client.approve('ck-demo', '1', { promptId: 'p', idempotencyKey: 'approve' });
  assert.deepEqual(calls.map(c => c.route), ['/api/peers/laptop/sessions', '/api/peers/laptop/chats?closed=1', '/api/peers/laptop/chats', '/api/peers/laptop/chats/ck-demo/input', '/api/peers/laptop/chats/ck-demo/approve']);
  assert.deepEqual(calls.slice(2).map(c => c.headers['idempotency-key']), ['create', 'say', 'approve']);
  assert.deepEqual(calls[2].body, { prompt: 'x' });
  assert.ok(calls.every(c => c.headers['x-cockpit-token'] === 'local-ui'));
});
test('503 with host maps to offline while 413 remains a usage error', async t => {
  const baseUrl = await serve(t, (req, res) => { res.statusCode = req.url.includes('sessions') ? 503 : 413; json(res, { error: 'peer error', host: 'laptop' }); });
  const client = createClient({ baseUrl });
  await assert.rejects(client.sessions(), { code: 'offline', status: 503 });
  await assert.rejects(client.create({}), { code: 'bad_request', status: 413 });
});
for (const record of [{ name: 'ck-test', alive: true }, { name: 'ck-test' }, null,
  { name: 'ck-test', closed: 1 }, { name: 'ck-test', alive: false }]) {
  test(`wait confirms repeated dead samples with a fresh chat record: ${JSON.stringify(record)}`, async t => {
    let polls = 0, confirmations = 0;
    t.mock.method(globalThis, 'fetch', async url => {
      if (url.pathname === '/api/chats') {
        assert.equal(url.search, '?closed=1');
        confirmations++;
        return new Response(JSON.stringify(record ? [record] : []));
      }
      assert.equal(url.pathname, '/api/sessions');
      polls++;
      return new Response(JSON.stringify([{ chatName: 'ck-test', state: 'idle', chatAlive: false,
        lastActivityAt: polls > 2 ? 2 : 1 }]));
    });
    const result = await createClient().wait('ck-test', { timeoutMs: 3000, pollMs: 5 });
    assert.equal(result.state, record && (record.closed || record.alive === false) ? 'ended' : 'idle');
    assert.equal(confirmations, 1);
  });
}
