'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, El } = require('./_ck-page.js');

const els = () => ({ input: new El(), error: new El(), chips: new El(), send: new El() });
function mountFor(page, chat, opts = {}) {
  const parts = els();
  return { parts, ctl: page.ctx.CkComposer.create(parts, { chat, mac: 'laptop', ...opts }) };
}

test('draft survives chat switch and reload', () => {
  const storage = new Map();
  const page = ckPage({ storage });
  const a = mountFor(page, 'ck-a');
  a.parts.input.value = 'half a thought';
  a.ctl.typed();
  const b = mountFor(page, 'ck-b');
  assert.equal(b.parts.input.value, '');
  assert.equal(mountFor(page, 'ck-a').parts.input.value, 'half a thought');
  const reloaded = ckPage({ storage });
  assert.equal(mountFor(reloaded, 'ck-a').parts.input.value, 'half a thought');
  assert.equal(storage.get('ck-draft:laptop:ck-a'), 'half a thought');
});

test('failed send keeps the text and shows the error', async () => {
  const page = ckPage({ respond: () => ({ status: 409, body: { error: 'approval pending' } }) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  parts.input.value = 'ship it';
  ctl.typed();
  await ctl.submit();
  assert.equal(parts.input.value, 'ship it');
  assert.equal(page.storage.get('ck-draft:laptop:ck-a'), 'ship it');
  assert.equal(parts.error.hidden, false);
  assert.match(parts.error.innerHTML, /waiting on a question/);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { text: 'ship it' });
  assert.match(page.fetches[0].options.headers['x-ck-deadline'], /^\d+$/);
});

test('2xx clears the draft', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  parts.input.value = 'done';
  ctl.typed();
  await ctl.submit();
  assert.equal(page.calls()[0], '/api/chats/ck-a/input');
  assert.equal(parts.input.value, '');
  assert.equal(page.storage.has('ck-draft:laptop:ck-a'), false);
});

test('busy chat offers Queue it and posts to the queue route', async () => {
  const page = ckPage({ respond: () => ({ ok: true, queued: true }) });
  const { parts, ctl } = mountFor(page, 'ck-a', { busy: true });
  assert.equal(parts.send.getAttribute('aria-label'), 'Queue it');
  parts.input.value = 'after this step';
  await ctl.submit();
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { text: 'after this step', queue: true });
  assert.match(parts.error.innerHTML, /^Queued/);
});

test('a send refused as busy offers Queue it, which queues the same text', async () => {
  let n = 0;
  const page = ckPage({ respond: () => (n++ ? { ok: true } : { status: 409, body: { error: 'busy' } }) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  parts.input.value = 'now please';
  await ctl.submit();
  assert.match(parts.error.innerHTML, /still working\. <button type="button" class="btn" data-ck="queue">Queue it<\/button>/);
  await ctl.submit({ queue: true });
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[1].body)), { text: 'now please', queue: true });
  assert.equal(parts.input.value, '');
});

test('pasted file uploads to /upload and adds a file chip', async () => {
  const page = ckPage({ respond: url => (url.endsWith('/upload') ? { path: '/tmp/ck-uploads/shot.png' } : {}) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  parts.input.value = 'look at';
  const file = { name: 'shot.png', kind: 'file', arrayBuffer: async () => new Uint8Array([104, 105]).buffer };
  let prevented = false;
  ctl.paste({ clipboardData: { files: [file] }, preventDefault() { prevented = true; } });
  await page.flush();
  assert.ok(prevented);
  assert.equal(page.calls()[0], '/api/chats/ck-a/upload');
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { filename: 'shot.png', dataBase64: 'aGk=' });
  assert.equal(parts.input.value, 'look at /tmp/ck-uploads/shot.png ');
  assert.match(parts.chips.innerHTML, /class="filechip".*shot\.png/);
});

test('V41: a message over the limit is refused before sending, with the count and the whole text kept', async () => {
  for (const busy of [false, true]) {
    const page = ckPage({ respond: () => ({ ok: true }) }), { parts, ctl } = mountFor(page, 'ck-a', { busy });
    parts.input.value = 'a'.repeat(4001);
    ctl.typed();
    await ctl.submit();
    assert.equal(page.fetches.length, 0);
    assert.equal(parts.input.value.length, 4001);
    assert.equal(page.storage.get('ck-draft:laptop:ck-a').length, 4001);
    assert.match(parts.error.innerHTML, /Too long: 4,001 of 4,000 characters\. Shorten it or send it in parts\./);
    parts.input.value = 'a'.repeat(4000);
    await ctl.submit();
    assert.equal(page.fetches[0].body.text.length, 4000);
  }
  const source = require('node:fs').readFileSync(require('node:path').join(process.env.CK_REPO_ROOT || require('node:path').join(__dirname, '..'), 'src/ck-composer.js'), 'utf8');
  assert.doesNotMatch(source, /<textarea[^>]*maxlength/, 'the box must not cut a paste silently');
});

test('V44: an Ollama chat takes a message of any length, with a file too', async () => {
  const page = ckPage({ respond: url => (/upload/.test(url) ? { ok: true, body: { path: '/w/a.png' } } : { ok: true }) }), { parts, ctl } = mountFor(page, 'ck-o', { whole: true });
  parts.input.value = 'a'.repeat(5000);
  await ctl.submit();
  assert.equal(page.fetches[0].body.text.length, 5000);
  parts.input.value = 'a'.repeat(5000);
  await ctl.attach([{ name: 'a.png', arrayBuffer: async () => new ArrayBuffer(1) }]);
  assert.ok(parts.input.value.endsWith('/w/a.png '));
});

test('"/" lists the chat commands: arrows move, Enter fills a partial, Escape closes, a whole command sends', async () => {
  const commands = [{ name: 'compact', kind: 'built-in' }, { name: 'context', kind: 'built-in' }, { name: 'copy-notes', kind: 'command' }, { name: 'clear', kind: 'built-in' }];
  const page = ckPage({ respond: url => (url.endsWith('/commands') ? commands : { ok: true }) });
  const parts = { ...els(), cmds: new El() };
  const ctl = page.ctx.CkComposer.create(parts, { chat: 'ck-a', mac: 'laptop' });
  const key = name => { let prevented = false; ctl.key({ key: name, preventDefault() { prevented = true; } }); return prevented; };
  parts.input.value = '/co';
  ctl.typed();
  await page.flush();
  assert.equal(page.calls()[0], '/api/chats/ck-a/commands');
  assert.equal(parts.cmds.hidden, false);
  assert.match(parts.cmds.innerHTML, /\/compact.*\/context.*\/copy-notes<\/b> <small>command<\/small>/);
  assert.doesNotMatch(parts.cmds.innerHTML, /\/clear/);
  assert.equal(parts.input.getAttribute('aria-activedescendant'), 'ck-cmd-0');
  assert.ok(key('ArrowDown'));
  assert.match(parts.cmds.innerHTML, /id="ck-cmd-1" aria-selected="true"/);
  assert.ok(key('Enter'));
  assert.equal(parts.input.value, '/context ');
  assert.equal(parts.cmds.hidden, true);
  assert.equal(page.fetches.length, 1, 'filling a command never sends it');
  parts.input.value = '/c';
  ctl.typed();
  assert.equal(parts.cmds.hidden, false);
  assert.ok(key('Escape'));
  assert.equal(parts.cmds.hidden, true);
  assert.equal(parts.input.getAttribute('aria-activedescendant'), null);
  parts.input.value = '/clear';
  ctl.typed();
  assert.equal(key('Enter'), true, 'Enter on a whole command goes to send');
  await page.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches.at(-1).body)), { text: '/clear' });
  assert.equal(parts.cmds.hidden, true);
  assert.equal(page.calls().filter(url => url.endsWith('/commands')).length, 1, 'the list is read once');
});

test('command menu: Shift+Enter is a new line, the top item is picked after the filter changes, Escape lasts until the text changes, a failed read is retried', async () => {
  let fail = true;
  const commands = [{ name: 'compact', kind: 'built-in' }, { name: 'context', kind: 'built-in' }, { name: 'clear', kind: 'built-in' }];
  const page = ckPage({ respond: url => (url.endsWith('/commands') ? (fail ? { status: 500, body: {} } : commands) : { ok: true }) });
  const parts = { ...els(), cmds: new El() };
  const ctl = page.ctx.CkComposer.create(parts, { chat: 'ck-a', mac: 'laptop' });
  const key = (name, extra = {}) => { let prevented = false; ctl.key({ key: name, ...extra, preventDefault() { prevented = true; } }); return prevented; };
  const type = value => { parts.input.value = value; ctl.typed(); };
  type('/c');
  await page.flush();
  assert.equal(parts.cmds.hidden, true, 'nothing to show after a failed read');
  fail = false;
  type('/co');
  await page.flush();
  assert.equal(page.calls().filter(url => url.endsWith('/commands')).length, 2, 'the next keystroke reads again');
  assert.equal(parts.cmds.hidden, false);
  assert.equal(key('Enter', { shiftKey: true }), false, 'Shift+Enter is left to the textarea');
  assert.equal(parts.input.value, '/co');
  key('ArrowDown');
  type('/con');
  assert.match(parts.cmds.innerHTML, /id="ck-cmd-0" aria-selected="true" data-cmd="0"><b>\/context/);
  key('Escape');
  assert.equal(parts.cmds.hidden, true);
  ctl.typed();
  assert.equal(parts.cmds.hidden, true, 'Escape holds while the text is the same');
  type('');
  type('/con');
  assert.equal(parts.cmds.hidden, false, 'typing again reopens it');
});

test('the composer textarea is an ARIA combobox for the command list', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(process.env.CK_REPO_ROOT || require('node:path').join(__dirname, '..'), 'src/ck-composer.js'), 'utf8');
  assert.match(source, /<textarea[^>]*role="combobox"[^>]*aria-controls="ck-cmds"[^>]*aria-expanded="false"/);
  assert.match(source, /role="listbox" id="ck-cmds"/);
});

test('an exact command comes first, so Enter sends it even when built-ins share its prefix', async () => {
  const commands = ['compact', 'context', 'copy', 'config', 'cost', 'color', 'cd', 'clear', 'co'].map(name => ({ name, kind: name === 'co' ? 'command' : 'built-in' }));
  const page = ckPage({ respond: url => (url.endsWith('/commands') ? commands : { ok: true }) });
  const parts = { ...els(), cmds: new El() };
  const ctl = page.ctx.CkComposer.create(parts, { chat: 'ck-a', mac: 'laptop' });
  parts.input.value = '/co';
  ctl.typed();
  await page.flush();
  assert.match(parts.cmds.innerHTML, /^<button[^>]*id="ck-cmd-0" aria-selected="true"[^>]*><b>\/co<\/b> <small>command/);
  let prevented = false;
  ctl.key({ key: 'Enter', preventDefault() { prevented = true; } });
  await page.flush();
  assert.equal(prevented, true);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches.at(-1).body)), { text: '/co' });
});

test('a panel from a command shows with Close and the terminal link; a refusal says one is open; Close posts once', async () => {
  const panel = { text: '  Settings  Status\n  Estimated cost: $0.01', hint: '←/→ to switch · esc to close' };
  let closeBody = { ok: true, panel: null };
  const page = ckPage({ respond: (url, options) => url.endsWith('/panel') ? closeBody
    : JSON.parse(options.body).text === '/cost' ? { ok: true, queued: false, panel } : { status: 409, body: { error: 'panel open', panel } } });
  const { parts, ctl } = mountFor(page, 'ck-a');
  parts.input.value = '/cost';
  await ctl.submit();
  assert.equal(parts.error.hidden, false);
  assert.match(parts.error.innerHTML, /Claude opened a panel\..*Estimated cost: \$0\.01.*esc to close.*data-ck="panel-close">Close<\/button><a class="btn" href="#\/chats\/ck-a\/terminal">Open the terminal<\/a>/s);
  parts.input.value = 'hello';
  await ctl.submit();
  assert.equal(parts.input.value, 'hello', 'the message stays in the box');
  assert.match(parts.error.innerHTML, /A Claude panel is open\. Close it first\./);
  await ctl.closePanel();
  assert.equal(page.calls().at(-1), '/api/chats/ck-a/panel');
  assert.equal(page.fetches.at(-1).options.method, 'POST');
  assert.equal(parts.error.hidden, true);
  closeBody = { ok: true, panel: { text: '  Config', hint: 'esc to close' } };
  await ctl.closePanel();
  assert.match(parts.error.innerHTML, /Claude opened a panel\..*Config/s, 'a panel that went back a level stays shown');
});

test('a new "/" reads the command list again once it is a minute old', async () => {
  const page = ckPage({ respond: url => (url.endsWith('/commands') ? [{ name: 'compact', kind: 'built-in' }] : { ok: true }) });
  const parts = { ...els(), cmds: new El() };
  const ctl = page.ctx.CkComposer.create(parts, { chat: 'ck-a', mac: 'laptop' });
  const type = value => { parts.input.value = value; ctl.typed(); };
  const reads = () => page.calls().filter(url => url.endsWith('/commands')).length;
  type('/');
  await page.flush();
  type('');
  type('/');
  await page.flush();
  assert.equal(reads(), 1, 'fresh list reused');
  page.run('Date.now = (now => () => now() + 61000)(Date.now)');
  type('/c');
  await page.flush();
  assert.equal(reads(), 1, 'only a new "/" reads again');
  type('');
  type('/');
  await page.flush();
  assert.equal(reads(), 2);
});

test('Close is one request at a time; a panel already gone just clears the card', async () => {
  const page = ckPage({ respond: url => (url.endsWith('/panel') ? { status: 409, body: { error: 'no panel' } } : { ok: true }) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  page.hold(true);
  const first = ctl.closePanel(), second = ctl.closePanel();
  await page.flush();
  await page.release();
  await Promise.all([first, second]);
  assert.equal(page.calls().filter(url => url.endsWith('/panel')).length, 1);
  assert.equal(parts.error.hidden, true);
});

test('re-reading the panel clears a stale panel card but never another note', async () => {
  let panel = { text: '  Config', hint: 'esc to close' };
  const page = ckPage({ respond: url => (url.endsWith('/panel') ? { ok: true, panel } : { ok: true }) });
  const { parts, ctl } = mountFor(page, 'ck-a');
  await ctl.checkPanel();
  assert.match(parts.error.innerHTML, /class="cmd-panel"/);
  panel = null;
  await ctl.checkPanel();
  assert.equal(parts.error.hidden, true, 'closed in the terminal: the card goes');
  parts.error.innerHTML = 'Queued: the chat gets it when it finishes the current step.';
  parts.error.hidden = false;
  await ctl.checkPanel();
  assert.equal(parts.error.hidden, false, 'another note stays');
});
