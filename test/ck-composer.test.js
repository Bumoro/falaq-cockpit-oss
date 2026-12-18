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
