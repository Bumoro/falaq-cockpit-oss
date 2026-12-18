const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

for (const page of ['index.html', 'chat.html', 'live.html', 'mobile.html']) {
  test(`${page} displays pairing instructions on 401 and never treats an error as a UI token`, async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', page), 'utf8');
    for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
    const banner = { hidden: true };
    const fn = html.match(/function pairingTokenResponse\(r\)\{[^\n]+/)[0];
    const response = vm.runInNewContext(fn + ';pairingTokenResponse', { document: { getElementById(id) { assert.equal(id, 'pairingBanner'); return banner; } } });
    assert.throws(() => response({ status: 401, ok: false }), /pair this device/);
    assert.equal(banner.hidden, false);
    assert.throws(() => response({ status: 500, ok: false }), /500/);
    assert.equal(await response({ status: 200, ok: true, text: async () => 'ui-secret' }), 'ui-secret');
    assert.equal(banner.hidden, true);
    assert.match(html, /id="pairingBanner" role="alert" hidden/);
  });
}

for (const page of ['index.html', 'chat.html', 'live.html', 'mobile.html']) {
  test(`${page} refreshes a rejected token once and retries the original request`, async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', page), 'utf8');
    const source = html.slice(html.indexOf('const cockpitNativeFetch'), html.indexOf('window.fetch = cockpitFetch;') + 'window.fetch = cockpitFetch;'.length);
    const calls = [];
    const window = { fetch: async (url, options) => {
      calls.push({ url, options });
      if (url === '/api/token') return { ok: true, text: async () => 'new-token' };
      return { status: 403 };
    } };
    const context = { window, Headers, TOKEN: 'old-token', pairingTokenResponse: r => r.text() };
    vm.runInNewContext(source, context);
    const body = '{"test":true}', signal = new AbortController().signal;
    const result = await window.fetch('/api/chats', { method: 'POST', headers: { 'x-cockpit-token': 'old-token' }, body, signal });
    assert.equal(result.status, 403, 'does not retry indefinitely');
    assert.deepEqual(calls.map(c => c.url), ['/api/chats', '/api/token', '/api/chats']);
    assert.equal(calls[2].options.headers.get('x-cockpit-token'), 'new-token');
    assert.equal(calls[2].options.body, body);
    assert.equal(calls[2].options.signal, signal);
    assert.equal(context.TOKEN, 'new-token');
  });
}
