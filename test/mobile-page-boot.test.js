'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { html } = require('./_mobile-page');
const loadChatList = require('./_chat-list.js');

// A permissive DOM: every element, property and call returns another stub, so the inline script
// runs top to bottom and only real JavaScript errors (such as a TDZ read) can stop it.
function stub() {
  const fn = function () {};
  const store = new Map();
  return new Proxy(fn, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === 'then') return undefined;
      if (store.has(key)) return store.get(key);
      if (['hidden', 'open', 'disabled', 'isConnected'].includes(key)) return false;
      if (['textContent', 'value', 'innerHTML', 'hash'].includes(key)) return '';
      if (key === 'length') return 0;
      if (key === 'contains' || key === 'has') return () => false;
      const child = stub(); store.set(key, child); return child;
    },
    set(_, key, value) { store.set(key, value); return true; },
    apply() { return stub(); },
    construct() { return stub(); },
  });
}
function boot(hash) {
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const document = stub(), timers = [];
  document.querySelectorAll = () => [];
  document.hidden = true;
  const ctx = vm.createContext({ document, window: stub(), location: { hash, hostname: 'localhost' }, history: stub(), localStorage: stub(),
    navigator: stub(), Headers, URL, AbortController, MutationObserver: function () { return { observe() {} }; }, CSS: { escape: String },
    fetch: () => new Promise(() => {}), setTimeout: fn => { timers.push(fn); return 1; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    addEventListener() {}, scrollTo() {}, console });
  ctx.window.fetch = ctx.fetch;
  loadChatList(ctx);
  vm.runInContext(script, ctx);
  return ctx;
}

test('the page boots with an approval link in the URL (no TDZ before state is declared)', () => {
  assert.doesNotThrow(() => boot('#approval-00000000-0000-4000-8000-000000000001'));
  assert.doesNotThrow(() => boot('#new-chat'));
  assert.doesNotThrow(() => boot('#chat=mini/ck-a'));
  assert.doesNotThrow(() => boot(''));
});
