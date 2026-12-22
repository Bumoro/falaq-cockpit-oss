'use strict';
// Loads the /new page modules (src/ck-*.js and the shared files they sit on) into one vm context,
// the way new.html's <script src> tags do, with a recording fetch and an in-memory localStorage.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const ORDER = ['md.js', 'chat-list.js', 'files-view.js', 'ck-util.js', 'ck-store.js', 'ck-router.js', 'ck-list.js', 'ck-conversation.js', 'ck-composer.js', 'ck-cards.js', 'ck-terminal.js', 'ck-newchat.js', 'ck-more.js'];

// respond(url, options) -> { status, body } | body; held when hold() is on, until release().
function ckPage({ respond = () => ({}), files = ORDER, extra = {}, storage = new Map() } = {}) {
  const fetches = [], held = [];
  let holding = false;
  const reply = (url, options) => {
    if (url === '/api/token') return { ok: true, status: 200, headers: { get: () => null }, text: async () => 'tok' };
    const out = respond(url, options) ?? {};
    const status = out && typeof out.status === 'number' ? out.status : 200, body = out && 'body' in out ? out.body : out;
    return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body };
  };
  const fetch = (url, options = {}) => {
    if (url !== '/api/token') fetches.push({ url, options, body: options.body ? JSON.parse(options.body) : undefined });
    if (!holding || url === '/api/token') return Promise.resolve(reply(url, options));
    return new Promise(resolve => held.push(() => resolve(reply(url, options))));
  };
  const localStorage = { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) };
  const ctx = vm.createContext({ console, fetch, localStorage, location: { hash: '' }, TextEncoder, AbortController, URLSearchParams, btoa,
    setTimeout, clearTimeout, setInterval, clearInterval, confirm: () => true, ...extra });
  ctx.window = ctx;
  for (const file of files.filter(f => fs.existsSync(path.join(root, 'src', f)))) vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), ctx, { filename: file });
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  return {
    ctx, fetches, flush, storage, run: code => vm.runInContext(code, ctx),
    calls: () => fetches.map(f => f.url),
    hold(on) { holding = on; },
    async release() { while (held.length) held.shift()(); await flush(); },
  };
}

// A tiny element: enough DOM for the modules' querySelector / dataset / closest use in tests.
class El {
  constructor(attrs = {}, parent = null) { this.dataset = { ...(attrs.dataset || {}) }; this.attrs = {}; this.parent = parent; this.value = attrs.value || ''; this.innerHTML = ''; this.hidden = false; this.disabled = false; this.textContent = ''; this.placeholder = ''; this.checked = !!attrs.checked; this.children = attrs.children || {}; this.classList = { toggle() {} }; this.matchesSel = attrs.matches || []; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  closest(sel) { for (let el = this; el; el = el.parent) if (el.matchesSel.includes(sel)) return el; return null; }
  querySelector(sel) { return this.children[sel] || null; }
  querySelectorAll() { return []; }
  insertAdjacentHTML(_, html) { this.innerHTML += html; }
}
module.exports = { ckPage, El, root, ORDER };
