'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src', 'mobile.html'), 'utf8');
// A top-level function runs from its declaration to the line before the next top-level statement
// (the pages keep one statement per line at column 0; function bodies are indented or close with '}').
const TOP_LEVEL = /^(?:async function |function |const |let |var |\/\/|document\.|window\.|globalThis\.|addEventListener|for\(|if\(|new |initial|setInterval|<\/script>)/;
function extract(text, name) {
  const lines = text.split('\n'), start = lines.findIndex(line => new RegExp('^(?:async )?function ' + name + '\\(').test(line));
  assert.ok(start >= 0, name);
  let end = start + 1;
  while (end < lines.length && !TOP_LEVEL.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}
const source = name => extract(html, name);
function context(extra = {}) {
  const ctx = vm.createContext({ esc: String, AbortController, clearTimeout, Date, ...extra });
  return ctx;
}

test('tapFetch gives up after 10 s with the unknown-delivery error and carries a server-clock deadline', async () => {
  let pending, timer;
  const ctx = context({
    serverSkew: -5000, document: { body: { classList: { contains: () => false } } },
    setTimeout: (callback, ms) => { timer = { callback, ms }; return 1; },
    fetch: (url, options) => new Promise((resolve, reject) => {
      pending = { url, options };
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  vm.runInContext(html.match(/^const TAP_MS=.*$/m)[0] + '\n' + html.match(/^const KEY_GRACE_MS=.*$/m)[0] + '\n' + source('tapFetch') + '\n' + source('timedFetch'), ctx);
  const before = Date.now();
  const tap = ctx.tapFetch('/api/chats/ck-a/approve', { method: 'POST', headers: { 'x-cockpit-token': 't' }, body: '{}' });
  assert.equal(timer.ms, 13000, 'a tap waits its 10 s deadline plus the 3 s grace');
  const deadline = Number(pending.options.headers['x-ck-deadline']);
  assert.ok(deadline >= before - 5000 + 10000 && deadline <= Date.now() - 5000 + 10000, 'deadline is now + 10 s on the server clock');
  assert.equal(pending.options.headers['x-cockpit-token'], 't');
  timer.callback();
  await assert.rejects(tap, /^Error: 504$/);
  assert.equal(pending.options.signal.aborted, true);
});

test('tapFetch keeps its 10 s timer through a stalled body and maps an expired tap to readable copy', async () => {
  let timer;
  const stalled = { ok: true, status: 200, text: () => new Promise((resolve, reject) => stalled.signal.addEventListener('abort', () => reject(new Error('aborted')))) };
  const ctx = context({ serverSkew: 0, document: { body: { classList: { contains: () => false } } },
    setTimeout: (callback, ms) => { timer = { callback, ms }; return 1; },
    fetch: async (url, options) => { stalled.signal = options.signal; return stalled; } });
  vm.runInContext(html.match(/^const TAP_MS=.*$/m)[0] + '\n' + html.match(/^const KEY_GRACE_MS=.*$/m)[0] + '\n' + source('tapFetch') + '\n' + source('timedFetch'), ctx);
  const tap = ctx.tapFetch('/api/chats/ck-a/approve', { method: 'POST', headers: {} });
  await new Promise(resolve => setImmediate(resolve));
  timer.callback();
  await assert.rejects(tap, /^Error: 504$/, 'headers arrived but the body never did: unknown delivery');
  ctx.fetch = async () => ({ ok: false, status: 409, text: async () => '{"error":"request expired"}' });
  const expired = await ctx.tapFetch('/api/chats/ck-a/approve', { method: 'POST', headers: {} });
  assert.equal((await expired.json()).error, "That tap took too long and wasn't sent. Try again.");
});

test('tapFetch sends nothing while the page is offline', async () => {
  let calls = 0;
  const ctx = context({ serverSkew: 0, setTimeout, document: { body: { classList: { contains: name => name === 'is-offline' } } }, fetch: async () => { calls++; } });
  vm.runInContext(html.match(/^const TAP_MS=.*$/m)[0] + '\n' + html.match(/^const KEY_GRACE_MS=.*$/m)[0] + '\n' + source('tapFetch') + '\n' + source('timedFetch'), ctx);
  await assert.rejects(ctx.tapFetch('/api/chats/ck-a/wrap', { method: 'POST' }), /offline/);
  assert.equal(calls, 0);
});

test('every phone mutation goes through tapFetch', () => {
  for (const fn of ['createChat', 'applyUpdate', 'decidePeerApproval']) assert.doesNotMatch(source(fn), /tapFetch\(/, fn + ' is not a 10 s tap');
  for (const fn of ['answerCard', 'wrapChat', 'killChat', 'fleetMutation', 'dismissDuplicate', 'saveKillDuplicate', 'updateTask']) {
    assert.match(source(fn), /await tapFetch\(/, fn);
    assert.doesNotMatch(source(fn), /await fetch\(/, fn);
  }
});

test('a question shown in the title is not repeated as a body', () => {
  const ctx = context();
  vm.runInContext(source('questionHtml'), ctx);
  const once = ctx.questionHtml({ title: 'Which audience should the launch email target first?', questionBody: 'Which audience should the launch email target first?' });
  assert.equal(once.split('Which audience').length - 1, 1);
  const context2 = ctx.questionHtml({ title: 'Which audience?', questionBody: 'Audience\nWhich audience?' });
  assert.equal(context2, '<div class="q">Audience\nWhich audience?</div>');
  assert.match(ctx.questionHtml({ title: 'Choose a mode', questionBody: 'Different detail' }), /Choose a mode<pre>Different detail<\/pre>/);
});

test('setHtml replaces only the top-level nodes whose markup changed', () => {
  // Fake DOM: markup is a '|'-separated list of nodes; each node's outerHTML is its text.
  const node = text => ({ outerHTML: text, replaceWith(other) { el.childNodes[el.childNodes.indexOf(this)] = other; replaced.push(other.outerHTML); } });
  const replaced = [], el = { childNodes: [], contains: () => false, replaceChildren(...nodes) { this.childNodes = nodes; replaced.push('*all*'); } };
  const ctx = context({ document: { activeElement: null, createElement: () => {
    const template = { content: { childNodes: [] } };
    Object.defineProperty(template, 'innerHTML', { set(html) { template.content.childNodes = html.split('|').map(node); } });
    return template;
  } } });
  vm.runInContext(source('focusKey') + '\n' + source('setHtml'), ctx);
  ctx.setHtml(el, 'a|b|c');
  const kept = el.childNodes[0];
  ctx.setHtml(el, 'a|b|c');
  ctx.setHtml(el, 'a|B|c');
  assert.deepEqual(replaced, ['*all*', 'B']);
  assert.equal(el.childNodes[0], kept, 'an unchanged card keeps its DOM node');
  ctx.setHtml(el, 'a|B');
  assert.equal(replaced.at(-1), '*all*', 'a different node count rebuilds the region');
});

test('the phone page shortens home paths and keeps the last two segments', () => {
  const ctx = context();
  vm.runInContext(source('shortCwd'), ctx);
  assert.equal(ctx.shortCwd('/Users/alex/work/dialog'), '~/work/dialog');
  assert.equal(ctx.shortCwd('/Users/alex/falaq/clients/acme/seo'), '~/…/acme/seo');
  assert.equal(ctx.shortCwd(''), '');
});

test('a phone 60 s behind the server still gets a live deadline from a fleet response', async () => {
  const serverNow = () => Date.now() + 60000;
  const sent = [];
  const window = { fetch: async (url, options = {}) => { sent.push({ url, options });
    return { status: 200, ok: true, text: async () => '{}', headers: new Headers({ date: new Date(serverNow()).toUTCString() }) }; } };
  const ctx = context({ window, Headers, setTimeout, serverSkew: 0, document: { body: { classList: { contains: () => false } } } });
  vm.runInContext(html.slice(html.indexOf('const cockpitNativeFetch'), html.indexOf('window.fetch = cockpitFetch;') + 'window.fetch = cockpitFetch;'.length) +
    '\nvar fetch = window.fetch;\n' + html.match(/^const TAP_MS=.*$/m)[0] + '\n' + html.match(/^const KEY_GRACE_MS=.*$/m)[0] + '\n' + source('tapFetch') + '\n' + source('timedFetch'), ctx);
  await ctx.fetch('/api/fleet', { headers: {} });
  assert.ok(Math.abs(ctx.serverSkew - 60000) <= 1500, `skew ${ctx.serverSkew}`);
  await ctx.tapFetch('/api/chats/ck-a/approve', { method: 'POST', headers: {} });
  const deadline = Number(sent.at(-1).options.headers['x-ck-deadline']);
  assert.ok(deadline > serverNow() + 8000, 'the server still sees about 10 s left');
});

test('a blind permission card fails closed to refusal options only', () => {
  const ctx = context();
  vm.runInContext(source('blindPermission') + '\n' + html.match(/^const REFUSAL_LABEL=.*$/m)[0] + '\n' + source('answerOptions'), ctx);
  assert.equal(ctx.answerOptions({ kind: 'permission', displayCommand: '  \n ', options: [{ key: '1', label: 'Yes' }, { key: '2', label: ' No ' }] }).length, 1, 'whitespace-only command is blind');
  const labels = ['1. Yes', 'Yes', 'Always allow this tool', 'Accept', 'Continue', 'Grant access', 'No', 'No, and tell Claude what to do differently', 'Esc to cancel', 'Nothing yet', '2. Deny', "Don't allow", 'Reject', 'decline', 'Not now'];
  const options = labels.map((label, i) => ({ key: String(i + 1), label }));
  assert.deepEqual(ctx.answerOptions({ kind: 'permission', options }).map(o => o.label), ['No', 'No, and tell Claude what to do differently', 'Esc to cancel', '2. Deny', "Don't allow", 'Reject', 'decline', 'Not now']);
  assert.equal(ctx.answerOptions({ kind: 'permission', displayCommand: 'ls', options }).length, labels.length);
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  assert.ok(chat.includes("(!blind||/^(?:\\d+\\.\\s*)?(?:no|cancel|esc|deny|reject|decline|don['’]t allow|do not allow|not now)\\b/i.test(String(o.label||'').trim()))"), '/chat uses the same allowlist');
  assert.ok(html.includes("const REFUSAL_LABEL=/^(?:\\d+\\.\\s*)?(?:no|cancel|esc|deny|reject|decline|don['’]t allow|do not allow|not now)\\b/i;"), '/m uses the same allowlist');
});

test('local queued sends never name a null host; peer retries report what happened', () => {
  assert.match(html, /textContent=panelCard\.host\?\(result\.queued\?'Queued for delivery to '\+panelCard\.host:'Sent'\):queueOnBusy\?/);
});

test('fleet cards share the fail-closed guard and own-answer handling', () => {
  const ctx = context({ fleetApproveDisabled: () => false, fleetPeer: card => card.host === 'laptop' });
  require('./_chat-list.js')(ctx);
  vm.runInContext(html.match(/^const REFUSAL_LABEL=.*$/m)[0], ctx);
  for (const name of ['isBound', 'blindPermission', 'approvalTargetHtml', 'answerOptions', 'peerLink', 'fleetPendingContext', 'peerPromptKey', 'fleetPendingOptions']) vm.runInContext(source(name), ctx);
  ctx.peerAnswered = null;
  const blind = { host: 'laptop', pending: { kind: 'permission', title: 'Approve?', promptId: 'p1', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'Always allow' }, { key: '3', label: 'No' }] } };
  const rendered = ctx.fleetPendingContext(blind) + ctx.fleetPendingOptions(blind);
  assert.doesNotMatch(rendered, /data-choice="1"|data-choice="2"/);
  assert.match(rendered, /data-choice="3"/);
  assert.match(rendered, /Approve this on laptop’s own Cockpit page; the command isn’t shared between machines\./);
  const question = { pending: { kind: 'choice', title: 'Which?', body: 'Which?', promptId: null, menuHash: 'a'.repeat(16), options: [{ key: '1', label: 'A' }, { key: '2', label: 'Type something.', freeText: true }] } };
  const asked = ctx.fleetPendingOptions(question);
  assert.match(asked, /data-choice="1"/);
  assert.doesNotMatch(asked, /data-choice="2"/);
  assert.match(asked, /Type your own answer at the desk/);
  const mini = { ...question, host: 'mini', chat: { name: 'ck-a' } };
  ctx.peerAnswered = { prompt: ctx.peerPromptKey(mini), at: Date.now() };
  assert.match(ctx.fleetPendingOptions(mini), /^<div[^>]*>Sent, waiting for mini…<\/div>$/);
  assert.match(ctx.fleetPendingOptions({ ...mini, pending: { ...mini.pending, menuHash: 'b'.repeat(16) } }), /data-choice="1"/, 'the next prompt is answerable at once');
  ctx.peerAnswered.at -= 21000;
  assert.match(ctx.fleetPendingOptions(mini), /data-choice="1"/, 'an answer that changed nothing can be tried again');
});

test('a local card in fleet mode keeps the normal blind copy', () => {
  const ctx = context({ fleetPeer: () => undefined });
  require('./_chat-list.js')(ctx);
  for (const name of ['isBound', 'blindPermission', 'approvalTargetHtml', 'peerLink', 'fleetPendingContext']) vm.runInContext(source(name), ctx);
  const rendered = ctx.fleetPendingContext({ host: 'mini', pending: { kind: 'permission', title: 'Approve?', promptId: 'p1', options: [] } });
  assert.match(rendered, /can’t show what this approves/);
  assert.doesNotMatch(rendered, /own Cockpit page/);
});

test('the opener comes from the tapped element, not focus (iOS Safari does not focus a tapped button)', () => {
  assert.match(html, /openDetail\(el\.dataset\.chat,!!el\.dataset\.freeText,el\)/);
  assert.match(html, /if\(action==='read'\)\{await fleetRead\(card,button\);return;\}/);
  assert.match(source('fleetRead'), /fleetLastFocus=from\|\|document\.activeElement/);
  assert.match(source('fleetCardHtml'), /id="fleet-'/, 'peer cards carry a stable id for the Back anchor');
});

test('launches share one long-timeout helper with readable errors', () => {
  assert.match(source('decidePeerApproval'), /timedFetch\([^;]*CREATE_MS,true\)/);
  assert.match(source('decidePeerApproval'), /errorText\(error\.message/);
  assert.match(source('createChat'), /timedFetch\('\/api\/chats',[^;]*CREATE_MS,false\)/);
  assert.match(source('tapFetch'), /return timedFetch\(url,options,\(typeof deadline==='number'\?Math\.max\(0,deadline-Date\.now\(\)-serverSkew\):TAP_MS\)\+KEY_GRACE_MS,deadline\)/);
  assert.match(source('tapFetch'), /async function tapFetch\(url,options=\{\},deadline=true\)/);
});

test('a blind card with no refusal option is never a dead end', () => {
  const ctx = context({ pendingKey: () => 'k', isAnswered: () => false });
  vm.runInContext(html.match(/^const REFUSAL_LABEL=.*$/m)[0], ctx);
  for (const name of ['isBound', 'blindPermission', 'approvalTargetHtml', 'answerOptions', 'questionHtml', 'permissionLine', 'chatLink', 'pendingHtml']) vm.runInContext(source(name), ctx);
  const pending = { kind: 'permission', title: 'Proceed?', promptId: 'p1', options: ['Always allow', 'Accept', 'Continue'].map((label, i) => ({ key: String(i + 1), label })) };
  const rendered = ctx.pendingHtml({ chat: { name: 'ck-a' } }, pending);
  assert.doesNotMatch(rendered, /data-action="answer-card"/);
  assert.match(rendered, /Answer on the screen ›/);
  const withDeny = ctx.pendingHtml({ chat: { name: 'ck-a' } }, { ...pending, options: [...pending.options, { key: '4', label: 'Deny' }] });
  assert.match(withDeny, /data-key="4"/);
  assert.doesNotMatch(withDeny, /data-key="[123]"/);
});

test('phone keystrokes leave one at a time, in order, and a failure drops the rest', async () => {
  const sent = [], toasts = [];
  let release;
  const ctx = context({ H: () => ({}), setTimeout: () => 0, approvalToast: text => toasts.push(text), errorText: String,
    fleetPanelCard: { host: null, chat: { name: 'ck-a' } }, fleetView: 'messages', fleetReadContent: () => {},
    termQueue: [], termDraining: false, termEchoTimer: null, serverSkew: 0, TAP_MS: 10000, TAP_EXPIRED: 'expired', KEY_FAILED: 'key failed',
    document: { body: { classList: { contains: () => false } } },
    tapFetch: (url, options) => { sent.push(JSON.parse(options.body)); return new Promise(resolve => { release = ok => resolve({ ok, status: ok ? 200 : 409, json: async () => ({ error: 'request expired' }) }); }); } });
  vm.runInContext(source('enqueueTerm') + '\n' + source('drainTerm'), ctx);
  ctx.enqueueTerm({ t: 'key', v: 'Down' }); ctx.enqueueTerm({ t: 'key', v: 'Down' }); ctx.enqueueTerm({ t: 'text', v: 'he' }); ctx.enqueueTerm({ t: 'text', v: 'llo' }); ctx.enqueueTerm({ t: 'key', v: 'Enter' });
  assert.equal(sent.length, 1, 'never two in flight');
  for (let i = 0; i < 3; i++) { release(true); await new Promise(resolve => setImmediate(resolve)); }
  release(true); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [{ t: 'key', v: 'Down' }, { t: 'key', v: 'Down' }, { t: 'text', v: 'hello' }, { t: 'key', v: 'Enter' }]);
  ctx.enqueueTerm({ t: 'key', v: 'Up' }); ctx.enqueueTerm({ t: 'key', v: 'Enter' });
  release(false); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 5, 'after a refusal the queued Enter is dropped, never sent late');
  assert.deepEqual(toasts, ['key failed'], 'a raw server error is never shown');
  ctx.fleetPanelCard = { host: 'laptop', chat: { name: 'ck-b' } };
  ctx.enqueueTerm({ t: 'key', v: 'Down' });
  assert.equal(sent.length, 5, 'peer chats have no keypad route');
});

test('a queued key keeps the deadline from its tap; an expired one and everything after it are dropped', async () => {
  const sent = [], toasts = [];
  let release, now = 1000;
  const ctx = context({ Date: { now: () => now }, H: () => ({}), setTimeout: () => 0, approvalToast: text => toasts.push(text), errorText: String,
    fleetPanelCard: { host: null, chat: { name: 'ck-a' } }, fleetView: 'messages', fleetReadContent: () => {},
    termQueue: [], termDraining: false, termEchoTimer: null, serverSkew: 0, TAP_MS: 10000, TAP_EXPIRED: 'expired', KEY_FAILED: 'key failed',
    document: { body: { classList: { contains: () => false } } },
    tapFetch: (url, options, deadline) => { sent.push({ v: JSON.parse(options.body).v, deadline }); return new Promise(resolve => { release = () => resolve({ ok: true, json: async () => ({}) }); }); } });
  vm.runInContext(source('enqueueTerm') + '\n' + source('drainTerm'), ctx);
  ctx.enqueueTerm({ t: 'key', v: 'Down' }); ctx.enqueueTerm({ t: 'key', v: 'Enter' }); ctx.enqueueTerm({ t: 'key', v: 'Up' });
  assert.deepEqual(sent, [{ v: 'Down', deadline: 11000 }]);
  now = 12000; release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1, 'the Enter tapped at t=1000 is never sent at t=12000, and nothing after it');
  assert.deepEqual(toasts, ['expired']);
});

test('keyboard composition sends only committed text', () => {
  const handlers = {}, sent = [];
  const area = { value: '', addEventListener: (type, fn) => { handlers[type] = fn; } };
  const ctx = context({ document: { getElementById: () => area }, enqueueTerm: spec => sent.push(spec.v), fleetKeyboard: () => {} });
  vm.runInContext(source('wireFleetKeys'), ctx);
  ctx.wireFleetKeys();
  for (const value of ['n', 'ni', '你']) { area.value = value; handlers.input({ isComposing: true }); }
  handlers.compositionend({});
  for (const value of ['c', 'ca', 'cat']) { area.value = value; handlers.input({ isComposing: true }); }
  handlers.compositionend({});
  assert.deepEqual(sent, ['你', 'cat']);
  const stopped = [];
  handlers.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped.push('esc'); } });
  assert.deepEqual(stopped, ['esc'], 'Escape only closes the keyboard, not the reader');
});

test('/m and /chat share one screen key mapping', () => {
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  const line = text => text.match(/^const SCREEN_KEYS=.*$/m)[0];
  assert.equal(line(chat), line(html));
});

test('/chat: a BOUND free-text question still offers the screen and its keypad', () => {
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  const ctx = context({ pendingKey: () => 'k', isAnswered: () => false });
  vm.runInContext(chat.match(/^const SCREEN_KEYS=.*$/m)[0], ctx);
  for (const name of ['approvalTargetHTML', 'screenControlsHTML', 'pendingCardHTML']) vm.runInContext(extract(chat, name), ctx);
  const rendered = ctx.pendingCardHTML('ck-a', { kind: 'choice', title: 'Which?', promptId: 'bound-1', options: [{ key: '1', label: 'A' }, { key: '2', label: 'Type something.', freeText: true }] });
  assert.match(rendered, /data-action="answer-on-screen"/);
  assert.match(rendered, /data-action="show-screen"/);
  assert.match(rendered, /data-t="key" data-key="Enter"/);
  assert.match(rendered, /<form class="menu-type"/);
});

test('the response timeout is separate from the admission deadline', async () => {
  const timers = [], sent = [];
  const ctx = context({ serverSkew: 0, document: { body: { classList: { contains: () => false } } },
    setTimeout: (fn, ms) => { timers.push(ms); return 1; },
    fetch: async (url, options) => { sent.push(options.headers['x-ck-deadline']); return { ok: true, status: 200, text: async () => '{}' }; } });
  vm.runInContext([/^const TAP_MS=.*$/m, /^const KEY_GRACE_MS=.*$/m].map(re => html.match(re)[0]).join('\n') + '\nvar CREATE_MS=100000;\n' + source('tapFetch') + '\n' + source('timedFetch'), ctx);
  const before = Date.now();
  await ctx.timedFetch('/api/approvals/x/approve', { headers: {} }, 100000, true);
  assert.equal(timers.at(-1), 100000, 'an approval decision waits for its launch (CREATE_MS), past 10 s');
  assert.ok(Number(sent.at(-1)) >= before + 10000 && Number(sent.at(-1)) <= Date.now() + 10000, 'yet the server admits it only for 10 s');
  const deadline = Date.now() + 100;
  const r = await ctx.tapFetch('/api/chats/ck-a/term', { headers: {} }, deadline);
  assert.equal(r.ok, true);
  assert.ok(timers.at(-1) >= 3000 && timers.at(-1) <= 3100, 'a key admitted at deadline - 100 ms still has ~3 s to report back');
  assert.equal(sent.at(-1), String(deadline), 'the key keeps its tap-time deadline');
});

test('/chat screen text: one submission at a time, text+Enter atomic, cleared only on success, a failure cancels queued keys', async () => {
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  const calls = [], toasts = [];
  let fail = false, gate;
  const ctx = context({ CK_NAME: /^ck-/, H: () => ({}), tick: async () => {}, approvalToast: m => toasts.push(m), errorText: String, showMenuScreen: async () => {}, SCREEN_KEYS: [['↓', 'key', 'Down']], setTimeout,
    document: { getElementById: () => ({ classList: { contains: () => false } }) },
    fetch: (url, options) => { calls.push(JSON.parse(options.body)); return gate ? gate.then(() => ({ ok: !fail, json: async () => ({ error: 'request expired' }) })) : Promise.resolve({ ok: !fail, json: async () => ({ error: 'request expired' }) }); } });
  vm.runInContext('var screenSkew = 0;\n' + chat.match(/^let screenKeyChain=.*$/m)[0] + '\n' + chat.match(/^const TAP_MS=10000,KEY_GRACE_MS=.*$/m)[0], ctx);
  for (const name of ['postScreenKeys', 'typeIntoScreen', 'menuNavigate']) vm.runInContext(extract(chat, name), ctx);
  const pre = { hidden: true }, controls = { querySelector: s => s === '.menu-screen' ? pre : {} };
  const input = { value: 'my answer' }, button = { disabled: false }, form = { dataset: { chat: 'ck-a' }, querySelector: s => s === '.menu-text' ? input : button, closest: () => controls };
  let open; gate = new Promise(resolve => { open = resolve; });
  const first = ctx.typeIntoScreen(form), second = ctx.typeIntoScreen(form);
  const key = ctx.menuNavigate({ dataset: { chat: 'ck-a', t: 'key', key: 'Down' }, closest: () => controls });
  assert.equal(button.disabled, true); assert.equal(input.disabled, true, 'the input is locked while it is sent');
  open(); await Promise.all([first, second, key]);
  assert.deepEqual(calls, [{ t: 'text', v: 'my answer' }, { t: 'key', v: 'Enter' }, { t: 'key', v: 'Down' }], 'one submission; the keypad tap waits for text+Enter');
  assert.equal(input.value, ''); assert.equal(button.disabled, false);
  gate = null; fail = true; calls.length = 0; input.value = 'second';
  const failed = ctx.typeIntoScreen(form), after = ctx.postScreenKeys('ck-a', [{ t: 'key', v: 'Up' }]).catch(e => e.message);
  await failed;
  assert.equal(await after, "That key didn't go through — the keys after it were dropped. Try again.");
  assert.deepEqual(calls, [{ t: 'text', v: 'second' }], 'Enter and the queued Up were cancelled');
  assert.equal(input.value, 'second', 'the input keeps the text when it was not sent');
});

test('/chat sidebar cards: the screen controls never open the chat', () => {
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  assert.match(chat, /data-open\]'\);if\(op&&!e\.target\.closest\('\.screen-controls'\)\)\{openChat\(/);
  assert.match(chat, /<div class="menu-keypad" aria-label="Screen keys" hidden>/);
  assert.match(chat, /<form class="menu-type" data-chat="\$\{esc\(name\)\}" hidden>/);
});

test('inside a composition, Backspace/Enter/Escape edit the composition locally', () => {
  const handlers = {}, sent = [], closed = [];
  const area = { value: '', addEventListener: (type, fn) => { handlers[type] = fn; } };
  const ctx = context({ document: { getElementById: () => area }, enqueueTerm: spec => sent.push(spec), fleetKeyboard: on => closed.push(on) });
  vm.runInContext(source('wireFleetKeys'), ctx);
  ctx.wireFleetKeys();
  const untouched = { preventDefault() { assert.fail('composition edits stay local'); }, stopPropagation() { assert.fail('not handled'); } };
  for (const inputType of ['deleteContentBackward', 'insertLineBreak', 'insertText']) handlers.beforeinput({ ...untouched, isComposing: true, inputType, data: 'x' });
  for (const key of ['Backspace', 'Enter']) handlers.keydown({ ...untouched, isComposing: true, key });
  let stopped = false;
  handlers.keydown({ ...untouched, isComposing: true, key: 'Escape', stopPropagation() { stopped = true; } });
  assert.equal(stopped, true, 'Escape never reaches the reader, even mid-composition');
  assert.deepEqual(sent, []); assert.deepEqual(closed, []);
});

test('/chat screen keys carry a tap-time deadline, drop expired entries, refuse offline, and clear text that already landed', async () => {
  const chat = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8');
  const calls = [], toasts = [];
  let now = 1000, offline = false, failEnter = false;
  const ctx = context({ Date: { now: () => now, parse: Date.parse }, CK_NAME: /^ck-/, H: () => ({}), tick: async () => {}, approvalToast: m => toasts.push(m), errorText: m => m === 'offline' ? 'this device is offline.' : m,
    showMenuScreen: async () => {}, setTimeout: () => 0, document: { getElementById: () => ({ classList: { contains: () => offline } }) },
    fetch: async (url, options) => { calls.push({ spec: JSON.parse(options.body), deadline: options.headers['x-ck-deadline'] }); const enter = JSON.parse(options.body).v === 'Enter'; return { ok: !(failEnter && enter), json: async () => ({ error: 'tmux: /private/tmp/secret/path failed' }) }; } });
  vm.runInContext('var screenSkew = 0;\n' + chat.match(/^let screenKeyChain=.*$/m)[0] + '\n' + chat.match(/^const TAP_MS=10000,KEY_GRACE_MS=.*$/m)[0], ctx);
  for (const name of ['postScreenKeys', 'typeIntoScreen']) vm.runInContext(extract(chat, name), ctx);
  await ctx.postScreenKeys('ck-a', [{ t: 'key', v: 'Down' }]);
  assert.equal(calls[0].deadline, '11000', 'stamped at tap time on the server clock');
  const late = ctx.postScreenKeys('ck-a', [{ t: 'key', v: 'Up' }]);
  now = 12000;
  await assert.rejects(late, /took too long/);
  assert.equal(calls.length, 1, 'an expired key is dropped, not sent');
  offline = true;
  await assert.rejects(ctx.postScreenKeys('ck-a', [{ t: 'key', v: 'Up' }]), /offline/);
  assert.equal(calls.length, 1);
  offline = false; failEnter = true;
  const input = { value: 'typed once' }, button = {}, pre = { hidden: true }, form = { dataset: { chat: 'ck-a' }, querySelector: s => s === '.menu-text' ? input : button, closest: () => ({ querySelector: () => pre }) };
  await ctx.typeIntoScreen(form);
  assert.equal(input.value, '', 'the text reached the screen, so a retry must not type it again');
  assert.equal(toasts.at(-1), "That key didn't go through — the keys after it were dropped. Try again.");
  assert.ok(!toasts.some(t => t.includes('/private')), 'no server paths');
});

test('/m: "Answer on the screen" appears once on a free-text card', () => {
  const ctx = context({ pendingKey: () => 'k', isAnswered: () => false });
  vm.runInContext(html.match(/^const REFUSAL_LABEL=.*$/m)[0], ctx);
  for (const name of ['isBound', 'blindPermission', 'approvalTargetHtml', 'answerOptions', 'questionHtml', 'permissionLine', 'chatLink', 'pendingHtml']) vm.runInContext(source(name), ctx);
  const rendered = ctx.pendingHtml({ chat: { name: 'ck-a' } }, { kind: 'choice', title: 'Which?', promptId: null, menuHash: 'a'.repeat(16), options: [{ key: '1', label: 'A' }, { key: '2', label: 'Type something.', freeText: true }] });
  assert.equal(rendered.split('Answer on the screen ›').length - 1, 1);
});
