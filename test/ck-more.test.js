'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, El } = require('./_ck-page.js');

const headings = html => [...html.matchAll(/<h2>([^<]+)<\/h2>/g)].map(m => m[1]);
const local = { '/api/pair/devices': [{ id: 'd1', label: 'Phone', createdAt: '2026-12-01T00:00:00Z', revokedAt: null }], '/api/events': { tasks: [{ key: 't1', task: 'Send the report', displayState: 'live' }] }, '/api/autowrap': { enabled: true, thresholdPct: 0.85 } };
const ctx = { fleet: null, cards: [], total: 0 };

test('every More section in UX-CHECK has a heading', async () => {
  const page = ckPage({ respond: url => local[url] || {} });
  await page.ctx.CkMore.load();
  assert.deepEqual(headings(page.ctx.CkMore.html(ctx)), ['Macs and usage', 'Tasks', 'Chats', 'Appearance', 'Phones and browsers', 'Alerts', 'This Cockpit']);
});

test('developer-only sections hidden by default', async () => {
  const page = ckPage({ respond: url => local[url] || {} });
  await page.ctx.CkMore.load();
  assert.doesNotMatch(page.ctx.CkMore.html(ctx), /<h2>(Queue|Duplicates|Automation)<\/h2>/);
  assert.ok(!page.calls().includes('/api/peers/queue'));
  page.storage.set('ck-dev', '1');
  await page.ctx.CkMore.load();
  assert.deepEqual(headings(page.ctx.CkMore.html(ctx)).slice(7), ['Queue', 'Duplicates', 'Automation']);
  for (const url of ['/api/peers/queue', '/api/hermes/activity', '/api/dispatch', '/api/watchers', '/api/workers']) assert.ok(page.calls().includes(url), url);
});

test('pairing controls hidden on a remote device', async () => {
  const remote = ckPage({ respond: url => (url === '/api/pair/devices' ? { status: 403, body: 'forbidden' } : local[url] || {}) });
  await remote.ctx.CkMore.load();
  const html = remote.ctx.CkMore.html(ctx);
  assert.match(html, /Open Cockpit on this Mac to add a device/);
  assert.doesNotMatch(html, /data-more="(pair|revoke|rotate)"/);
  const here = ckPage({ respond: url => local[url] || {} });
  await here.ctx.CkMore.load();
  assert.match(here.ctx.CkMore.html(ctx), /data-more="pair"[^]*data-more="revoke" data-id="d1"|data-more="revoke" data-id="d1"[^]*data-more="pair"/);
});

test('task Done posts to /api/tasks/actions after a confirm', async () => {
  const page = ckPage({ respond: url => local[url] || { ok: true } });
  await page.ctx.CkMore.act(new El({ dataset: { more: 'task', key: 't1', status: 'completed' } }));
  const post = page.fetches.find(f => f.url === '/api/tasks/actions');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { taskKeys: ['t1'], status: 'completed' });
});

test('auto-wrap switch posts the flipped value', async () => {
  const page = ckPage({ respond: url => local[url] || { ok: true } });
  const el = new El({ dataset: { more: 'autowrap' } });
  el.setAttribute('aria-checked', 'true');
  await page.ctx.CkMore.act(el);
  const post = page.fetches.find(f => f.url === '/api/autowrap' && f.options.method === 'POST');
  assert.deepEqual(JSON.parse(JSON.stringify(post.body)), { enabled: false });
});

test('Resume all lists only the chats this Mac can resume; the update switch reads autoEnabled', async () => {
  const page = ckPage({ respond: url => (url === '/api/update' ? { autoEnabled: true, auto: false } : local[url] || {}) });
  await page.ctx.CkMore.load();
  const deadPeer = { chat: { name: 'ck-peer', transcriptPath: '/t', profile: 'dev' }, controlled: true, state: 'dead', host: 'mini' };
  const html = page.ctx.CkMore.html({ ...ctx, cards: [deadPeer], resumable: ['ck-mine'] });
  assert.match(html, /data-more="resume-all" data-chats="ck-mine"/);
  assert.doesNotMatch(html, /ck-peer/);
  assert.match(html, /data-more="update-auto" aria-checked="true"/);
});

test('a More action runs once while it is in flight', async () => {
  const page = ckPage({ respond: url => local[url] || { ok: true } });
  page.hold(true);
  const el = new El({ dataset: { more: 'update-check' } });
  const first = page.ctx.CkMore.act(el), second = page.ctx.CkMore.act(el);
  await page.flush();
  assert.equal(page.fetches.filter(f => f.url === '/api/update/check').length, 1);
  page.hold(false);
  await page.release();
  await Promise.all([first, second]);
});

test('the Developer view switch repaints at once without waiting for the More reads', async () => {
  let release;
  const slow = new Promise(r => { release = r; });
  const page = ckPage({ respond: url => local[url] || {} });
  await page.ctx.CkMore.load();
  const realFetch = page.ctx.fetch;
  page.ctx.fetch = (url, options) => (url === '/api/usage' ? slow.then(() => realFetch(url, options)) : realFetch(url, options));
  const el = { dataset: { more: 'dev' }, getAttribute: () => 'false', closest: () => null };
  const result = await Promise.race([page.ctx.CkMore.act(el), new Promise(r => setTimeout(() => r('timed out'), 500))]);
  assert.equal(result, 'prefs', 'act returns before the slow read');
  assert.equal(page.ctx.CkMore.dev(), true);
  assert.match(page.ctx.CkMore.html(ctx), /<h2>Queue<\/h2>[^]*<h2>Automation<\/h2>/);
  assert.equal(await page.ctx.CkMore.act(el), 'prefs');
  assert.equal(page.ctx.CkMore.dev(), false);
  assert.doesNotMatch(page.ctx.CkMore.html(ctx), /<h2>(Queue|Automation)<\/h2>/);
  release();
});

test('a disabled check cannot advertise automatic updates or a stale release', async () => {
  const update = { checkEnabled: false, autoEnabled: true, behind: 1 };
  const page = ckPage({ respond: url => url === '/api/update' ? update : local[url] || {} });
  await page.ctx.CkMore.load();
  const html = page.ctx.CkMore.html(ctx);
  assert.match(html, /Update checks are turned off/);
  assert.doesNotMatch(html, /data-more="update-(auto|check|apply)"/);
});

test('missing checkout and failed deployments never look current', async () => {
  for (const [update, expected, retry] of [
    [{status:'no-repo'}, /No update checkout/, false],
    [{status:'failed', checkedAt:1, behind:0, lastUpdate:{status:'failed'}}, /failed/i, true],
    [{status:'failed', behind:2, error:'deploy.sh exited 1', lastUpdate:{status:'failed'}}, /Installation failed/, true],
    [{status:'failed', checkedAt:1, dirty:true}, /Local changes/, false],
  ]) {
    const page = ckPage({ respond: url => url === '/api/update' ? update : local[url] || {} });
    await page.ctx.CkMore.load();
    const html = page.ctx.CkMore.html(ctx);
    assert.match(html, expected);
    assert.doesNotMatch(html, /Up to date/);
    assert.equal(html.includes('data-more="update-apply"'), retry);
  }
});
