'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApproverRoutes, routeFor } = require('../approver-routes');
const { TokenStore, authScope } = require('../security');
const ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

test('approver authority is an exact route/method allowlist', () => {
  const allowed = [['GET', `/api/approvals/${ID}`], ['POST', `/api/approvals/${ID}/approve`], ['POST', `/api/approvals/${ID}/deny`], ['GET', '/api/chats/ck-demo/pending'], ['POST', '/api/chats/ck-demo/approve']];
  for (const [method, route] of allowed) assert.ok(routeFor(method, route));
  const paths = ['/mcp', '/m', '/pair', '/api/token', '/api/token/rotate', '/api/pair/start', '/api/pair/devices', '/api/pair/revoke', '/api/whoami', '/api/sessions', '/api/chats', '/api/approvals', '/api/chats/ck-demo/input', '/api/chats/ck-demo/transcript', '/api/chats/ck-demo/mcp', '/api/chats/ck-demo/messages', '/api/chats/ck-demo/screen'];
  for (const route of [...paths, ...allowed.map(a => a[1])]) for (const method of ['GET', 'POST', 'DELETE', 'PUT', 'HEAD', 'OPTIONS']) {
    if (!allowed.some(a => a[0] === method && a[1] === route)) assert.equal(routeFor(method, route), null, `${method} ${route}`);
  }
});

test('minted approver bearer works across two HTTP servers, binds choices, denies other routes and audits', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-approver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokens = new TokenStore(dir); tokens.initialize();
  const minted = tokens.mint('approver', 'telegram');
  assert.ok(!fs.readFileSync(tokens.file, 'utf8').includes(minted.token));
  let status = 'pending'; const audit = [], acted = [];
  const route = createApproverRoutes({ audit: row => audit.push(row),
    getApproval: () => ({ id: ID, status, body: { prompt: 'password=superprivatevalue' } }),
    decide: async (id, action, actor) => { if (status !== 'pending') throw Object.assign(new Error(), { statusCode: 409 }); acted.push(actor); status = action === 'approve' ? 'approved' : 'denied'; return { id, status }; },
    getPending: () => ({ pending: { promptId: 'current', options: [{ key: '1', label: 'Yes' }] } }),
    approveChat: async (name, body, actor) => { acted.push({ name, body, actor }); return body.promptId === 'current' ? { status: 200, body: { ok: true } } : { status: 409, body: { error: 'prompt changed' } }; },
    readBody: async req => { let text = ''; for await (const part of req) text += part; return JSON.parse(text); },
  });
  const laptop = http.createServer((req, res) => { const actor = authScope(req, 'ui', tokens); if (!actor) { res.writeHead(401); return res.end(); } route(req, res, new URL(req.url, 'http://localhost').pathname, actor); });
  await new Promise(resolve => laptop.listen(0, '127.0.0.1', resolve)); t.after(() => laptop.close());
  const mini = http.createServer(async (req, res) => { const response = await fetch(`http://127.0.0.1:${laptop.address().port}${req.url}`, { method: req.method, headers: { Authorization: `Bearer ${minted.token}` }, ...(req.method === 'POST' ? { body: await new Promise(resolve => { let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => resolve(body)); }) } : {}) }); res.writeHead(response.status); res.end(await response.text()); });
  await new Promise(resolve => mini.listen(0, '127.0.0.1', resolve)); t.after(() => mini.close());
  const call = (url, body) => fetch(`http://127.0.0.1:${mini.address().port}${url}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  const view = await (await call(`/api/approvals/${ID}`)).text(); assert.ok(!view.includes('superprivatevalue'));
  assert.equal((await call(`/api/approvals/${ID}/approve`, {})).status, 200);
  assert.equal(acted[0].scope, 'approver'); assert.equal(acted[0].id, minted.id);
  assert.equal((await call(`/api/approvals/${ID}/deny`, {})).status, 409);
  for (const url of ['/api/token', '/api/pair/start', '/mcp', '/api/chats/ck-demo/transcript']) assert.equal((await call(url)).status, 403);
  assert.equal((await call('/api/chats/ck-demo/approve', { choice: '1' })).status, 409);
  assert.equal((await call('/api/chats/ck-demo/approve', { choice: '1', promptId: 'old' })).status, 409);
  assert.equal((await call('/api/chats/ck-demo/approve', { choice: '1', promptId: 'current', approvalBinding: 'untrusted' })).status, 200);
  assert.deepEqual(acted.at(-1).body, { choice: '1', promptId: 'current' });
  assert.ok(audit.every(row => row.scope === 'approver' && row.actorId === minted.id));
  assert.ok(!JSON.stringify(audit).includes(minted.token));
  while (audit.length < 30) await call('/api/token');
  assert.equal((await call(`/api/approvals/${ID}`)).status, 429);
});
