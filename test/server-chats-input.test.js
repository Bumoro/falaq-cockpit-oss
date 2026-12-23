const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { freePort, waitForServer, stopServer } = require('./_server-helper');

async function fixture(t, extraEnv = {}) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-input-'));
  const log = path.join(state, 'tmux.jsonl');
  const stub = path.join(state, 'tmux-stub');
  fs.writeFileSync(stub, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const event = { args };
if (args[0] === 'load-buffer') {
  event.file = args[3];
  event.text = fs.readFileSync(event.file, 'utf8');
  event.mode = fs.statSync(event.file).mode & 0o777;
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n');
if (args[0] === 'list-sessions') console.log('ck-input\\nck-codex\\nck-agy');
if (args[0] === 'capture-pane' && fs.existsSync(${JSON.stringify(path.join(state, 'slow-capture'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
if (args[0] === 'capture-pane') console.log(fs.existsSync(${JSON.stringify(path.join(state, 'pane'))}) ? fs.readFileSync(${JSON.stringify(path.join(state, 'pane'))}, 'utf8') : '──────\\n❯ \\n──────\\n? for shortcuts');
if ((args[0] === 'paste-buffer' || (args[0] === 'send-keys' && args.includes('-l'))) && fs.existsSync(${JSON.stringify(path.join(state, 'after-paste'))})) fs.copyFileSync(${JSON.stringify(path.join(state, 'after-paste'))}, ${JSON.stringify(path.join(state, 'pane'))});
if (args[0] === 'paste-buffer' && fs.existsSync(${JSON.stringify(path.join(state, 'fail-paste'))})) process.exit(1);
const repaint = ${JSON.stringify(path.join(state, 'repaint'))};
if (args[0] === 'paste-buffer' && fs.existsSync(repaint)) fs.renameSync(repaint, repaint + '.pending');
if (args[0] === 'capture-pane' && fs.existsSync(repaint + '.pending')) fs.renameSync(repaint + '.pending', ${JSON.stringify(path.join(state, 'pane'))});
if (args[0] === 'send-keys' && args.at(-1) === 'Enter' && fs.existsSync(${JSON.stringify(path.join(state, 'after-enter'))})) fs.copyFileSync(${JSON.stringify(path.join(state, 'after-enter'))}, ${JSON.stringify(path.join(state, 'pane'))});
if (args[0] === 'send-keys' && args.at(-1) === 'Escape' && fs.existsSync(${JSON.stringify(path.join(state, 'after-escape'))})) fs.copyFileSync(${JSON.stringify(path.join(state, 'after-escape'))}, ${JSON.stringify(path.join(state, 'pane'))});
if (args[0] === 'send-keys' && args.at(-1) === 'Enter' && fs.existsSync(${JSON.stringify(path.join(state, 'after-enter-session'))})) fs.copyFileSync(${JSON.stringify(path.join(state, 'after-enter-session'))}, ${JSON.stringify(path.join(state, 'sessions', 'ck-input.json'))});
if (args[0] === 'send-keys' && args.at(-1) === 'q' && fs.existsSync(${JSON.stringify(path.join(state, 'after-q'))})) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); fs.copyFileSync(${JSON.stringify(path.join(state, 'after-q'))}, ${JSON.stringify(path.join(state, 'pane'))}); }
`, { mode: 0o755 });
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([
    { name: 'ck-input', provider: 'claude', pendingPrompt: 'old prompt' },
    { name: 'ck-codex', provider: 'codex' },
    { name: 'ck-agy', provider: 'agy' },
    { name: 'ck-mediated', provider: 'ollama', mediated: true, model: 'test' },
  ]));
  fs.mkdirSync(path.join(state, 'sessions'));
  for (const name of ['ck-input', 'ck-codex', 'ck-agy']) fs.writeFileSync(path.join(state, 'sessions', name + '.json'), JSON.stringify({sessionId:name,chatName:name,state:'idle',lastActivityAt:Date.now()}));
  // Keep generation open so the second default-mode input deterministically hits 409.
  const ollamaPort = await freePort();
  const ollama = http.createServer((req, res) => {
    if (req.url === '/api/chat') { res.writeHead(200); res.write('{"message":{"content":"working"},"done":false}\n'); }
    else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"models":[]}'); }
  });
  await new Promise((resolve, reject) => { ollama.once('error', reject); ollama.listen(ollamaPort, '127.0.0.1', resolve); });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, AGENT_DASHBOARD_PORT: String(port), CK_REMOTE_PORT: '0', COCKPIT_DIR: state, CK_PROJECTS_DIR: state,
      CK_TMUX_BIN: stub, CK_TEST_CMD: 'sleep 5', CK_OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  srv.stdout.on('data', chunk => { output += chunk; });
  srv.stderr.on('data', chunk => { output += chunk; });
  t.after(async () => {
    await stopServer(srv);
    ollama.closeAllConnections();
    await new Promise(resolve => ollama.close(resolve));
    fs.rmSync(state, { recursive: true, force: true });
  });
  try { await waitForServer(base, srv); } catch (error) { throw new Error(error.message + '\n' + output); }
  const token = await (await fetch(base + '/api/token')).text();
  const post = (route, body, headers = {}) => fetch(base + route, { method: 'POST',
    headers: { 'x-cockpit-token': token, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const request = (route, options = {}) => fetch(base + route, { ...options, headers: { 'x-cockpit-token': token, ...options.headers } });
  return { state, log, post, events, request };
}

test('paste input preserves bytes, uses a private temporary file and bracketed paste, then submits once', async t => {
  const { state, post, events } = await fixture(t);
  const text = 'First paragraph.\n\nSecond paragraph — مرحبا.\n\nThird paragraph.';
  const response = await post('/api/chats/ck-input/input', { text, mode: 'paste' });
  assert.equal(response.status, 200);
  const calls = events();
  const index = calls.findIndex(event => event.args[0] === 'load-buffer');
  const load = calls[index];
  assert.equal(load.text, text);
  assert.equal(load.mode, 0o600);
  assert.match(load.args[2], /^ck-[a-f0-9]+$/);
  assert.equal(calls.some(event => event.args.includes('C-c')), false);
  assert.deepEqual(calls[index + 1].args, ['paste-buffer', '-d', '-p', '-b', load.args[2], '-t', '=ck-input:0']);
  assert.deepEqual(calls.slice(index + 2).find(e => e.args[0] === 'send-keys').args, ['send-keys', '-t', '=ck-input:0', 'Enter']);
  assert.equal(calls.filter(event => event.args[0] === 'send-keys' && event.args.at(-1) === 'Enter').length, 1);
  assert.equal(fs.existsSync(load.file), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'chats.json')))[0].pendingPrompt, undefined);
  assert.equal((await post('/api/chats/ck-codex/input', { text, mode: 'paste', queue: true })).status, 409, 'Claude boundaries cannot authorize a Codex draft');
  fs.copyFileSync(path.join(__dirname, 'fixtures/dialogs/real-codex-ready.txt'), path.join(state, 'pane'));
  assert.equal((await post('/api/chats/ck-codex/input', { text, mode: 'paste', queue: true })).status, 200);
});

test('paste caps UTF-8 bytes at 32 KB, including escaped JSON, and does not truncate', async t => {
  const { post, events } = await fixture(t);
  for (const text of ['é'.repeat(16385), 'a'.repeat(32769), 'x'.repeat(270000)]) {
    const response = await post('/api/chats/ck-input/input', { text, mode: 'paste' });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: 'too long' });
  }
  assert.equal(events().some(event => event.args[0] === 'load-buffer'), false);
  for (const text of ['é'.repeat(16384), '\t'.repeat(32768)]) {
    const response = await post('/api/chats/ck-input/input', { text, mode: 'paste' });
    assert.equal(response.status, 200);
    assert.equal(events().filter(event => event.args[0] === 'load-buffer').at(-1).text, text);
  }
});

test('paste strips ESC, C0, DEL and C1 controls while preserving newlines, tabs and literal text', async t => {
  const { post, events } = await fixture(t);
  const controls = Array.from({ length: 32 }, (_, i) => i).filter(i => i !== 9 && i !== 10).map(i => String.fromCharCode(i)).join('') + Array.from({ length: 33 }, (_, i) => String.fromCharCode(127 + i)).join('');
  const text = 'draft\x1b[201~\r\n\tمرحبا 😀 $(whoami) \\; send-keys' + controls;
  assert.equal((await post('/api/chats/ck-input/input', { text, mode: 'paste' })).status, 200);
  const calls = events();
  const load = calls.find(event => event.args[0] === 'load-buffer');
  assert.equal(load.text, 'draft[201~\n\tمرحبا 😀 $(whoami) \\; send-keys');
  assert.deepEqual(calls.filter(event => event.args[0] === 'send-keys').map(event => event.args), [
    ['send-keys', '-t', '=ck-input:0', 'Enter'],
  ]);
  const count = calls.length;
  assert.equal((await post('/api/chats/ck-input/input', { text: controls, mode: 'paste' })).status, 200);
  assert.equal(events().slice(count).some(event => ['load-buffer', 'paste-buffer', 'send-keys'].includes(event.args[0])), false);
});

test('paste failure removes the temporary file and tmux buffer without submitting', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'fail-paste'), '1');
  const response = await post('/api/chats/ck-input/input', { text: 'secret\nprompt', mode: 'paste' });
  assert.equal(response.status, 400);
  const calls = events();
  const load = calls.find(event => event.args[0] === 'load-buffer');
  assert.equal(fs.existsSync(load.file), false);
  assert.ok(calls.some(event => event.args[0] === 'delete-buffer' && event.args[2] === load.args[2]));
  assert.equal(calls.some(event => event.args[0] === 'send-keys' && event.args.at(-1) === 'Enter'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'chats.json')))[0].pendingPrompt, 'old prompt');
});

test('default input still flattens newlines and caps at 4000 characters', async t => {
  const { post, events } = await fixture(t);
  const text = 'first\r\nsecond\n' + 'x'.repeat(5000);
  assert.equal((await post('/api/chats/ck-input/input', { text })).status, 200);
  const load = events().find(event => event.args[0] === 'load-buffer');
  assert.equal(load.text, text.replace(/[\r\n]+/g, ' ').slice(0, 4000));
  assert.equal(load.mode, 0o600);
  assert.equal(fs.existsSync(load.file), false);
  assert.deepEqual(events().find(event => event.args[0] === 'paste-buffer').args,
    ['paste-buffer', '-d', '-b', load.args[2], '-t', '=ck-input:0']);
  assert.deepEqual(events().filter(event => event.args[0] === 'send-keys').map(e => e.args),
    [['send-keys', '-t', '=ck-input:0', 'Enter']]);
});

test('AGY follow-ups use the live composer without a Claude hook and recheck the draft before Enter', async t => {
  const { state, post, events } = await fixture(t);
  const input = (text, opts) => post('/api/chats/ck-agy/input', { text, ...opts });
  const frame = (draft, hint) => '──────\n> ' + draft + '\n──────\n' + hint + '    auto · Gemini Neon · high';
  const idle = frame('Auto mode: edits & safe commands auto-approved (shift+tab to cycle)', '? for shortcuts');
  const pane = text => fs.writeFileSync(path.join(state, 'pane'), text);
  const after = text => fs.writeFileSync(path.join(state, 'after-paste'), text);
  pane(idle.replace('? for shortcuts', 'esc to cancel'));
  assert.equal((await (await input('next')).json()).error, 'busy');
  fs.unlinkSync(path.join(state, 'sessions', 'ck-agy.json'));
  for (const blocked of [idle.replace('? for shortcuts', 'esc to cancel'), idle + '\nConfirm?', frame('my draft', ''), '❯ 1. Continue']) {
    pane(blocked);
    assert.equal((await input('next')).status, 409);
    assert.equal((await input('next', { queue: true })).status, 409);
  }
  assert.equal(events().some(e => e.args[0] === 'paste-buffer'), false);
  pane(frame('unsent', ''));
  assert.equal((await (await input('next')).json()).error, 'draft present');
  pane(idle);
  after(frame('changed', ''));
  const changed = await input('next');
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).detail, 'left in input box');
  assert.equal(events().some(e => e.args.at(-1) === 'Enter'), false);
  pane(idle);
  after(idle);
  fs.writeFileSync(path.join(state, 'repaint'), frame('next\n  message', ''));
  const sent = await input('next message', { queue: true });
  assert.equal(sent.status, 200);
  assert.equal((await sent.json()).queued, false);
  const calls = events();
  assert.deepEqual(calls.filter(e => e.args[0] === 'paste-buffer').map(e => e.args.includes('-p')), [true, true]);
  assert.equal(calls.filter(e => e.args.at(-1) === 'Enter').length, 1);
  pane(idle);
  const stale = await input('unpainted');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).detail, 'left in input box');
  assert.equal(events().filter(e => e.args.at(-1) === 'Enter').length, 1);
});

test('paste rejects mediated and agy chats; mediated default input retains 202/409 semantics', async t => {
  const { post, events } = await fixture(t);
  for (const name of ['ck-mediated', 'ck-agy']) {
    assert.equal((await post(`/api/chats/${name}/input`, { text: 'first\nsecond', mode: 'paste' })).status, 400);
  }
  assert.equal(events().some(event => ['load-buffer', 'paste-buffer', 'send-keys'].includes(event.args[0])), false);
  assert.equal((await post('/api/chats/ck-mediated/input', { text: 'first\nsecond' })).status, 202);
  const busy = await post('/api/chats/ck-mediated/input', { text: 'another' });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).busy, true);
});

test('create allowlists namePrefix and numbers collisions within the requested prefix', async t => {
  const { post, events } = await fixture(t);
  const body = { title: 'Prefix test', cwd: os.homedir(), model: 'haiku', effort: 'low' };
  for (const namePrefix of ['bad-', '', null, 1, 'ck-h-;']) {
    const response = await post('/api/chats', { ...body, namePrefix });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid namePrefix' });
  }
  assert.equal(events().some(event => event.args[0] === 'new-session'), false);
  for (const [namePrefix, expected] of [['ck-h-', 'ck-h-prefix-test'], ['ck-h-', 'ck-h-prefix-test-2'], ['ck-', 'ck-prefix-test'], [undefined, 'ck-prefix-test-2']]) {
    const response = await post('/api/chats', { ...body, namePrefix });
    assert.equal(response.status, 201);
    const chat = await response.json();
    assert.equal(chat.name, expected);
    assert.match(chat.name, /^ck-[a-z0-9-]{1,40}$/);
  }
});


test('paste refuses the bottom multiline draft without keys; forceAppend preserves it and submits', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'pane'), '❯ old submitted prompt\nanswer\n──────────\n❯ first draft line\n  second draft line\n──────────\n? for shortcuts');
  const response = await post('/api/chats/ck-input/input', { text: 'new message', mode: 'paste' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'draft present' });
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
  assert.equal((await post('/api/chats/ck-input/input', { text: ' appended', mode: 'paste', forceAppend: true })).status, 200);
  assert.deepEqual(events().filter(e => e.args[0] === 'send-keys').map(e => e.args.at(-1)), ['Enter']);
  assert.equal(events().find(e => e.args[0] === 'load-buffer').text, ' appended');
});

test('default input refuses a typed draft before inserting text; forceAppend cannot bypass it', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'pane'), '──────\n❯ W\n──────\n? for shortcuts');
  for (const options of [{}, { forceAppend: true }]) {
    const response = await post('/api/chats/ck-input/input', { text: 'new message', ...options });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'draft present' });
  }
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
});

test('typed placeholder text refuses default and paste input before any mutation', async t => {
  const { state, post, events } = await fixture(t);
  const typed = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/typed-draft-v2.1.29x.txt'), 'utf8');
  fs.writeFileSync(path.join(state, 'pane'), typed.replace('W', 'Ask anything'));
  for (const options of [{}, { mode: 'paste' }]) {
    const response = await post('/api/chats/ck-input/input', { text: 'new message', ...options });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'draft present' });
  }
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
});

test('UI queue retains default append semantics and paste retains its draft refusal', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'pane'), '──────\n❯ W\n──────\n? for shortcuts');
  const refused = await post('/api/chats/ck-input/input', { text: 'new message', mode: 'paste', queue: true });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'draft present' });
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
  assert.equal((await post('/api/chats/ck-input/input', { text: ' appended', queue: true })).status, 200);
  assert.deepEqual(events().filter(e => e.args[0] === 'load-buffer').map(e => e.text), [' appended']);
  assert.deepEqual(events().filter(e => e.args[0] === 'send-keys').map(e => e.args.at(-1)), ['Enter']);
});

test('idle suggestion ghost allows default, paste and UI queued input with exactly one submission', async t => {
  const { state, post, events } = await fixture(t);
  const ghost = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/suggestion-ghost-v2.1.29x.txt'), 'utf8');
  for (const options of [{}, { mode: 'paste' }, { queue: true }, { mode: 'paste', queue: true }]) {
    fs.writeFileSync(path.join(state, 'pane'), ghost);
    // A real redraw now contains our own text; only the pre-insertion draft
    // check should inspect drafts, while the pre-Enter check retains readiness.
    fs.writeFileSync(path.join(state, 'after-paste'), '──────\n❯ echo GHOST-OK\n──────\n? for shortcuts');
    const before = events().length;
    const response = await post('/api/chats/ck-input/input', { text: 'echo GHOST-OK', ...options });
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.deepEqual(await response.json(), { ok: true });
    const calls = events().slice(before);
    assert.ok(calls.some(e => e.args[0] === 'capture-pane' && e.args.includes('-e')));
    assert.deepEqual(calls.filter(e => e.args[0] === 'load-buffer').map(e => e.text), ['echo GHOST-OK']);
    assert.equal(calls.filter(e => e.args[0] === 'paste-buffer').length, 1);
    assert.deepEqual(calls.filter(e => e.args[0] === 'send-keys').map(e => e.args), [
      ['send-keys', '-t', '=ck-input:0', 'Enter'],
    ]);
  }
});

test('input modes and keys refuse fresh dialogs, even with force on input; only forced keys answer', async t => {
  const { state, post, events } = await fixture(t);
  // Warm the empty prompt cache, then present a dialog without a session state change.
  assert.equal((await post('/api/chats/ck-input/keys', { key: 'esc' })).status, 200);
  const before = events().length;
  const transcriptPath = path.join(state, 'approval.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'input-fixture', name: 'Bash', input: { command: 'printf fixture' } }] } }) + '\n');
  const sessionPath = path.join(state, 'sessions', 'ck-input.json');
  fs.writeFileSync(sessionPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(sessionPath)), transcriptPath }));
  fs.writeFileSync(path.join(state, 'pane'), '────────────────────────\n Bash command\n printf fixture\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n');
  for (const [action, body] of [
    ['input', { text: 'hello' }], ['input', { text: 'hello', mode: 'paste' }],
    ['input', { text: 'hello', mode: 'paste', force: true, forceAppend: true }],
    ['keys', { key: 'enter' }], ['keys', { key: '1', force: 'true' }],
  ]) {
    const response = await post('/api/chats/ck-input/' + action, body);
    assert.equal(response.status, 409);
    const bodyOut = await response.json();
    assert.equal(bodyOut.error, 'approval pending');
    assert.match(bodyOut.pending.promptId, /^[a-f0-9]{16}$/);
  }
  assert.equal(events().slice(before).some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
  assert.equal((await post('/api/chats/ck-input/keys', { key: '1', force: true })).status, 200);
  assert.deepEqual(events().slice(before).filter(e => e.args[0] === 'send-keys').map(e => e.args), [['send-keys', '-t', '=ck-input:0', '-l', '1']]);
});


test('draft parsing reads the current ANSI box, including wrapped and multiline input', () => {
  const { inputDraft } = require('../chats');
  assert.equal(inputDraft('❯ historical prompt\nanswer\n──────\n❯ \n──────\nfooter'), '');
  assert.equal(inputDraft('──────\n\x1b[32m❯ first\x1b[0m\n  wrapped second\n\n  last\n──────\nfooter'), 'first\n  wrapped second\n\n  last');
  assert.equal(inputDraft('› codex draft\n\n  gpt-6-astra low · /tmp/work', 'codex'), 'codex draft');
});


test('input and unforced keys require fresh idle hook AND anchored footer; UI queue opts in', async t => {
  const { state, post, events } = await fixture(t);
  const session = path.join(state, 'sessions', 'ck-input.json');
  fs.writeFileSync(session, JSON.stringify({chatName:'ck-input',state:'running'}));
  for (const body of [{text:'.'}, {text:'.',mode:'paste'}, {text:'.',forceAppend:true}]) {
    const r = await post('/api/chats/ck-input/input', body);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), {error:'busy',state:'running'});
  }
  assert.equal((await post('/api/chats/ck-input/keys', {key:'enter'})).status, 409);
  assert.equal(events().some(e => ['send-keys','paste-buffer','load-buffer'].includes(e.args[0])), false);
  assert.equal((await post('/api/chats/ck-input/input', {text:'.',queue:true})).status, 200);
  fs.writeFileSync(session, JSON.stringify({chatName:'ck-input',state:'idle'}));
  fs.writeFileSync(path.join(state, 'pane'), 'A quoted ? for shortcuts in transcript\n──────\n❯ \n──────\nesc to interrupt');
  const r = await post('/api/chats/ck-input/input', {text:'.'});
  assert.deepEqual(await r.json(), {error:'busy',state:'idle'});
  fs.writeFileSync(path.join(state, 'pane'), '──────\n❯ \n──────\n? for shortcuts');
  assert.equal((await post('/api/chats/ck-input/input', {text:'.'})).status, 200);
});

test('fresh pre-Enter check blocks a dialog appearing after text in both modes, including queue', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'after-paste'), 'Do you want to proceed?\n❯ 1. Yes\n  2. No');
  for (const mode of [undefined, 'paste']) {
    fs.writeFileSync(path.join(state, 'pane'), '──────\n❯ \n──────\n? for shortcuts');
    const r = await post('/api/chats/ck-input/input', {text:'.',mode,queue:true});
    assert.equal(r.status, 409);
    const conflict = await r.json();
    assert.equal(conflict.error, 'approval pending');
    assert.equal(conflict.detail, 'left in input box');
  }
  assert.equal(events().some(e => e.args[0] === 'send-keys' && e.args.at(-1) === 'Enter'), false);
});

test('complete input regions and placeholder attributes fail closed on uncertain drafts', () => {
  const { inputDraft } = require('../chats');
  const box = text => '────── History 8/8 ──────\n' + text + '\n────────────\n? for shortcuts';
  for (const text of ['› \n  continuation', '> \n  continuation', '❯ draft\n────────────\n  continuation', '! bash draft', 'unknown prefix', '']) assert.ok(inputDraft(box(text)), text);
  assert.equal(inputDraft('────────────\nno parseable region'), '[unparseable input]');
  assert.equal(inputDraft(box('❯ \x1b[2mNew placeholder\x1b[0m')), '');
  assert.equal(inputDraft(box('❯ \x1b[38;5;244mNew placeholder\x1b[39m')), '');
  assert.equal(inputDraft(box('❯ \x1b[2mplaceholder\x1b[22m actual')), 'placeholder actual');
  assert.equal(inputDraft(box('❯ Press up to edit queued messages')), 'Press up to edit queued messages');
  assert.equal(inputDraft(fs.readFileSync(path.join(__dirname,'fixtures','running-after.txt'),'utf8')), 'Press up to edit queued messages');
  assert.equal(inputDraft(fs.readFileSync(path.join(__dirname,'fixtures','history-recall.txt'),'utf8')), 'Then reply exactly PLACEHOLDER-PASTE-OK.');
});


test('internal separators cannot hide a draft and transcript separators do not block Codex', async t => {
  const { inputDraft } = require('../chats');
  const box = text => '────────────\n' + text + '\n────────────\n? for shortcuts';
  for (const separator of ['────', '────────────']) {
    const pane = box('❯ original draft\n' + separator + '\n> ');
    assert.match(inputDraft(pane), /original draft/);
    const { state, post } = await fixture(t);
    fs.writeFileSync(path.join(state, 'pane'), pane);
    const r = await post('/api/chats/ck-input/input', {text:'test',mode:'paste'});
    assert.equal(r.status, 409); assert.ok(['draft present', 'busy'].includes((await r.json()).error));
  }
  assert.equal(inputDraft('transcript\n────────────\nold text\n› \n\n  gpt-6-astra low · /tmp/work', 'codex'), '');
  assert.equal(inputDraft('transcript\n────────────\nold text\n› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  gpt-6-astra low · /tmp/work', 'codex'), '');
  for (const ansi of ['38;2;255;255;255', '38;2;100;100;100', '38;5;255', '90']) {
    assert.equal(inputDraft(box('❯ \x1b[' + ansi + 'mwhite draft\x1b[0m')), 'white draft');
  }
});

test('fresh and idle-notice Claude sessions use the same guarded readiness check', async t => {
  const { state, post, events } = await fixture(t);
  const registry = path.join(state, 'chats.json');
  const chats = JSON.parse(fs.readFileSync(registry));
  delete chats[0].pendingPrompt; // This fixture represents a genuinely promptless chat.
  fs.writeFileSync(registry, JSON.stringify(chats));
  for (const row of [
    {state:'running',startedAt:Date.now(),promptCount:0},
    {state:'needs_you',needsYou:{message:'Claude is waiting for your input'}},
  ]) {
    fs.writeFileSync(path.join(state,'sessions','ck-input.json'), JSON.stringify({chatName:'ck-input',...row}));
    const before = events().length;
    assert.equal((await post('/api/chats/ck-input/input', {checkOnly:true})).status, 200);
    assert.equal(events().slice(before).some(e => ['paste-buffer','load-buffer','send-keys'].includes(e.args[0])), false);
    assert.equal((await post('/api/chats/ck-input/input', {text:'hello'})).status, 200);
  }
});

test('startup input stays busy before settle delivery and while the hook and pane still show the old ready frame', async t => {
  const { state, post, events } = await fixture(t);
  const sessionFile = path.join(state, 'sessions', 'ck-input.json');
  fs.writeFileSync(sessionFile, JSON.stringify({chatName:'ck-input',state:'running',startedAt:Date.now()}));
  // The server restart left ck-input's first message orphaned: it is marked undelivered, no loop will
  // send it, and the page asks you to send it again, so the composer's readiness check allows it.
  assert.equal(JSON.parse(fs.readFileSync(path.join(state,'chats.json'))).find(c => c.name === 'ck-input').promptUndelivered, true);
  let before = events().length;
  assert.equal((await post('/api/chats/ck-input/input', {checkOnly:true})).status, 200);
  assert.equal(events().slice(before).some(e => ['send-keys','paste-buffer','load-buffer'].includes(e.args[0])), false);

  // Real settle delivery, but the tmux stub deliberately never redraws and no
  // UserPromptSubmit hook arrives. The create callback runs after Enter.
  const created = await post('/api/chats', {title:'input',cwd:os.homedir(),model:'haiku',effort:'low',prompt:'first'});
  assert.equal(created.status, 201);
  const chat = await created.json();
  const saved = JSON.parse(fs.readFileSync(path.join(state,'chats.json'))).find(c => c.name === chat.name);
  assert.ok(saved.firstPromptSentAt);
  assert.equal(saved.pendingPrompt, undefined);
  const hookFile = path.join(state,'sessions',chat.name+'.json');
  fs.writeFileSync(hookFile, JSON.stringify({chatName:chat.name,state:'running',startedAt:Date.now()}));
  before = events().length;
  for (const body of [{checkOnly:true}, {text:'second'}, {text:'second',mode:'paste'}]) {
    const r = await post(`/api/chats/${chat.name}/input`, body);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), {error:'busy',state:'running'});
  }
  assert.equal(events().slice(before).some(e => ['send-keys','paste-buffer','load-buffer'].includes(e.args[0])), false);
  fs.writeFileSync(hookFile, JSON.stringify({chatName:chat.name,state:'idle',lastPrompt:'first'}));
  assert.equal((await post(`/api/chats/${chat.name}/input`, {text:'second'})).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(state,'chats.json'))).find(c => c.name === chat.name).firstPromptSentAt, saved.firstPromptSentAt);
});

test('literal transcript markers between input borders cannot hide an earlier draft', async t => {
  const { inputDraft } = require('../chats');
  const { state, post, events } = await fixture(t);
  for (const draft of ['❯ original draft\n⏺ literal draft text', '⏺ literal draft text', '\x1b[2m❯ \n⏺ literal draft text']) {
    const pane = '────────────\n' + draft + '\n────────────\n❯ \n────────────\n? for shortcuts';
    assert.ok(inputDraft(pane));
    fs.writeFileSync(path.join(state,'pane'), pane);
    const before = events().length;
    const r = await post('/api/chats/ck-input/input', {text:'second',mode:'paste'});
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), {error:'draft present'});
    assert.equal(events().slice(before).some(e => ['send-keys','paste-buffer','load-buffer'].includes(e.args[0])), false);
  }
});

test('Codex without rollout idle evidence is busy; UI queue remains available', async t => {
  const { state, post } = await fixture(t);
  fs.writeFileSync(path.join(state, 'pane'), 'answer\n──────\nold text\n› \n\n  gpt-6-astra low · /tmp/work');
  for (const body of [{text:'hello'}, {text:'hello',mode:'paste'}, {checkOnly:true}]) {
    const r = await post('/api/chats/ck-codex/input', body);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), {error:'busy',state:'running'});
  }
  assert.equal((await post('/api/chats/ck-codex/input', {text:'hello',mode:'paste',queue:true})).status, 200);
});

test('a capture-pane slower than the 1.5s UI timeout is still read by the input guard, never inferred empty', async t => {
  const { state, post, events } = await fixture(t);
  // The pane really shows a permission dialog and every capture takes ~2.5s.
  // Before the fix the 1.5s timeout became '' -> kind:none, and queue:true typed + pressed Enter.
  fs.writeFileSync(path.join(state, 'pane'), 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n');
  fs.writeFileSync(path.join(state, 'slow-capture'), '1');
  for (const body of [{ text: 'hello', queue: true }, { text: 'hello', mode: 'paste', queue: true }]) {
    const response = await post('/api/chats/ck-input/input', body);
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal((await response.json()).error, 'approval pending');
  }
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
});

test('a capture-pane that exceeds the input timeout refuses input for every actor, including queue:true', async t => {
  const { state, post, events } = await fixture(t, { CK_INPUT_SCREEN_TIMEOUT_MS: '1500' });
  fs.writeFileSync(path.join(state, 'pane'), 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n');
  fs.writeFileSync(path.join(state, 'slow-capture'), '1');
  for (const [action, body] of [
    ['input', { text: 'hello', queue: true }], ['input', { text: 'hello', mode: 'paste', queue: true }],
    ['input', { text: 'hello' }], ['input', { text: 'hello', checkOnly: true, queue: true }],
    ['keys', { key: 'enter' }],
  ]) {
    const response = await post('/api/chats/ck-input/' + action, body);
    assert.equal(response.status, 409, action + ' ' + JSON.stringify(body));
    assert.equal((await response.json()).error, 'pane unavailable');
  }
  assert.equal(events().some(e => ['send-keys', 'paste-buffer', 'load-buffer'].includes(e.args[0])), false);
});

test('a repeated create with the same key starts one chat; a refused one can be tried again', async t => {
  const { post } = await fixture(t);
  const create = (key, body = {}) => post('/api/chats', { title: 'Once', cwd: os.homedir(), model: 'haiku', effort: 'low', ...body }, { 'Idempotency-Key': key })
    .then(async r => ({ status: r.status, body: await r.json() }));
  const [one, two] = await Promise.all([create('k1'), create('k1')]);
  assert.equal(one.status, 201, JSON.stringify(one.body));
  assert.equal(two.body.name, one.body.name);
  assert.equal((await create('k1')).body.name, one.body.name);
  assert.notEqual((await create('k2')).body.name, one.body.name);
  const other = await create('k1', { title: 'Something else' });
  assert.equal(other.status, 409, 'the same key for another chat is refused, never answered with the first one');
  assert.equal((await create('k3', { provider: 'nope' })).status, 400);
  assert.equal((await create('k3')).status, 201);
});

test('V44: an Ollama chat stores a long message whole; a peer reaches it only by paste, which it refuses', async t => {
  const { state, post } = await fixture(t), text = 'a'.repeat(5000);
  assert.equal((await post('/api/chats/ck-mediated/input', { text })).status, 202);
  const stored = fs.readdirSync(state, { recursive: true }).filter(f => /ck-mediated/.test(f) && fs.statSync(path.join(state, f)).isFile()).map(f => fs.readFileSync(path.join(state, f), 'utf8')).join('');
  assert.ok(stored.includes(text));
  // peers.js turns every plain message to another Mac into a paste.
  const pasted = await post('/api/chats/ck-mediated/input', { text: 'hi', mode: 'paste' });
  assert.equal(pasted.status, 400);
});

test('a Claude slash command closes the command menu with Escape before Enter, and is never queued', async t => {
  const { state, post, events } = await fixture(t);
  const keys = () => events().filter(e => ['send-keys', 'paste-buffer'].includes(e.args[0])).map(e => e.args[0] === 'paste-buffer' ? (e.args.includes('-p') ? 'paste -p' : 'paste') : e.args.at(-1));
  for (const body of [{ text: '/compact' }, { text: '/model sonnet', mode: 'paste' }, { text: ' /clear\n', queue: true }]) {
    fs.rmSync(path.join(state, 'tmux.jsonl'), { force: true });
    const r = await post('/api/chats/ck-input/input', body);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, queued: false }, 'ran now, not queued');
    assert.deepEqual(keys(), ['paste', 'Escape', 'Enter']);
    assert.equal(events().find(e => e.args[0] === 'load-buffer').text, body.text.trim());
  }
  fs.rmSync(path.join(state, 'tmux.jsonl'), { force: true });
  assert.equal((await post('/api/chats/ck-input/input', { text: '/compact\nkeep the plan', mode: 'paste' })).status, 200);
  assert.deepEqual(keys(), ['paste -p', 'Enter'], 'several lines stay a plain paste');
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running' }));
  fs.rmSync(path.join(state, 'tmux.jsonl'), { force: true });
  for (const body of [{ text: '/context', queue: true }, { text: '/context' }]) {
    const r = await post('/api/chats/ck-input/input', body);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'busy', state: 'running', detail: 'command' });
  }
  assert.deepEqual(keys(), []);
  assert.equal((await post('/api/chats/ck-input/input', { text: 'plain text', queue: true })).status, 200, 'plain text still queues');
  const attached = await post('/api/chats/ck-input/input', { text: '/w/a.png what is this?', queue: true });
  assert.equal(attached.status, 200, 'a message that starts with an attached file path still queues');
  assert.deepEqual(await attached.json(), { ok: true });
});

test('a slash command keeps its mode limits: refused whole, before any key, never cut', async t => {
  const { post, events } = await fixture(t);
  const long = '/ship ' + 'a'.repeat(4001);
  assert.equal((await post('/api/chats/ck-input/input', { text: long })).status, 413);
  assert.equal((await post('/api/chats/ck-input/input', { text: '/ship ' + 'é'.repeat(16400), mode: 'paste' })).status, 413);
  assert.equal(events().some(e => ['load-buffer', 'paste-buffer', 'send-keys'].includes(e.args[0])), false);
  assert.equal((await post('/api/chats/ck-input/input', { text: long, mode: 'paste' })).status, 200);
  assert.equal(events().find(e => e.args[0] === 'load-buffer').text, long, 'a long paste-mode command goes whole');
});

test('a panel a command opens comes back with the reply; later sends name it; Close sends one Escape', async t => {
  const { state, post, events } = await fixture(t);
  const panels = path.join(__dirname, 'fixtures', 'panels');
  const idle = fs.readFileSync(path.join(panels, 'cost-closed-v2.1.355.txt'), 'utf8');
  fs.writeFileSync(path.join(state, 'pane'), idle);
  fs.copyFileSync(path.join(panels, 'cost-v2.1.355.txt'), path.join(state, 'after-enter'));
  const ran = await post('/api/chats/ck-input/input', { text: '/cost' });
  assert.equal(ran.status, 200);
  const body = await ran.json();
  assert.equal(body.queued, false);
  assert.match(body.panel.text, /Estimated cost/);
  fs.rmSync(path.join(state, 'after-enter'));
  for (const text of ['hello', '/context']) {
    const r = await post('/api/chats/ck-input/input', { text, queue: text === 'hello' });
    assert.equal(r.status, 409);
    const refused = await r.json();
    assert.equal(refused.error, 'panel open', text);
    assert.match(refused.panel.hint, /esc to close/);
  }
  fs.writeFileSync(path.join(state, 'after-escape'), idle);
  fs.rmSync(path.join(state, 'tmux.jsonl'), { force: true });
  const closed = await post('/api/chats/ck-input/panel', {});
  assert.equal(closed.status, 200);
  assert.deepEqual(await closed.json(), { ok: true, panel: null });
  assert.deepEqual(events().filter(e => e.args[0] === 'send-keys').map(e => e.args.at(-1)), ['Escape']);
  assert.equal((await post('/api/chats/ck-input/panel', {})).status, 409, 'nothing to close');
  assert.equal((await post('/api/chats/ck-input/input', { text: 'hello' })).status, 200);
});

test('a dialog on a chat that needs you is never called a panel or closed', async t => {
  const { state, post, events } = await fixture(t);
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'panels', 'cost-v2.1.355.txt'), path.join(state, 'pane'));
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'needs_you' }));
  const r = await post('/api/chats/ck-input/input', { text: 'hello' });
  assert.equal(r.status, 409);
  assert.notEqual((await r.json()).error, 'panel open');
  assert.equal((await post('/api/chats/ck-input/panel', {})).status, 409);
  assert.equal(events().some(e => e.args[0] === 'send-keys'), false);
});

const panelFixture = name => path.join(__dirname, 'fixtures', 'panels', name + '-v2.1.355.txt');
const sentKeys = events => events().filter(e => ['send-keys', 'paste-buffer'].includes(e.args[0])).map(e => e.args[0] === 'paste-buffer' ? 'paste' : e.args.at(-1));

test('a panel that opens after the first look stops a queued send before Enter', async t => {
  const { state, post, events } = await fixture(t);
  fs.copyFileSync(panelFixture('cost-closed'), path.join(state, 'pane'));
  fs.copyFileSync(panelFixture('add-dir'), path.join(state, 'after-paste'));
  const r = await post('/api/chats/ck-input/input', { text: 'hello', queue: true });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'panel open');
  assert.equal(sentKeys(events).includes('Enter'), false);
});

test('a dialog that follows a command is never returned as a panel', async t => {
  const { state, post } = await fixture(t);
  fs.copyFileSync(panelFixture('cost-closed'), path.join(state, 'pane'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'dialogs', 'bash-v2.1.341.txt'), path.join(state, 'after-enter'));
  fs.writeFileSync(path.join(state, 'after-enter-session'), JSON.stringify({ sessionId: 'ck-input', chatName: 'ck-input', state: 'needs_you', lastActivityAt: Date.now() }));
  const r = await post('/api/chats/ck-input/input', { text: '/ship' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).panel, undefined);
});

test('Close looks again inside the terminal lane: a key ahead of it that closed the panel means no Escape', async t => {
  const { state, post, events } = await fixture(t);
  fs.copyFileSync(panelFixture('cost'), path.join(state, 'pane'));
  fs.copyFileSync(panelFixture('cost-closed'), path.join(state, 'after-q'));
  const term = post('/api/chats/ck-input/term', { t: 'text', v: 'q' });
  await new Promise(resolve => setTimeout(resolve, 100));
  const close = await post('/api/chats/ck-input/panel', {});
  assert.equal((await term).status, 200);
  assert.equal(close.status, 409);
  assert.equal((await close.json()).error, 'no panel');
  assert.equal(sentKeys(events).includes('Escape'), false);
});

test('a "/name" line is never queued, known or not; a real path still queues; queued pastes keep the draft refusal', async t => {
  const { state, post, events } = await fixture(t);
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running' }));
  for (const text of ['/co', '/tmp notes for later', '/compact']) {
    const r = await post('/api/chats/ck-input/input', { text, queue: true });
    assert.equal(r.status, 409, text);
    assert.deepEqual(await r.json(), { error: 'busy', state: 'running', detail: 'command' }, text);
  }
  assert.equal(events().some(e => ['load-buffer', 'paste-buffer', 'send-keys'].includes(e.args[0])), false);
  for (const text of ['/Users/x/a.png hello', '/w/a.png']) {
    const r = await post('/api/chats/ck-input/input', { text, queue: true });
    assert.equal(r.status, 200, text);
    assert.deepEqual(await r.json(), { ok: true });
  }
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'idle' }));
  fs.writeFileSync(path.join(state, 'pane'), '──────\n❯ Alex unsent draft\n──────\n? for shortcuts');
  fs.rmSync(path.join(state, 'tmux.jsonl'), { force: true });
  const r = await post('/api/chats/ck-input/input', { text: '/tmp notes', mode: 'paste', queue: true });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'draft present');
  assert.equal(events().some(e => ['load-buffer', 'paste-buffer', 'send-keys'].includes(e.args[0])), false);
});

test('Close never answers a permission prompt, even with an idle hook; two Closes send one Escape', async t => {
  const { state, post, events } = await fixture(t);
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'dialogs', 'bash-v2.1.341.txt'), path.join(state, 'pane'));
  assert.equal((await post('/api/chats/ck-input/panel', {})).status, 409);
  assert.equal(sentKeys(events).includes('Escape'), false, 'a permission prompt is not a panel');
  fs.copyFileSync(panelFixture('cost'), path.join(state, 'pane'));
  fs.copyFileSync(panelFixture('cost-closed'), path.join(state, 'after-escape'));
  const [a, b] = await Promise.all([post('/api/chats/ck-input/panel', {}), post('/api/chats/ck-input/panel', {})]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.deepEqual(sentKeys(events).filter(key => key === 'Escape'), ['Escape']);
});

test('a local command leaves a chat with no turn yet ready for its first message', async t => {
  const { state, post } = await fixture(t);
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-input', provider: 'claude' }]));
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ sessionId: 'ck-input', chatName: 'ck-input', state: 'running', startedAt: Date.now() - 5000, lastActivityAt: Date.now() }));
  assert.equal((await post('/api/chats/ck-input/input', { text: '/context' })).status, 200);
  const chat = JSON.parse(fs.readFileSync(path.join(state, 'chats.json'), 'utf8')).find(c => c.name === 'ck-input');
  assert.equal(chat.firstPromptSentAt, undefined);
  assert.equal(chat.lastSubmitAt, undefined);
  assert.equal((await post('/api/chats/ck-input/input', { text: 'hello' })).status, 200, 'still unprompted: the first message goes');
});

test('default-mode text is classified as delivered: "/model\\nsonnet" is the command "/model sonnet"', async t => {
  const { state, post, events } = await fixture(t);
  const r = await post('/api/chats/ck-input/input', { text: '/model\nsonnet' });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).queued, false);
  assert.equal(events().find(e => e.args[0] === 'load-buffer').text, '/model sonnet');
  assert.deepEqual(sentKeys(events), ['paste', 'Escape', 'Enter']);
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running' }));
  const busy = await post('/api/chats/ck-input/input', { text: '/model\nsonnet', queue: true });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).detail, 'command');
  const paste = await post('/api/chats/ck-input/input', { text: '/compact\nkeep the plan', mode: 'paste', queue: true });
  assert.equal(paste.status, 200, 'a genuine multi-line paste stays a paste');
});

test('the panel route is UI only: a bearer gets 403, other methods 405, the UI gets the redacted text', async t => {
  const { state, request } = await fixture(t);
  fs.copyFileSync(panelFixture('config'), path.join(state, 'pane'));
  const ui = await (await request('/api/chats/ck-input/panel')).json();
  assert.match(ui.panel.text, /Use custom API key: \[redacted\]|Use custom API key:/);
  assert.doesNotMatch(ui.panel.text, /sk-ant-dummy/);
  assert.equal((await request('/api/chats/ck-input/panel', { headers: { authorization: 'Bearer x' } })).status, 403);
  assert.equal((await request('/api/chats/ck-input/panel', { method: 'DELETE' })).status, 405);
});

test('one panel rule for queued sends and the panel route: a fresh chat and a just-resumed chat count', async t => {
  const { state, post, events, request } = await fixture(t);
  const write = (chat, session) => {
    fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-input', provider: 'claude', ...chat }]));
    fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ sessionId: 'ck-input', chatName: 'ck-input', lastActivityAt: Date.now(), ...session }));
  };
  write({}, { state: 'running', startedAt: Date.now() - 5000 });
  fs.copyFileSync(panelFixture('add-dir'), path.join(state, 'pane'));
  const queued = await post('/api/chats/ck-input/input', { text: 'hello', queue: true });
  assert.equal(queued.status, 409);
  assert.equal((await queued.json()).error, 'panel open');
  assert.equal(events().some(e => ['load-buffer', 'paste-buffer', 'send-keys'].includes(e.args[0])), false, 'nothing reaches the panel');
  const resumedAt = Date.now() - 10000;
  write({ resumedAt, firstPromptSentAt: resumedAt - 60000 }, { state: 'running', startedAt: resumedAt, promptCount: 5, lastPrompt: 'earlier', lastPromptAt: resumedAt - 60000, lastTool: 'Bash' });
  fs.copyFileSync(panelFixture('model'), path.join(state, 'pane'));
  assert.match((await (await request('/api/chats/ck-input/panel')).json()).panel?.hint || '', /esc to cancel/, 'a panel right after resume');
  write({ resumedAt }, { state: 'running', startedAt: resumedAt, lastPromptAt: Date.now() - 1000, lastPrompt: 'now' });
  assert.equal((await (await request('/api/chats/ck-input/panel')).json()).panel, null, 'a turn of this launch is running: not a panel');
});

test('the commands route is UI only', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/api/chats/ck-input/commands')).status, 200);
  assert.equal((await request('/api/chats/ck-input/commands', { headers: { authorization: 'Bearer x' } })).status, 403);
  assert.equal((await request('/api/chats/ck-input/commands', { method: 'POST' })).status, 405);
});

test('a local command keeps an undelivered first message and its recovery card', async t => {
  const { state, post } = await fixture(t);
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-input', provider: 'claude', pendingPrompt: 'the first message', promptUndelivered: true }]));
  assert.equal((await post('/api/chats/ck-input/input', { text: '/context' })).status, 200);
  const chat = JSON.parse(fs.readFileSync(path.join(state, 'chats.json'), 'utf8')).find(c => c.name === 'ck-input');
  assert.equal(chat.pendingPrompt, 'the first message');
  assert.equal(chat.promptUndelivered, true);
});

test('control characters are dropped before a line is classified, as they are on delivery', async t => {
  const { state, post } = await fixture(t);
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running' }));
  const r = await post('/api/chats/ck-input/input', { text: '\u0007/compact', queue: true });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).detail, 'command');
});

test('a startup question is never a panel: no card, no Close, no Escape', async t => {
  const { state, post, events, request } = await fixture(t);
  // Hook state that would otherwise read as a fresh chat; no session id yet, as before a real SessionStart.
  fs.writeFileSync(path.join(state, 'chats.json'), JSON.stringify([{ name: 'ck-input', provider: 'claude', createdAt: Date.now() - 10000, startupQuestion: Date.now() }]));
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running', startedAt: Date.now() - 5000 }));
  const trust = path.join(__dirname, 'fixtures', 'dialogs', 'trust-v2.1.341.txt');
  assert.ok(require('../pane-segments.js').claudePanel(fs.readFileSync(trust, 'utf8')), 'the trust dialog has the panel grammar');
  fs.copyFileSync(trust, path.join(state, 'pane'));
  assert.equal((await (await request('/api/chats/ck-input/panel')).json()).panel, null);
  assert.equal((await post('/api/chats/ck-input/panel', {})).status, 409);
  assert.ok(JSON.parse(fs.readFileSync(path.join(state, 'chats.json'), 'utf8'))[0].startupQuestion, 'still at its startup question');
  assert.equal(sentKeys(events).includes('Escape'), false);
});

test('a paste is classified after its control bytes go: "/com\\rpact" is the command /compact', async t => {
  const { state, post } = await fixture(t);
  fs.writeFileSync(path.join(state, 'sessions', 'ck-input.json'), JSON.stringify({ chatName: 'ck-input', state: 'running' }));
  const r = await post('/api/chats/ck-input/input', { text: '/com\rpact', mode: 'paste', queue: true });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).detail, 'command');
});
