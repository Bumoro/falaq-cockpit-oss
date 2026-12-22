'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, root, ORDER } = require('./_ck-page.js');

const plain = v => JSON.parse(JSON.stringify(v));

test('backspace variants map to tmux keys (C-BSpace is never sent)', () => {
  const { CkTerminal } = ckPage().ctx;
  const spec = mods => plain(CkTerminal.keyToSpec({ key: 'Backspace', code: 'Backspace', ...mods }));
  assert.deepEqual(spec({}), { t: 'key', v: 'BSpace' });
  assert.deepEqual(spec({ altKey: true }), { t: 'key', v: 'M-BSpace' });
  assert.deepEqual(spec({ ctrlKey: true }), { t: 'key', v: 'M-BSpace' });
  assert.deepEqual(spec({ ctrlKey: true, altKey: true }), { t: 'key', v: 'M-BSpace' });
  assert.deepEqual(spec({ metaKey: true }), { t: 'key', v: 'C-u' });
});

test('Cmd+Backspace is no longer ignored; other Cmd keys stay with the browser', () => {
  const { CkTerminal } = ckPage().ctx;
  assert.equal(CkTerminal.keyToSpec({ key: 'Backspace', metaKey: true }).v, 'C-u');
  assert.equal(CkTerminal.keyToSpec({ key: 'c', code: 'KeyC', metaKey: true }), null);
  assert.deepEqual(plain(CkTerminal.keyToSpec({ key: 'c', code: 'KeyC', ctrlKey: true })), { t: 'key', v: 'C-c' });
  assert.deepEqual(plain(CkTerminal.keyToSpec({ key: '∫', code: 'KeyB', altKey: true })), { t: 'key', v: 'M-b' });
  assert.deepEqual(plain(CkTerminal.keyToSpec({ key: 'x', code: 'KeyX' })), { t: 'text', v: 'x' });
});

test('keys leave one at a time, in order, typed text merged', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  page.hold(true);
  const q = page.ctx.CkTerminal.createQueue('ck-t', () => {});
  q.push({ t: 'key', v: 'Escape' });
  q.push({ t: 'text', v: 'a' });
  q.push({ t: 'text', v: 'b' });
  q.push({ t: 'key', v: 'Enter' });
  await page.flush();
  assert.equal(page.fetches.length, 1);
  await page.release(); await page.release(); await page.release();
  assert.deepEqual(page.fetches.map(f => plain(f.body)), [{ t: 'key', v: 'Escape' }, { t: 'text', v: 'ab' }, { t: 'key', v: 'Enter' }]);
  assert.ok(page.fetches.every(f => f.url === '/api/chats/ck-t/term' && /^\d+$/.test(f.options.headers['x-ck-deadline'])));
});

test('End chat asks for confirmation before DELETE', async () => {
  let answer = false;
  const asked = [];
  const page = ckPage({ respond: () => ({ ok: true }), extra: { confirm: message => { asked.push(message); return answer; } } });
  assert.equal(await page.ctx.CkTerminal.act('end', 'ck-e'), null);
  assert.deepEqual(page.fetches, []);
  answer = true;
  await page.ctx.CkTerminal.act('end', 'ck-e');
  assert.equal(asked.length, 2);
  assert.equal(page.fetches[0].url, '/api/chats/ck-e');
  assert.equal(page.fetches[0].options.method, 'DELETE');
});

test('Wrap up, Wrap & save and Resume use the routes /m and /live use', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  for (const action of ['wrap', 'wrap-save', 'resume']) await page.ctx.CkTerminal.act(action, 'ck-w');
  assert.deepEqual(page.fetches.map(f => [f.url, f.options.method, plain(f.body)]), [
    ['/api/chats/ck-w/wrap', 'POST', {}],
    ['/api/chats/ck-w/input', 'POST', { text: page.ctx.CkTerminal.WRAP_SAVE, queue: true }],
    ['/api/chats/ck-w/resume', 'POST', {}],
  ]);
});

test('Files opens files-view for the chat transcript path', async () => {
  const page = ckPage({ respond: () => [{ path: '/w/report.md', name: 'report.md', kind: 'created', exists: true, size: 10, events: [] }] });
  const view = page.ctx.CkTerminal.filesView({ chat: { name: 'ck-f' }, transcriptPath: '/h/.claude/projects/x/abc.jsonl' });
  await view.refresh();
  assert.equal(page.fetches[0].url, '/api/chats/ck-f/files?path=' + encodeURIComponent('/h/.claude/projects/x/abc.jsonl'));
  assert.match(view.listHTML(), /data-ckf-path="\/w\/report\.md"/);
});

test('the chat header shows context always: amber from 70%, red with a hint from 85%, nothing when unknown', () => {
  const { contextHtml } = ckPage({ files: [...ORDER, 'ck-app.js'] }).ctx.CkApp;
  assert.match(contextHtml(0.42), /^<span class="ctx " [^>]*><i style="--v:42%"[^>]*><\/i>Context 42%<\/span>$/);
  assert.match(contextHtml(0.7), /class="ctx warm"[\s\S]*Context 70%<\/span>$/);
  assert.match(contextHtml(0.85), /class="ctx full"[\s\S]*Context 85%<\/span><span class="ctx-hint">Start a new chat soon<\/span>$/);
  assert.match(contextHtml(1.3), /--v:100%[\s\S]*Context 100%<\/span><span class="ctx-hint">/, 'clamped to 100');
  assert.match(contextHtml(-0.2), /--v:0%[\s\S]*Context 0%/, 'clamped to 0');
  assert.match(contextHtml(0), /Context 0%/, 'a known 0 is shown');
  for (const unknown of [undefined, null, NaN, Infinity]) assert.equal(contextHtml(unknown), '', String(unknown));
});

test('Chat details show the Mac, context, While you were away and the attach command', () => {
  const html = ckPage().ctx.CkTerminal.detailsHtml({ chat: { name: 'ck-d' }, provider: 'claude', model: 'opus', cwd: '/w/site', context: { pct: 0.42 }, completedActions: [{ name: 'Ran tests', label: 'all green' }], _d: 'idle' }, 'laptop');
  for (const text of ['laptop', 'claude · opus', '42%', 'While you were away', 'Ran tests', 'tmux attach -t ck-d']) assert.ok(html.includes(text), text);
});

function fakeTerm() {
  const node = () => ({ listeners: {}, style: {}, dataset: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, value: '', textContent: '',
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }, removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn); },
    fire(type, event) { for (const fn of [...(this.listeners[type] || [])]) fn(event); }, focus() {} });
  const container = node(), screen = node(), input = node();
  container.querySelector = sel => (sel === 'pre' ? screen : input);
  return { container, screen, input };
}

test('reopening the terminal does not stack listeners: one tap sends one key', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { container } = fakeTerm();
  const first = page.ctx.CkTerminal.mount(container, { chat: 'ck-t', mac: 'laptop' });
  first.destroy();
  const second = page.ctx.CkTerminal.mount(container, { chat: 'ck-t', mac: 'laptop' });
  const key = { dataset: { termKey: 'Enter' } };
  container.fire('click', { target: { closest: sel => (sel === '[data-term-key]' ? key : null) } });
  await page.flush();
  second.destroy();
  assert.equal(page.fetches.filter(f => f.url === '/api/chats/ck-t/term').length, 1);
});

test('Esc on the live screen goes to the chat and does not reach the page', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { container, screen } = fakeTerm();
  const term = page.ctx.CkTerminal.mount(container, { chat: 'ck-t', mac: 'laptop' });
  let stopped = false;
  screen.fire('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
  await page.flush();
  term.destroy();
  assert.ok(stopped);
  assert.deepEqual(plain(page.fetches.find(f => f.url === '/api/chats/ck-t/term').body), { t: 'key', v: 'Escape' });
});

test('terminal screen: rule rows become CSS lines, trailing blanks go, text is escaped and never scrolls sideways', () => {
  const { CkTerminal } = ckPage().ctx;
  const rule = '─'.repeat(220), dashed = '╌'.repeat(220);
  const html = CkTerminal.screenHtml(`\x1b[2mhello <b>\x1b[0m   \n${rule}\n❯ go   \n${dashed}\n  ⏸ manual mode on     \n\n\n`);
  assert.equal(html, 'hello &lt;b&gt;\n<span class="rule"></span>❯ go\n<span class="rule"></span>  ⏸ manual mode on\n');
  assert.equal(CkTerminal.screenHtml('── History ──────────'), '── History ──────────\n');
  assert.equal(CkTerminal.screenHtml('═'.repeat(30)), '<span class="rule"></span>');
  for (const table of ['├' + '─'.repeat(10) + '┼' + '─'.repeat(10) + '┤', '╭' + '─'.repeat(20) + '╮', '│' + ' '.repeat(10) + '│'])
    assert.equal(CkTerminal.screenHtml(table), table + '\n', 'table and box rows stay text');
  const css = require('node:fs').readFileSync(require('node:path').join(root, 'src', 'ck-ui.css'), 'utf8');
  assert.match(css, /\.term pre\{[^}]*overflow:hidden auto;[^}]*white-space:pre-wrap;overflow-wrap:anywhere\}/);
});

test('fix-up 3: an older Files reply never overwrites a newer one', async () => {
  const page = ckPage();
  const pending = [];
  page.ctx.fetch = url => new Promise(resolve => pending.push(list => resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => list })));
  const view = page.ctx.ckFiles.create({ listUrl: () => '/api/chats/ck-a/files?path=t', fileUrl: () => '', headers: () => ({}), markdown: t => t });
  const first = view.refresh(), second = view.refresh();
  pending[1]([{ path: '/w/new.md', name: 'new.md', kind: 'created', exists: true, events: [] }]);
  await second;
  pending[0]([{ path: '/w/old.md', name: 'old.md', kind: 'created', exists: true, events: [] }]);
  assert.equal(await first, false, 'the superseded reply is dropped');
  assert.deepStrictEqual(view.files.map(f => f.name), ['new.md']);
});
