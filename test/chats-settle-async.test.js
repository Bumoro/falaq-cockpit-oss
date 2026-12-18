const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// The settle loop's per-tick capture must never block the event loop, must treat a timeout as
// unknown (never pane-gone), must not act after a cancel, and must never overlap its captures.
const fixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const idle = '────────\n❯ \n────────\n? for shortcuts\n';
const loading = 'Starting Claude Code…\n';
const prompt = 'Reply only READY. Do not use tools.';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Records the largest gap between 10 ms timers: a sync tmux spawn shows up as a stall.
function lagMonitor(t) {
  let last = Date.now(), max = 0;
  const timer = setInterval(() => { const now = Date.now(); max = Math.max(max, now - last); last = now; }, 10);
  timer.unref();
  const stop = () => { clearInterval(timer); return max; };
  t.after(stop);
  return { stop };
}

function harness(t, { frame, promptText = prompt }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-settle-async-'));
  const keys = ['COCKPIT_DIR', 'CK_TMUX_BIN', 'CK_TEST_CMD'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const log = path.join(dir, 'tmux.log');
  const stub = path.join(dir, 'tmux');
  fs.writeFileSync(path.join(dir, 'frame'), frame);
  fs.writeFileSync(path.join(dir, 'post'), fixture('blocked-create-after-paste.txt'));
  fs.writeFileSync(path.join(dir, 'idle'), idle);
  // Flags: hang = capture sleeps past the timeout; slow = seconds a capture takes; dead = pane gone
  // (unlogged, so each failure costs only the sleep); swallow = the first Enter is ignored and the
  // retry Enter lands but its send-keys hangs. inflight/overlap prove one capture at a time.
  fs.writeFileSync(stub, `#!/bin/sh
if [ "$1" = capture-pane ] && [ -f '${dir}/dead' ]; then sleep 0.25; echo "can't find pane: $5" >&2; exit 1; fi
printf '%s %s\\n' "$(perl -MTime::HiRes=time -e 'printf "%.3f", time')" "$*" >> '${log}'
if [ "$1" = load-buffer ]; then cp "$4" '${dir}/buffer'; fi
if [ "$1" = paste-buffer ]; then touch '${dir}/pasted'; fi
if [ "$1" = send-keys ] && [ "$4" = Enter ]; then
  if [ ! -f '${dir}/swallow' ]; then touch '${dir}/submitted';
  elif [ ! -f '${dir}/entered' ]; then touch '${dir}/entered';
  else touch '${dir}/submitted'; exec sleep 3; fi
fi
if [ "$1" = capture-pane ]; then
  if [ -f '${dir}/hang' ]; then exec sleep 3; fi
  if [ -f '${dir}/inflight' ]; then echo overlap >> '${dir}/overlap'; fi
  touch '${dir}/inflight'
  # One process for the whole slow capture, so killing the capture also ends its sleep.
  if [ -f '${dir}/slow' ]; then exec perl -e 'select(undef, undef, undef, $ARGV[0]); unlink $ARGV[1]; open my $f, "<", $ARGV[2]; print <$f>' "$(cat '${dir}/slow')" '${dir}/inflight' '${dir}/frame'; fi
  rm -f '${dir}/inflight'
  if [ -f '${dir}/submitted' ]; then cat '${dir}/idle'; printf '\\n✻ Working… (esc to interrupt)\\n';
  elif [ -f '${dir}/pasted' ]; then cat '${dir}/post';
  else cat '${dir}/frame'; fi
fi
`, { mode: 0o755 });
  process.env.COCKPIT_DIR = dir;
  process.env.CK_TMUX_BIN = stub;
  process.env.CK_TEST_CMD = 'sleep 5';
  delete require.cache[require.resolve('../chats')];
  const chats = require('../chats');
  let name;
  t.after(async () => {
    if (name && chats.isSettling(name)) chats.killChat(name);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const flag = (file, value = '') => fs.writeFileSync(path.join(dir, file), value);
  const unflag = file => fs.rmSync(path.join(dir, file), { force: true });
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => {
    const at = line.indexOf(' ');
    return { at: Number(line.slice(0, at)) * 1000, args: line.slice(at + 1) };
  });
  const create = () => new Promise((resolve, reject) => chats.createChat({
    title: 'settle async', cwd: os.homedir(), provider: 'claude', profile: 'dev',
    model: 'haiku', effort: 'low', prompt: promptText, createdBy: { scope: 'hermes' },
  }, (error, chat) => error ? reject(error) : resolve(chat)));
  const settlingName = async () => {
    const deadline = Date.now() + 5000;
    while (!chats.loadChatsStrict().length) {
      assert.ok(Date.now() < deadline, 'createChat never saved the chat');
      await delay(5);
    }
    return chats.loadChatsStrict()[0].name;
  };
  return { chats, dir, flag, unflag, calls, create, settlingName, setName: n => { name = n; } };
}

test('settle: a hung tmux never stalls the server and recovery delivers the first prompt once', async t => {
  const h = harness(t, { frame: idle });
  h.flag('hang');
  const result = h.create();
  h.setName(await h.settlingName());
  // createChat's own sync launch calls are outside the settle loop; measure from here.
  const lag = lagMonitor(t);
  // ~7 timed-out captures: more than the six real failures that mean pane-gone.
  await delay(14000);
  const maxLag = lag.stop();
  const hungCaptures = h.calls().filter(call => call.args.startsWith('capture-pane')).length;
  h.unflag('hang');
  const chat = await result;
  assert.ok(maxLag < 250, `event loop stalled ${maxLag}ms while tmux hung`);
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(record.promptUndelivered, undefined, 'a timeout is unknown, never pane-gone');
  assert.equal(record.pendingPrompt, undefined);
  const args = h.calls().map(call => call.args);
  assert.ok(hungCaptures >= 7, `${hungCaptures} captures while tmux hung`);
  assert.equal(args.filter(a => a.startsWith('paste-buffer')).length, 1, 'pasted exactly once');
  assert.equal(args.filter(a => /^send-keys .* Enter$/.test(a)).length, 1, 'submitted exactly once');
});

test('settle: a pane killed mid-settle finishes pane-gone within ~4s and sends nothing after', async t => {
  const h = harness(t, { frame: loading });
  const result = h.create();
  h.setName(await h.settlingName());
  await delay(1500);
  const lag = lagMonitor(t);
  const deadAt = Date.now();
  h.flag('dead');
  const chat = await result;
  const elapsed = Date.now() - deadAt;
  const maxLag = lag.stop();
  // Six failures, each finishing within the 500 ms tick after it starts: allow two ticks apiece.
  assert.ok(elapsed < 6 * 2 * 500 + 500, `pane-gone took ${elapsed}ms`);
  assert.ok(maxLag < 200, `event loop stalled ${maxLag}ms on slow failing captures`);
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.match(record.promptUndeliveredReason, /pane exited/);
  assert.equal(h.chats.isSettling(chat.name), false);
  await delay(1500);
  assert.deepEqual(h.calls().filter(call => call.at >= deadAt && !call.args.startsWith('capture-pane')).map(c => c.args), []);
});

test('settle: a cancel during an in-flight capture sends no keys afterwards', async t => {
  const trust = fixture('dialogs/real-claude-trust-v2.1.291.txt');
  const h = harness(t, { frame: trust });
  assert.equal(h.chats.startupDialogAction(require('../pane-segments').segment(trust, 'claude').dialog.rows.join('\n'), 'dev'), 'trust-down',
    'the frame would make the loop type a key');
  h.flag('slow', '1');
  const result = h.create();
  const name = await h.settlingName();
  h.setName(name);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(path.join(h.dir, 'inflight'))) {
    assert.ok(Date.now() < deadline, 'the settle loop never started a capture');
    await delay(10);
  }
  const cancelAt = Date.now();
  h.chats.killChat(name);
  await result;
  await delay(2500);
  const keysSent = h.calls().filter(call => /^(send-keys|paste-buffer|load-buffer)/.test(call.args));
  assert.deepEqual(keysSent.map(c => c.args), [], 'no keys after the cancel at ' + cancelAt);
  // The cancel killed the in-flight capture before it could clear its marker.
  assert.equal(fs.existsSync(path.join(h.dir, 'inflight')), true, 'the in-flight capture was not killed');
});

test('settle: slow captures never overlap and never stall the server', async t => {
  const h = harness(t, { frame: loading, promptText: '' });
  h.flag('slow', '1');
  const chat = await h.create();
  h.setName(chat.name);
  const lag = lagMonitor(t);
  await delay(5000);
  const maxLag = lag.stop();
  h.chats.killChat(chat.name);
  assert.equal(fs.existsSync(path.join(h.dir, 'overlap')), false, 'two captures were in flight at once');
  const captures = h.calls().filter(call => call.args.startsWith('capture-pane')).length;
  assert.ok(captures >= 3 && captures <= 6, `${captures} captures in 5s of 1s captures`);
  assert.ok(maxLag < 250, `event loop stalled ${maxLag}ms on slow captures`);
});

test('settle: a retry Enter whose send-keys times out is left to the submission evidence', async t => {
  const h = harness(t, { frame: idle });
  h.flag('swallow');
  const result = h.create();
  h.setName(await h.settlingName());
  const chat = await result;
  const record = h.chats.loadChatsStrict().find(row => row.name === chat.name);
  assert.equal(record.promptUndelivered, undefined, 'a timed-out Enter that landed is not undelivered');
  assert.equal(record.pendingPrompt, undefined);
  const enters = h.calls().filter(call => /^send-keys .* Enter$/.test(call.args));
  assert.equal(enters.length, 2, 'the swallowed Enter was retried once');
});
