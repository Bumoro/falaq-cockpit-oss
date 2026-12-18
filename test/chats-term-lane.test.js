'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshChats() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-lane-')), log = path.join(dir, 'tmux.log'), tmux = path.join(dir, 'tmux');
  // A slow tmux for "Down", so a queued key is still in flight when the lane is requested.
  fs.writeFileSync(tmux, `#!/bin/sh\ncase "$*" in *Down*) sleep 0.3;; esac\necho "$*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  Object.assign(process.env, { CK_TMUX_BIN: tmux, COCKPIT_DIR: dir, HOME: dir });
  delete require.cache[require.resolve('../chats')];
  return { chats: require('../chats'), lines: () => fs.readFileSync(log, 'utf8').trim().split('\n'), dir };
}

test('the term lane waits for keys queued before it and holds later ones until it ends', async () => {
  const { chats, lines } = freshChats();
  const order = [];
  const queued = chats.sendTermKeyAsync('ck-t', { t: 'key', v: 'Down' });
  const lane = chats.withTermLane('ck-t', async send => {
    order.push('lane start: ' + lines().length + ' key(s) already in the pane');
    await send({ t: 'key', v: '1' });
    const late = chats.sendTermKeyAsync('ck-t', { t: 'key', v: 'Up' }); // arrives mid-replay
    await new Promise(r => setTimeout(r, 50));
    await send({ t: 'key', v: '2' });
    return { late }; // not the promise itself: the lane would wait on a key queued behind it
  });
  await queued; const { late } = await lane; await late;
  assert.deepEqual(order, ['lane start: 1 key(s) already in the pane'], 'the earlier queued key landed before the lane started');
  assert.deepEqual(lines().map(l => l.split(' ').at(-1)), ['Down', '1', '2', 'Up'], 'nothing interleaves with the lane');
});

test('lane sends keep the tap deadline and the key allowlist', async () => {
  const { chats } = freshChats();
  await assert.rejects(chats.withTermLane('ck-t', send => send({ t: 'key', v: 'Enter' }, { deadline: Date.now() - 1 })), /request expired/);
  await assert.rejects(chats.withTermLane('ck-t', send => send({ t: 'key', v: 'Enter; rm' })), /not allowed/);
});

// Real tmux on a private socket: text that looks like flags or separators must type literally.
test('free text and keys reach a real pane literally (flags, ;, trailing ;)', async t => {
  const real = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find(p => fs.existsSync(p));
  if (!real) return t.skip('no tmux');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-lit-')), wrapper = path.join(dir, 'tmux'), sock = 'cklit' + process.pid;
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${real} -L ${sock} "$@"\n`, { mode: 0o755 });
  const { execFileSync } = require('node:child_process');
  execFileSync(wrapper, ['new-session', '-d', '-s', 'ck-lit', '-x', '120', '-y', '10', 'cat']);
  t.after(() => { try { execFileSync(wrapper, ['kill-server']); } catch (_) {} });
  Object.assign(process.env, { CK_TMUX_BIN: wrapper, COCKPIT_DIR: dir, HOME: dir });
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  const texts = ['-R', '--strict', ';', 'a;b', 'end;', 'x\;', '-l'];
  for (const text of texts) {
    await chats.sendTermKeyAsync('ck-lit', { t: 'text', v: text });
    await chats.sendTermKeyAsync('ck-lit', { t: 'key', v: 'Space' });
  }
  for (const key of [';', '-']) await chats.withTermLane('ck-lit', send => send({ t: 'key', v: key }));
  await new Promise(r => setTimeout(r, 300));
  const pane = execFileSync(wrapper, ['capture-pane', '-p', '-t', '=ck-lit:0']).toString().trim();
  assert.equal(pane, texts.join(' ') + ' ;-');
});
