'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, root } = require('./_ck-page.js');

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

test('Chat details show the Mac, memory, While you were away and the attach command', () => {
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
