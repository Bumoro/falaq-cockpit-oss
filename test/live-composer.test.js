'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadChatList = require('./_chat-list.js');
const html = fs.readFileSync(path.join(process.env.CK_REPO_ROOT || path.join(__dirname, '..'), 'src', 'live.html'), 'utf8');
const between = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

function composer(fetch) {
  const nodes = new Map(), toasts = [];
  const node = id => { if (!nodes.has(id)) nodes.set(id, { id, value: '', textContent: '', hidden: false, style: {}, scrollHeight: 20, dataset: {}, addEventListener() {}, closest: () => null }); return nodes.get(id); };
  const ctx = loadChatList(vm.createContext({ document: { getElementById: node, addEventListener() {}, querySelectorAll: () => [] }, window: {}, matchMedia: () => ({ matches: false }), esc: String, H: () => ({}),
    openChat: 'ck-a', lastCards: [], resumingNow: new Set(), providerKey: () => 'claude', kickScreen() {}, errorText: code => 'error: ' + code, approvalToast: text => toasts.push(text), encodeURIComponent, AbortSignal, fetch }));
  vm.runInContext(between('const panelDrafts=', '// ---- end message box ----'), ctx);
  return { ctx, node, toasts, run: code => vm.runInContext(code, ctx) };
}

test('/live message box: one request per send, text cleared only when it was accepted', async () => {
  const calls = []; let release;
  const h = composer((url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return new Promise(resolve => { release = resolve; }); });
  h.node('pInput').value = ' hello ';
  const first = h.run('sendPanelMessage()'); h.run('sendPanelMessage()');
  assert.deepEqual(calls, [{ url: '/api/chats/ck-a/input', body: { text: 'hello', queue: true } }]);
  release({ ok: false, status: 409, json: async () => ({ error: 'approval pending' }) }); await first;
  assert.equal(h.node('pInput').value, ' hello ');
  assert.equal(h.node('pNotice').textContent, 'error: approval pending');
  const second = h.run('sendPanelMessage()'); release({ ok: true, json: async () => ({}) }); await second;
  assert.equal(h.node('pInput').value, '');
  assert.equal(h.node('pNotice').textContent, 'Sent');
});

test('/live message box: a failure after switching chats leaves the new chat\'s text alone', async () => {
  let release;
  const h = composer(() => new Promise(resolve => { release = resolve; }));
  h.node('pInput').value = 'for a';
  const send = h.run('sendPanelMessage()');
  h.run("openChat='ck-b'"); h.node('pInput').value = 'for b';
  release({ ok: false, status: 400, json: async () => ({ error: 'nope' }) }); await send;
  assert.equal(h.node('pInput').value, 'for b');
  assert.deepEqual(h.toasts, ['error: nope']);
});

test('/live panel: a new chat can type before it is listed; a listed chat that vanishes has ended', () => {
  const h = composer();
  h.run('syncPanelComposer()');
  assert.equal(h.node('pComposer').hidden, false);
  h.run("lastCards=[{controlled:true,_d:'idle',chat:{name:'ck-a',alive:true}}];syncPanelComposer();lastCards=[];syncPanelComposer()");
  assert.equal(h.node('pComposer').hidden, true);
  assert.match(h.node('pNote').innerHTML, /This chat has ended/);
});

test('/live: another Mac\'s approvals can only be refused, whatever their kind; a recognised question stays answerable', () => {
  const ctx = loadChatList(vm.createContext({ esc: String, fleetApproveDisabled: () => false }));
  vm.runInContext(between('const REFUSAL_LABEL=', 'function fleetQueueHtml('), ctx);
  const labels = pending => [...ctx.fleetPendingOptions({ host: 'mini', pending: { promptId: null, menuHash: 'h', options: [{ key: '1', label: 'No, exit' }, { key: '2', label: 'Yes, I accept' }], ...pending } }).matchAll(/option-label">([^<]+)/g)].map(m => m[1]);
  for (const pending of [{ kind: 'permission' }, { kind: 'permission', body: 'x' }, { kind: 'choice' }, {}, { kind: 'choice', body: 'x', menuHash: undefined, promptId: 'p' }]) assert.deepEqual(labels(pending), ['No, exit'], JSON.stringify(pending));
  assert.deepEqual(labels({ kind: 'choice', body: 'Accept the offer?' }), ['No, exit', 'Yes, I accept']);
});
