const { test } = require('node:test');
const assert = require('node:assert/strict');
const { handle } = require('../peers-http');
async function call(pathname, method = 'GET', overrides = {}) {
  const calls = [];
  const peers = { hostId: 'mini', touch() { calls.push('touch'); }, list: () => [{ alias: 'laptop' }], pageUrl: alias => ({ laptop: 'https://laptop.example.ts.net' })[alias],
    fleet: o => ({ hosts: [], sessions: [], chats: [], ...o }),
    forward: async (alias, opts) => { calls.push({ alias, ...opts }); return { status: 409, body: { error: 'busy' }, headers: { 'retry-after': '5', 'authorization': 'secret' } }; },
    queue: { list: o => { calls.push(o); return []; }, cancel: (id, actor) => ({ ok: true, status: 'cancelled' }), release: (id, actor) => ({ ok: true, status: 'pending' }) }, ...overrides };
  const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end(text) { this.text = text; try { this.body = JSON.parse(text); } catch (_) { this.body = text; } } };
  const handled = await handle({ method, headers: { 'idempotency-key': 'k', 'authorization': 'never forward' } }, res, new URL(pathname, 'http://local'),
    { peers, requireUiToken: () => true, readBody(req, cb, cap) { calls.push(cap); cb({ text: 'hello' }); } });
  return { handled, res, calls };
}
test('UI adapter routes queue before aliases and never exposes headers', async () => {
  let r = await call('/api/peers/laptop/chats/ck-test/input?x=secret', 'POST');
  assert.equal(r.res.status, 409); assert.deepEqual(r.res.body, { error: 'busy' });
  assert.equal(r.res.headers.authorization, undefined); assert.equal(r.res.headers['retry-after'], '5');
  assert.ok(r.calls.includes(256 * 1024));
  const forward = r.calls.find(x => x.alias); assert.equal(forward.route, '/api/chats/ck-test/input');
  assert.deepEqual(forward.requestedBy, { scope: 'ui' }); assert.equal(forward.idempotencyKey, 'k');
  r = await call('/api/peers/queue?alias=laptop'); assert.deepEqual(r.res.body, { items: [] });
  assert.deepEqual(r.calls[1], { alias: 'laptop', requestedBy: { scope: 'ui' } });
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal((await call('/api/peers/queue/' + id, 'DELETE')).res.body.status, 'cancelled');
  assert.equal((await call('/api/peers/queue/' + id + '/release', 'POST')).res.body.status, 'pending');
});
test('fleet empty config, closed selection, invalid and unrelated routes', async () => {
  assert.equal((await call('/api/fleet', 'GET', { list: () => [] })).res.status, 404);
  assert.equal((await call('/api/fleet?closed=1')).res.body.closed, true);
  assert.equal((await call('/api/peers/queue/nope', 'DELETE')).res.status, 404);
  assert.equal((await call('/api/peers/queue', 'POST')).res.status, 405);
  assert.equal((await call('/api/sessions')).handled, false);
});
test('UI guard precedes consumer and forwarding calls', async () => {
  let touched = false;
  assert.equal(await handle({ headers: {} }, {}, new URL('http://local/api/fleet'), {
    requireUiToken: () => false, peers: { touch() { touched = true; } },
  }), true);
  assert.equal(touched, false);
});
test('menu-key rejects scoped bearers even alongside a valid UI token or paired cookie', async () => {
  for (const scope of ['hermes', 'mcp', 'telegram', 'approver', 'peer']) {
    let touched = false, authenticated = false;
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await handle({ method: 'POST', headers: {
      authorization: `Bearer ${scope}-credential`, 'x-cockpit-token': 'valid-ui', cookie: 'ck_device=paired-phone',
    } }, res, new URL('http://local/api/peers/laptop/chats/ck-test/menu-key'), {
      requireUiToken: () => { authenticated = true; return true; },
      peers: { touch() { touched = true; }, forward() { assert.fail('bearer was forwarded'); } },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'human UI required');
    assert.equal(touched, false);
    assert.equal(authenticated, false, 'mixed credentials cannot become UI');
  }
});
test('menu-key authenticates local UI and paired-device requests before forwarding', async () => {
  for (const headers of [{ 'x-cockpit-token': 'local-ui' }, { cookie: 'ck_device=paired-phone' }]) {
    let forwarded;
    const res = { writeHead(status) { this.status = status; }, end() {} };
    await handle({ method: 'POST', headers }, res, new URL('http://local/api/peers/laptop/chats/ck-test/menu-key'), {
      requireUiToken: () => true,
      readBody(req, cb) { cb({ key: '1', menuHash: 'a'.repeat(16) }); },
      peers: { touch() {}, forward: async (_alias, options) => { forwarded = options; return { status: 200, body: { ok: true }, headers: {} }; } },
    });
    assert.equal(res.status, 200);
    assert.equal(forwarded.route, '/api/chats/ck-test/menu-key');
    assert.deepEqual(forwarded.requestedBy, { scope: 'ui' });
  }
});

test('forwarded screen text is not JSON quoted', async () => {
  const r = await call('/api/peers/laptop/chats/ck-test/screen', 'GET', {
    forward: async () => ({ status: 200, body: 'screen\nline two', headers: { 'content-type': 'text/plain; charset=utf-8' } }),
  });
  assert.equal(r.res.text, 'screen\nline two');
});

test('invalid JSON and invalid idempotency keys fail locally before forwarding', async () => {
  for (const key of ['', '   ', 'x'.repeat(201), ['duplicate', 'headers'], 'valid']) {
    let forwarded = false, read = false;
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await handle({ method: 'POST', headers: { 'idempotency-key': key } }, res,
      new URL('http://local/api/peers/laptop/chats'), {
        peers: { touch() {}, forward() { forwarded = true; } }, requireUiToken: () => true,
        readBody(req, cb) { read = true; cb({}, new Error('invalid JSON')); },
      });
    assert.equal(res.status, 400);
    assert.equal(forwarded, false);
    assert.equal(read, key === 'valid');
    assert.equal(res.body.error, key === 'valid' ? 'invalid request body' : 'invalid Idempotency-Key');
  }
});

test('body size errors retain 413 and unexpected adapter failures retain 500', async () => {
  for (const status of [413, 500]) {
    const res = { writeHead(code) { this.status = code; }, end() {} };
    await handle({ method: 'POST', headers: {} }, res, new URL('http://local/api/peers/laptop/chats'), {
      peers: { touch() {}, forward() { throw new Error('unexpected'); } }, requireUiToken: () => true,
      readBody(req, cb) { status === 413 ? cb({}, Object.assign(new Error('large'), { statusCode: 413 })) : cb({}); },
    });
    assert.equal(res.status, status);
  }
});

test('unavailable queue actions return the enqueue 503 HTTP shape', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const unavailable = () => ({ status: 503, body: { error: 'queue unavailable' } });
  for (const [suffix, method] of [['', 'DELETE'], ['/release', 'POST']]) {
    const result = await call('/api/peers/queue/' + id + suffix, method, { queue: { cancel: unavailable, release: unavailable } });
    assert.equal(result.res.status, 503); assert.deepEqual(result.res.body, { error: 'queue unavailable' });
  }
});

test('approval cancellation forwards DELETE through the authenticated peer adapter', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const result = await call('/api/peers/laptop/approvals/' + id, 'DELETE');
  const forwarded = result.calls.find(row => row.alias);
  assert.equal(forwarded.method, 'DELETE');
  assert.equal(forwarded.route, '/api/approvals/' + id);
  assert.deepEqual(forwarded.requestedBy, { scope: 'ui' });
  assert.equal(forwarded.body, undefined);
});

test('fleet warms local pane captures only after the UI guard passes', async () => {
  let warmed = 0;
  const warmSessions = async () => { warmed++; };
  assert.equal(await handle({ method: 'GET', headers: {} }, {}, new URL('http://local/api/fleet'), {
    requireUiToken: () => false, peers: { touch() {} }, warmSessions,
  }), true);
  assert.equal(warmed, 0, 'a rejected request triggers no capture');
  const res = { writeHead() {}, end() {} };
  await handle({ method: 'GET', headers: {} }, res, new URL('http://local/api/fleet'), {
    requireUiToken: () => true, warmSessions,
    peers: { touch() {}, list: () => [{ alias: 'laptop' }], fleet: () => ({ hosts: [], sessions: [], chats: [] }) },
  });
  assert.equal(warmed, 1);
  await handle({ method: 'GET', headers: {} }, res, new URL('http://local/api/peers'), {
    requireUiToken: () => true, warmSessions, peers: { touch() {}, hostId: 'mini', list: () => [] },
  });
  assert.equal(warmed, 1, '/api/peers builds no sessions');
});
test('a phone tap past its deadline is refused before forwarding or a queue change; a live one forwards it', async () => {
  const forwarded = [];
  const run = async (deadline, pathname = '/api/peers/laptop/chats/ck-a/approve', method = 'POST') => {
    const res = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await handle({ method, headers: {} }, res, new URL('http://local' + pathname), {
      requireUiToken: () => true, readBody: (req, cb) => cb({ choice: '1', promptId: 'p' }), deadline,
      peers: { touch() {}, forward: async (alias, opts) => { forwarded.push(opts.deadline); return { status: 200, body: { ok: true }, headers: {} }; },
        queue: { cancel: () => { forwarded.push('cancel'); return { ok: true }; }, release: () => ({ ok: true }) } },
    });
    return res;
  };
  const late = await run(Date.now() - 1);
  assert.equal(late.status, 409); assert.equal(late.body.error, 'request expired');
  assert.equal((await run(-1, '/api/peers/queue/00000000-0000-4000-8000-000000000001', 'DELETE')).status, 409);
  assert.deepEqual(forwarded, []);
  const deadline = Date.now() + 10000;
  assert.equal((await run(deadline)).status, 200);
  assert.deepEqual(forwarded, [deadline]);
});

test('the human UI gets each peer\'s page origin; list() and fleet() do not change', async () => {
  const hosts = [{ alias: 'mini', local: true }, { alias: 'laptop', local: false }, { alias: 'old', local: false }];
  const fleet = () => ({ hosts, sessions: [], chats: [] });
  assert.deepEqual((await call('/api/fleet', 'GET', { fleet })).res.body.hosts,
    [hosts[0], { ...hosts[1], pageUrl: 'https://laptop.example.ts.net' }, hosts[2]]);
  assert.deepEqual((await call('/api/peers')).res.body.peers, [{ alias: 'laptop', pageUrl: 'https://laptop.example.ts.net' }]);
  assert.equal(hosts[1].pageUrl, undefined);
});
