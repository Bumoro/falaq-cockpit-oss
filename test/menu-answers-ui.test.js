'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadChatList = require('./_chat-list.js');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const source = page => fs.readFileSync(path.join(root, 'src', page + '.html'), 'utf8');
function load(ctx, html, name) {
  const start = html.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, name);
  const firstEnd = html.indexOf('\n', start);
  const end = html.slice(start, firstEnd).endsWith('}') ? firstEnd : html.indexOf('\n}', firstEnd) + 2;
  vm.runInContext(html.slice(start, end), ctx);
}
const pending = () => ({ kind: 'choice', promptId: null, menuHash: '0123456789abcdef', title: 'Choose a mode', options: [{ key: '1', label: 'Accept once' }, { key: '2', label: 'Auto-accept edits', persistent: true }, { key: '3', label: 'Decline' }] });
function localHarness(page) {
  const html = source(page), calls = [], ctx = vm.createContext({
    esc: String, cardColor: () => ({ hex: '#fff' }), stateClass: x => x, providerKey: () => 'claude',
    stateLabelHtml: String, colorTag: () => '', agentsOf: () => [], ago: () => '',
    ctxHtml: () => '', controlledActionsHtml: () => '', answeredPending: new Map(), H: () => ({}), CK_NAME: /^ck-/,
    document: { querySelectorAll: () => [] }, lastJSON: '', lastPendingJSON: '', tick: async () => {},
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true }; },
    setTimeout: () => {}, alert: message => assert.fail(message), approvalToast: message => assert.fail(message),
  });
  ctx.tapFetch = (...args) => ctx.fetch(...args);
  loadChatList(ctx);
  load(ctx, html, 'errorText');
  for (const name of ['pendingKey', 'isAnswered', ...(page === 'mobile' ? ['restoreAnswer'] : []), 'answerCard']) load(ctx, html, name);
  if (page === 'chat') vm.runInContext(html.match(/^const SCREEN_KEYS=.*$/m)[0], ctx);
  if (page === 'chat') for (const name of ['screenControlsHTML', 'approvalTargetHTML', 'pendingCardHTML']) load(ctx, html, name);
  if (page === 'mobile') vm.runInContext(html.match(/^const REFUSAL_LABEL=.*$/m)[0], ctx);
  if (page !== 'chat') for (const name of ['codexAttention', 'chatLink', 'questionHtml', 'permissionLine', 'isBound', 'blindPermission', 'approvalTargetHtml', 'answerOptions', 'pendingHtml', 'shortCwd', 'providerName', 'cardAgo', 'cardHtml']) load(ctx, html, name);
  return { html, ctx, calls, render: p => page === 'chat' ? ctx.pendingCardHTML('ck-test', p) : ctx.cardHtml({ controlled: true, chat: { name: 'ck-test' }, pending: p, _d: 'needs_you' }) };
}
for (const page of ['chat', 'mobile']) {
  test(`${page}: local multiline question context is escaped above options and screen fallback`, () => {
    const h = localHarness(page);
    h.ctx.esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const p = { ...pending(), questionBody: 'Which audience?\n Include <customers> & partners.' };
    for (const menuHash of [p.menuHash, undefined]) {
      const rendered = h.render({ ...p, menuHash });
      const body = '<pre>Which audience?\n Include &lt;customers&gt; &amp; partners.</pre>';
      assert.ok(rendered.includes(body), 'complete question body keeps line breaks and escapes markup');
      assert.doesNotMatch(rendered, /<customers>/);
      const next = menuHash ? 'class="option-row' : page === 'chat' ? 'Show screen' : 'This one needs the screen.';
      assert.ok(rendered.indexOf(body) < rendered.indexOf(next), 'question context precedes the answer controls');
    }
  });
  test(`${page}: screen-bound local options hide persistent choices and submit the exact hash`, async () => {
    const h = localHarness(page), p = pending(), rendered = h.render(p);
    assert.match(rendered, /class="option-row/);
    assert.match(rendered, /data-menu-hash="0123456789abcdef"/);
    assert.match(rendered, /Accept once/);
    assert.doesNotMatch(rendered, /Auto-accept edits/);
    // The operator, 2026-12-04: the link opens the detail view's screen + keypad instead of /chat.
    if (page === 'mobile') assert.match(rendered, /data-action="open-detail" data-free-text="1" data-chat="ck-test">Answer on the screen ›/);
    const pkey = h.ctx.pendingKey('ck-test', p);
    const button = { dataset: { chat: 'ck-test', key: '1', menuHash: p.menuHash, promptId: '', pkey: page === 'chat' ? encodeURIComponent(pkey) : pkey }, closest: () => ({ querySelectorAll: () => [button] }) };
    await h.ctx.answerCard(button);
    assert.equal(h.calls[0].url, '/api/chats/ck-test/menu-key');
    assert.deepEqual(JSON.parse(h.calls[0].options.body), { key: '1', menuHash: p.menuHash });
    assert.equal(h.ctx.isAnswered('ck-test', p), true);
    assert.equal(h.ctx.isAnswered('ck-test', { ...p, menuHash: 'abcdef0123456789' }), false, 'same-looking next menu remains answerable');
  });
  test(`${page}: a stale screen answer refreshes without retrying or suppressing the next menu`, async () => {
    const h = localHarness(page), p = pending(); let refreshes = 0;
    h.ctx.fetch = async (url, options) => { h.calls.push({ url, options }); return { ok: false, status: 409, json: async () => ({ error: 'prompt changed' }) }; };
    h.ctx.approvalToast = text => assert.match(text, /Prompt changed/); h.ctx.tick = async () => { refreshes++; };
    const key = h.ctx.pendingKey('ck-test', p), button = { dataset: { chat: 'ck-test', key: '1', menuHash: p.menuHash, pkey: page === 'chat' ? encodeURIComponent(key) : key }, closest: () => ({ querySelectorAll: () => [button] }) };
    await h.ctx.answerCard(button);
    assert.equal(h.calls.length, 1); assert.equal(refreshes, 1); assert.equal(h.ctx.answeredPending.size, 0);
  });
}
for (const page of ['chat', 'mobile']) {
  for (const reason of ['use the chat', 'use approve']) test(`${page}: ${reason} refusal gives the correct recovery without retrying`, async () => {
    const h = localHarness(page), p = pending(), notices = []; let refreshes = 0;
    h.ctx.fetch = async (url, options) => { h.calls.push({ url, options }); return { ok: false, status: 409, json: async () => ({ error: reason }) }; };
    h.ctx.approvalToast = text => notices.push(text); h.ctx.tick = async () => { refreshes++; };
    const pkey = h.ctx.pendingKey('ck-test', p), button = { dataset: { chat: 'ck-test', key: '1', menuHash: p.menuHash, pkey: page === 'chat' ? encodeURIComponent(pkey) : pkey }, closest: () => ({ querySelectorAll: () => [button] }) };
    await h.ctx.answerCard(button);
    assert.equal(h.calls.length, 1); assert.equal(refreshes, 1); assert.equal(h.ctx.answeredPending.size, 0);
    if (reason === 'use the chat') assert.match(notices[0], page === 'mobile' ? /Open ⋯ → Screen/ : /Show screen \+ keypad/);
    else assert.deepEqual(notices, []);
  });
}
test('mobile: a controlled nothing-parsed needs-you card opens the screen to answer', () => {
  const h = localHarness('mobile');
  assert.match(h.render({ kind: 'none', options: [] }), /data-action="open-detail" data-free-text="1" data-chat="ck-test">Answer on the screen ›/);
});
test('chat: screen-bound buttons offer screen controls as an alternative; unparsed options require them', () => {
  const h = localHarness('chat');
  for (const menuHash of [pending().menuHash, undefined]) {
    const rendered = h.render({ ...pending(), menuHash });
    if (menuHash) {
      assert.match(rendered, /data-action="answer-card"/);
      assert.match(rendered, /<div class="answer-status">Or use Show screen \+ keypad\.<\/div>/);
      assert.doesNotMatch(rendered, /This one needs the screen|answer at the desk/);
    } else {
      assert.doesNotMatch(rendered, /data-action="answer-card"/);
      assert.match(rendered, /This one needs the screen\. Use Show screen \+ keypad, or answer at the desk\./);
      assert.doesNotMatch(rendered, /Or use Show screen/);
    }
    assert.match(rendered, /data-action="show-screen"/);
    // The operator, 2026-12-04: the /chat keypad answers on the screen (arrows, Enter, Esc, numbers) plus typed text.
    for (const key of ['Up', 'Down', 'Escape', 'Enter']) assert.ok(rendered.includes(`data-action="menu-nav" data-chat="ck-test" data-t="key" data-key="${key}"`), key);
    assert.match(rendered, /<form class="menu-type" data-chat="ck-test" hidden>/, 'the keys stay hidden until Show screen');
  }
});
test('chat: nothing-parsed needs-you state exposes the screen and its keypad', () => {
  const h = localHarness('chat'), dock = { innerHTML: '', hidden: true };
  Object.assign(h.ctx, { NAME: 'ck-test', sending: false, document: { getElementById: () => dock } });
  load(h.ctx, h.html, 'renderPending');
  h.ctx.renderPending({ state: 'needs_you', pending: { kind: 'none' } });
  assert.equal(dock.hidden, false);
  assert.match(dock.innerHTML, /This one needs the screen\. Use Show screen \+ keypad, or answer at the desk\./);
  assert.match(dock.innerHTML, /Show screen/);
  for (const key of ['Up', 'Down', 'Escape', 'Enter', '1']) assert.match(dock.innerHTML, new RegExp('data-key="' + key + '"'));
});
test('chat: screen text is fetched safely; the keypad sends only listed keys, in order', async () => {
  const h = localHarness('chat'), pre = { hidden: true, textContent: '', scrollHeight: 900, scrollTop: 0 }, keypad = { hidden: true }, controls = { querySelector: selector => selector === '.menu-screen' ? pre : toggle, querySelectorAll: () => [keypad] };
  const toggle = { dataset: { chat: 'ck-test' }, closest: () => controls, setAttribute() {} };
  h.ctx.fetch = async (url, options) => { h.calls.push({ url, options }); return { ok: true, text: async () => '\x1b]0;title\x07\x1b[32m<script>unsafe</script>\x1b[0m\x00' }; };
  vm.runInContext('var screenSkew = 0;\n' + h.html.match(/^let screenKeyChain=.*$/m)[0] + '\n' + h.html.match(/^const TAP_MS=10000,KEY_GRACE_MS=.*$/m)[0], h.ctx);
  h.ctx.document.getElementById = () => ({ classList: { contains: () => false } });
  Object.assign(h.ctx, { AbortController, clearTimeout: () => {} });
  load(h.ctx, h.html, 'stripAnsi'); load(h.ctx, h.html, 'showMenuScreen'); load(h.ctx, h.html, 'postScreenKeys'); load(h.ctx, h.html, 'menuNavigate');
  await h.ctx.showMenuScreen(toggle);
  assert.equal(h.calls[0].url, '/api/chats/ck-test/screen'); assert.equal(pre.hidden, false); assert.equal(keypad.hidden, false, 'the keys appear only with the screen'); assert.equal(pre.textContent, '<script>unsafe</script>'); assert.equal(pre.scrollTop, pre.scrollHeight, 'current dialog is visible at the bottom of the capture');
  for (const [t, key] of [['key', 'C-c'], ['key', 'Delete'], ['text', 'rm -rf /']]) await h.ctx.menuNavigate({ dataset: { chat: 'ck-test', t, key } });
  assert.equal(h.calls.length, 1, 'keys outside SCREEN_KEYS are never sent');
  pre.hidden = true;
  for (const [t, key] of [['key', 'Up'], ['key', 'Down'], ['key', 'Escape'], ['key', 'Enter'], ['text', '2']]) {
    await h.ctx.menuNavigate({ dataset: { chat: 'ck-test', t, key }, closest: () => controls });
    assert.equal(h.calls.at(-1).url, '/api/chats/ck-test/term');
    assert.deepEqual(JSON.parse(h.calls.at(-1).options.body), { t, v: key });
  }
});
for (const page of ['mobile', 'live']) {
  function fleetHarness() {
    const html = source(page), calls = [], ctx = vm.createContext({ document: { addEventListener() {}, querySelectorAll: () => [], body: { classList: { contains: () => false } } }, esc: String, ago: () => '', codexAttention: () => false, stateClass: x => x, H: () => ({}), setTimeout, clearTimeout, AbortController, alert: message => assert.fail(message), fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({}) }; } });
    loadChatList(ctx); Object.assign(ctx, { setHtml: (el, markup) => { el.innerHTML = markup; }, hostLabel: () => 'this Mac' });
    vm.runInContext(html.slice(html.indexOf('let fleetPeers='), html.indexOf('/* ---- end Phase 3b fleet ---- */', html.indexOf('let fleetPeers='))), ctx);
    ctx.p = pending();
    ctx.tapFetch = (...args) => ctx.fetch(...args);
    vm.runInContext("fleetPeers=[{alias:'laptop',status:'online'}];fleetCards=[{host:'laptop',chat:{name:'ck-peer'},pending:p,_d:'needs_you'}];fleetTick=async()=>{}", ctx);
    return { html, ctx, calls, run: js => vm.runInContext(js, ctx) };
  }
  test(`${page}: peer screen-menu rows hide persistent choices and respect stale/offline state`, () => {
    const h = fleetHarness(), rendered = h.run('fleetCardHtml(fleetCards[0])');
    assert.match(rendered, /class="option-row/); assert.match(rendered, /data-fleet-action="menu-key"/); assert.doesNotMatch(rendered, /Auto-accept edits|disabled/);
    h.run('fleetCards[0].stale=true'); assert.match(h.run('fleetCardHtml(fleetCards[0])'), / disabled/);
    h.run("fleetCards[0].stale=false;fleetPeers[0].status='offline'"); assert.match(h.run('fleetCardHtml(fleetCards[0])'), / disabled/);
    assert.doesNotMatch(rendered, /menu-nav|\/term/);
  });
  test(`${page}: peer option dispatch forwards only the chosen key and displayed hash`, async () => {
    const h = fleetHarness(), row = { dataset: { host: 'laptop', name: 'ck-peer' } };
    h.ctx.button = { dataset: { fleetAction: 'menu-key', choice: '3', menuHash: pending().menuHash }, closest: selector => selector === '[data-host]' ? row : null };
    await h.run('fleetHandleAction(button)');
    assert.equal(h.calls[0].url, '/api/peers/laptop/chats/ck-peer/menu-key');
    assert.deepEqual(JSON.parse(h.calls[0].options.body), { key: '3', menuHash: pending().menuHash });
    h.run('fleetCards[0].stale=true'); await h.run('fleetHandleAction(button)'); assert.equal(h.calls.length, 1);
  });
  test(`${page}: successive identical options clear the old screen and render current escaped question context`, async () => {
    const h = fleetHarness(), screen = { textContent: 'First question screen' }, panel = { innerHTML: '' };
    h.ctx.document.getElementById = id => id === 'fleetScreen' ? screen : id === 'fleetPending' ? panel : null;
    h.ctx.esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    h.run('fleetPanelCard=fleetCards[0]');
    let resolveRead;
    h.ctx.fetch = async () => ({ ok: true, text: () => new Promise(resolve => { resolveRead = resolve; }) });
    const oldRead = h.run("fleetReadContent('screen')");
    await new Promise(resolve => setImmediate(resolve));
    h.run("fleetCards=[{...fleetCards[0],pending:{...p,title:'Second <question>',body:'Current <body>',menuHash:'abcdef0123456789'}}]");
    if (page === 'mobile') h.run('fleetRenderPanelPending()');
    else { h.run('fleetInvalidatePanelScreen(fleetCards[0])'); panel.innerHTML = h.run('fleetCardHtml(fleetCards[0])'); }
    assert.match(panel.innerHTML, /Second &lt;question&gt;/);
    assert.match(panel.innerHTML, /Current &lt;body&gt;/);
    assert.match(panel.innerHTML, /data-menu-hash="abcdef0123456789"/);
    assert.doesNotMatch(panel.innerHTML, /Choose a mode|0123456789abcdef/);
    assert.match(screen.textContent, /Question changed/);
    resolveRead('Late first question screen'); await oldRead;
    assert.match(screen.textContent, /Question changed/);
  });
  if (page === 'mobile') test('mobile: peer reader includes the same actionable fallback rows', async () => {
    const h = fleetHarness(), panel = { setAttribute() {}, querySelector: () => ({ focus() {} }) };
    Object.assign(h.ctx, { panel, window: {}, document: { body: { classList: { add() {} } }, getElementById: () => null } });
    h.run('fleetArea=()=>panel;fleetReadContent=async()=>{}');
    await h.run('fleetRead(fleetCards[0])');
    assert.match(panel.innerHTML, /id="fleetPending" data-host="laptop" data-name="ck-peer"/);
    assert.match(panel.innerHTML, /data-fleet-action="menu-key"/); assert.doesNotMatch(panel.innerHTML, /Auto-accept edits|menu-nav/);
  });
}
