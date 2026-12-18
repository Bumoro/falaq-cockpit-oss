'use strict';
// Loads named top-level functions of src/mobile.html into a vm context (one statement per line at column 0).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadChatList = require('./_chat-list.js');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src', 'mobile.html'), 'utf8');
const TOP_LEVEL = /^(?:async function |function |const |let |var |\/\/|document\.|window\.|globalThis\.|addEventListener|for\(|if\(|new |initial|setInterval|<\/script>|\/\*)/;
function source(name) {
  const lines = html.split('\n'), start = lines.findIndex(line => new RegExp('^(?:async )?function ' + name + '\\(').test(line));
  assert.ok(start >= 0, name);
  let end = start + 1;
  while (end < lines.length && !TOP_LEVEL.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}
const line = prefix => html.split('\n').find(text => text.startsWith(prefix)) || assert.fail(prefix);
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(names, extra = {}, lines = []) {
  const ctx = vm.createContext({ esc, Date, Map, Set, JSON, ...extra });
  loadChatList(ctx);
  for (const prefix of lines) vm.runInContext(line(prefix), ctx);
  for (const name of names) vm.runInContext(source(name), ctx);
  return { ctx, run: code => vm.runInContext(code, ctx) };
}
module.exports = { html, source, line, page, esc };
// The whole fleet + chat block (reader, thread, answers) with stub DOM nodes that record markup.
function fleetBlock(extra = {}) {
  const nodes = new Map(), fetches = [];
  const node = id => {
    if (!nodes.has(id)) {
      const el = { id, hidden: false, textContent: '', value: '', style: {}, dataset: {}, attrs: {}, scrollTop: 0, scrollHeight: 1000, clientHeight: 500,
        setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, querySelector: () => ({ focus() {} }), querySelectorAll: () => [], focus() {},
        insertAdjacentElement(_, child) { nodes.set(child.id, child); }, remove() { nodes.delete(id); } };
      let markup = '';
      Object.defineProperty(el, 'innerHTML', { get: () => markup, set(value) { markup = value; for (const m of value.matchAll(/id="([^"]+)"([^>]*)/g)) { const child = node(m[1]); child.hidden = /\shidden(?:[\s>]|$)/.test(m[2]); } } });
      nodes.set(id, el);
    }
    return nodes.get(id);
  };
  const ctx = vm.createContext({ esc, Date, Map, Set, JSON, Promise, AbortController, setTimeout, clearTimeout, encodeURIComponent,
    document: { addEventListener() {}, getElementById: node, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, contains: () => false } } },
    window: {}, H: () => ({}), ago: () => '1m ago', hostLabel: () => 'this Mac', cardColor: () => ({ hex: '#168C89' }), cardHtml: () => '<article>info</article>',
    setHtml: (el, markup) => { el.innerHTML = markup; }, approvalToast() {}, errorText: String, tick: async () => {}, answeredPending: new Map(), pendingKey: () => 'k',
    serverSkew: 0, TAP_MS: 10000, CREATE_MS: 100000, stateClass: s => s, providerKey: c => c.provider || 'claude',
    fetch: async (url, options) => { fetches.push({ url, options }); return { ok: true, text: async () => '[]', json: async () => ({}) }; },
    ...extra });
  loadChatList(ctx);
  ctx.tapFetch = (...args) => ctx.fetch(...args);
  const start = html.indexOf('let fleetPeers=');
  vm.runInContext(html.slice(start, html.indexOf('/* ---- end Phase 3b fleet ---- */', start)), ctx);
  return { ctx, node, nodes, fetches, run: code => vm.runInContext(code, ctx) };
}
module.exports.fleetBlock = fleetBlock;
