'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage } = require('./_ck-page.js');

test('requests use the store token, and a 403 renews it through the store once', async () => {
  let tokens = 0, rejectOld = true;
  const page = ckPage({ respond: (url, options) => (rejectOld && options.headers['x-cockpit-token'] === 'tok1' ? { status: 403, body: {} } : url === '/api/chats' ? [] : { ok: true }) });
  const realFetch = page.ctx.fetch;
  page.ctx.fetch = (url, options) => (url === '/api/token' ? Promise.resolve({ ok: true, status: 200, text: async () => 'tok' + ++tokens }) : realFetch(url, options));
  const r = await page.ctx.Ck.call('/api/x', { method: 'POST', body: {} });
  assert.equal(r.ok, true);
  const posts = page.fetches.filter(f => f.url === '/api/x').map(f => f.options.headers['x-cockpit-token']);
  assert.deepEqual(posts, ['tok1', 'tok2']);
  assert.equal(await page.ctx.CkStore.token(), 'tok2');
  assert.deepEqual(JSON.parse(JSON.stringify(page.ctx.Ck.headers())), { 'x-cockpit-token': 'tok2' });
  rejectOld = false;
  await page.ctx.Ck.call('/api/y');
  assert.equal(tokens, 2);
});

test('an unpaired device hears "pair this device", not "not sure it was delivered"', async () => {
  const page = ckPage();
  const realFetch = page.ctx.fetch;
  page.ctx.fetch = (url, options) => (url === '/api/token' ? Promise.resolve({ ok: false, status: 401, text: async () => '' }) : realFetch(url, options));
  const r = await page.ctx.Ck.call('/api/x', { method: 'POST', body: {} });
  assert.equal(r.status, 401);
  assert.equal(page.ctx.Ck.failure(r), 'This device needs to be paired again.');
  assert.equal(page.fetches.length, 0);
});
