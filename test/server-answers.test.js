'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { isDeepStrictEqual } = require('node:util');
const { parseAskFrame, screenQuestions } = require('../screen-menu');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const action = source.slice(source.indexOf('const answeringChats = new Set();'),
  source.indexOf('// Enter on a pending permission dialog would pick its default "Yes"'));
const dir = path.join(__dirname, 'fixtures/ask-multi');
const frame = name => fs.readFileSync(path.join(dir, name + '.txt'), 'utf8');
const tool = JSON.parse(fs.readFileSync(path.join(dir, 'tool-inputs.json'), 'utf8')).ask;
// The recorded run: each expected send moves the real dialog to the next captured frame.
const RUN = [
  [{ t: 'key', v: '2' }, 'ask-01-after-q1-key2'], [{ t: 'key', v: '1' }, 'ask-02-after-q2-key1'],
  [{ t: 'key', v: '3' }, 'ask-03-after-q2-key3'], [{ t: 'key', v: 'Tab' }, 'ask-04-after-q2-tab'],
  [{ t: 'key', v: '3' }, 'ask-05-after-q3-key3'], [{ t: 'text', v: 'Gamma zeta' }, 'ask-06-after-q3-text'],
  [{ t: 'key', v: 'Enter' }, 'ask-07-after-q3-enter'], [{ t: 'key', v: '1' }, 'ask-08-after-submit'],
];
const ANSWERS = [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1', '3'] }, { index: 2, text: 'Gamma zeta' }];

function harness({ stuckAt = -1, auditFails = false, keyCost = 0 } = {}) {
  let clock = 1000, at = 0, lane = Promise.resolve();
  const sends = [], audits = [], context = { session: { sessionId: 's', state: 'needs_you', needsYou: { at: 5 } } };
  const pane = () => frame(at === 0 ? 'ask-00-initial' : RUN[at - 1][1]);
  const pendingFor = () => {
    const pending = Object.defineProperties({ kind: 'choice', options: [] }, {
      provider: { value: 'claude' }, evidenceStable: { value: true }, approvalScope: { value: ['s', 5] },
      askTool: { value: tool }, askFrame: { value: parseAskFrame(pane()) }, screenBindingContext: { value: structuredClone(context) } });
    return Object.assign(pending, screenQuestions(pending, { state: 'needs_you' }));
  };
  const sandbox = vm.createContext({
    require: createRequire(path.join(__dirname, '../server.js')),
    controlledChat: () => ({ provider: 'claude' }), pendingFor,
    actionResult: (status, body) => ({ status, body }),
    Date: { now: () => clock }, setTimeout: (fn, ms) => { clock += ms; setImmediate(fn); },
    answeredMenus: new Map(), _pendingCache: new Map(), _sessionsCache: {},
    sameBindingContext: isDeepStrictEqual, bindingContext: () => context,
    auditLog: { append: row => { audits.push(row); return auditFails ? Promise.reject(new Error('disk')) : Promise.resolve(); } },
    chatsMod: {
      loadChatsStrict: () => [{ name: 'ck-test', closed: false }], isAlive: () => true,
      screenAsync: async () => pane(),
      // As in chats.js: the deadline is checked when this key's turn comes, right before tmux.
      withTermLane: (_name, fn) => (lane = lane.then(() => fn((spec, opts = {}) => h.send(spec, opts)))),
      sendTermKeyAsync: async (_name, spec, { deadline }) => {
        if (deadline != null && !(clock <= deadline)) throw Object.assign(new Error('request expired'), { expired: true });
        sends.push(spec); clock += keyCost;
        if (at < RUN.length && at !== stuckAt && isDeepStrictEqual(RUN[at][0], spec)) at++;
      },
    },
  });
  vm.runInContext(action, sandbox);
  const h = { sandbox, sends, audits, hash: () => pendingFor().questionsHash, clock: () => clock,
    send: (spec, opts) => sandbox.chatsMod.sendTermKeyAsync('ck-test', spec, opts),
    // A /term key already queued on the chat's lane before /answers arrives.
    queueKey: spec => { lane = lane.then(() => new Promise(r => setImmediate(r))).then(() => { sends.push({ queued: spec }); if (at === 0 && spec.v === '2') at = 1; }); } };
  return h;
}
// Results are built in the vm realm; compare them as plain JSON.
const post = async (h, body, actor = { scope: 'ui' }) => JSON.parse(JSON.stringify(await h.sandbox.chatAnswersAction('ck-test', body, actor)));

test('answers_replays_protocol_in_order', async () => {
  const h = harness();
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(result, { status: 200, body: { ok: true } });
  assert.deepEqual(h.sends, RUN.map(([send]) => send), 'exact PROTOCOL.md sequence, submit last');
  assert.deepEqual(h.audits.map(row => [row.kind, row.status]), [['answers-intent', 'pending'], ['answers', 200]]);
});

test('answers_free_text_sent_literally', async () => {
  const h = harness();
  await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(h.sends.filter(send => send.t === 'text'), [{ t: 'text', v: 'Gamma zeta' }], 'one literal send, never key names');
});

test('answers_refuses_changed_hash', async () => {
  const h = harness();
  const result = await post(h, { questionsHash: 'f'.repeat(16), answers: ANSWERS });
  assert.deepEqual(result, { status: 409, body: { error: 'prompt changed' } });
  assert.deepEqual(h.sends, []);
});

test('answers_duplicate_sends_once', async () => {
  const h = harness();
  const body = { questionsHash: h.hash(), answers: ANSWERS };
  const results = await Promise.all([post(h, body), post(h, body)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(results.find(r => r.status === 409).body.error, 'already answered');
  assert.deepEqual(h.sends, RUN.map(([send]) => send), 'one replay reached the pane');
  assert.equal((await post(h, body)).body.error, 'already answered', 'a late retry is refused too');
});

test('answers_stops_at_deadline_mid_sequence', async () => {
  const h = harness({ keyCost: 1000 });
  const deadline = h.clock() + 2500;
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS }, { scope: 'ui', deadline });
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { error: 'request expired', partial: true });
  assert.ok(h.sends.length > 0 && h.sends.length < RUN.length, `stopped after ${h.sends.length} keys`);
  assert.equal(h.audits.at(-1).sent, h.sends.length);
});

test('answers_stops_when_frame_does_not_advance', async () => {
  const h = harness({ stuckAt: 2 });
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(result, { status: 409, body: { error: 'prompt changed', partial: true } });
  assert.deepEqual(h.sends, RUN.slice(0, 3).map(([send]) => send), 'nothing after the key that did not land');
});

test('answers_rejects_incomplete_or_foreign_keys', async () => {
  const h = harness();
  for (const answers of [ANSWERS.slice(1), [{ index: 0, keys: ['9'] }, ...ANSWERS.slice(1)], [ANSWERS[0], { index: 1, text: 'x' }, ANSWERS[2]], undefined]) {
    assert.deepEqual(await post(h, { questionsHash: h.hash(), answers }), { status: 400, body: { error: 'bad answers' } });
  }
  assert.deepEqual(h.sends, []);
  assert.deepEqual(h.audits, [], 'refused before the intent audit');
});

test('answers_peer_scope_403 and answers_hermes_403', async () => {
  const h = harness();
  for (const actor of [{ scope: 'peer', id: 'mini' }, { scope: 'hermes', id: 'h' }, { scope: 'mcp' }]) {
    assert.equal((await post(h, { questionsHash: h.hash(), answers: ANSWERS }, actor)).status, 403);
  }
  assert.deepEqual(h.sends, []);
  const start = source.indexOf("      if (req.method === 'POST' && name && action === 'answers') {");
  const route = source.slice(start, source.indexOf("      if (req.method === 'POST' && name && action === 'keys') {", start));
  for (const [isPeer, headers] of [[true, {}], [false, { authorization: 'Bearer x' }]]) {
    const replies = [];
    const sandbox = vm.createContext({ req: { method: 'POST', headers }, res: {}, name: 'ck-test', action: 'answers', isPeer,
      json: (status, body) => replies.push(JSON.parse(JSON.stringify([status, body]))), readBody: () => assert.fail('body must not be read') });
    vm.runInContext(`(() => {${route}})()`, sandbox);
    assert.deepEqual(replies, [[403, { error: 'human UI actor required' }]]);
  }
  assert.doesNotMatch(source.slice(source.indexOf('const PEER_ROUTES = ['), source.indexOf('const peerLimit')), /answers/);
});

test('answers_audit_failure_sends_nothing', async () => {
  const h = harness({ auditFails: true });
  assert.deepEqual(await post(h, { questionsHash: h.hash(), answers: ANSWERS }), { status: 503, body: { error: 'audit unavailable' } });
  assert.deepEqual(h.sends, []);
});

test('a refusal before the first key leaves a retry possible and closes the audit', async () => {
  const h = harness({ stuckAt: 0 });
  h.sandbox.pendingFor = (() => { let n = 0; const real = h.sandbox.pendingFor; return (...a) => (++n === 2 ? (() => { throw new Error('pane unavailable'); })() : real(...a)); })();
  const first = await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(first, { status: 409, body: { error: 'prompt changed' } });
  assert.deepEqual(h.sends, []);
  assert.deepEqual(h.audits.map(r => [r.kind, r.status]), [['answers-intent', 'pending'], ['answers', 409]]);
  assert.notEqual((await post(h, { questionsHash: h.hash(), answers: ANSWERS })).body.error, 'already answered');
});
test('menu-key and approve wait while a replay is in flight', () => {
  for (const name of ['async function chatMenuKeyAction(', 'function chatApproveAction(name'])  {
    const body = source.slice(source.indexOf(name), source.indexOf('\n}\n', source.indexOf(name)));
    assert.match(body, /if \(answeringChats\.has\(name\)\) return actionResult\(409, \{ error: 'already answered' \}\);\n    chatsMod\.sendKey/, name);
  }
});

test('a binding read that throws before submit stops with partial and an awaited closing audit', async () => {
  const h = harness();
  let reads = 0;
  h.sandbox.bindingContext = () => { if (++reads > 1) throw new Error('session file unreadable'); return { session: { sessionId: 's', state: 'needs_you', needsYou: { at: 5 } } }; };
  h.sandbox.sameBindingContext = () => true;
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(result, { status: 409, body: { error: 'prompt changed', partial: true } });
  assert.equal(h.sends.length, RUN.length - 1, 'the submit key never went out');
  assert.deepEqual(h.audits.at(-1).kind, 'answers');
  assert.equal(h.audits.at(-1).status, 409);
});
test('the refusal audit is awaited, not fire-and-forget', () => {
  const body = source.slice(source.indexOf('async function chatAnswersAction('), source.indexOf('// Enter on a pending permission dialog'));
  assert.doesNotMatch(body, /\.catch\(\(\) => \{\}\)/);
});

test('a stop at the deadline while waiting for a frame reads as request expired', async () => {
  const h = harness({ stuckAt: 0 });
  const deadline = h.clock() + 250;
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS }, { scope: 'ui', deadline });
  assert.deepEqual(result, { status: 409, body: { error: 'request expired', partial: true } });
});
test('keys and term whose body arrives after a replay started are refused and send nothing', () => {
  for (const action of ['keys', 'term']) {
    const start = source.indexOf(`      if (req.method === 'POST' && name && action === '${action}') {`);
    const route = source.slice(start, source.indexOf("\n      if (req.method === 'POST' && name && action === '", start + 10));
    const replies = [], sends = [], answeringChats = new Set();
    let finishBody;
    const sandbox = vm.createContext({ req: { method: 'POST', headers: {} }, name: 'ck-test', action, deadline: null, answeringChats,
      json: (status, body) => replies.push(JSON.parse(JSON.stringify([status, body]))), readBody: (_req, cb) => { finishBody = cb; },
      assertLive: () => true, authScope: () => 'ui', inputCheck: () => null, _pendingCache: new Map(),
      chatsMod: { sendKey: (...a) => sends.push(a), sendTermKeyAsync: (...a) => { sends.push(a); return Promise.resolve(); } } });
    vm.runInContext(`(() => {${route}})()`, sandbox);
    answeringChats.add('ck-test'); // the replay starts while this body is still arriving
    finishBody({ key: '1', t: 'key', v: 'Enter', force: true });
    assert.deepEqual(replies, [[409, { error: 'answers in progress' }]], action);
    assert.deepEqual(sends, [], action);
  }
  for (const name of ['async function chatInputAction(', 'function sendWrap(']) {
    const body = source.slice(source.indexOf(name), source.indexOf('\n}\n', source.indexOf(name)));
    assert.match(body, /const live = \(\) => \{ refuseWhileAnswering\(name\);/, name + ' rechecks right before the paste and Enter');
  }
});
test('a duplicate /answers is refused before any capture', async () => {
  const h = harness();
  let captures = 0;
  const real = h.sandbox.pendingFor;
  const body = { questionsHash: h.hash(), answers: ANSWERS };
  assert.equal((await post(h, body)).status, 200);
  h.sandbox.pendingFor = (...a) => { captures++; return real(...a); };
  assert.equal((await post(h, body)).body.error, 'already answered');
  assert.equal(captures, 0);
});

test('a /term key queued before /answers lands before the final check, which then refuses', async () => {
  const h = harness();
  const body = { questionsHash: h.hash(), answers: ANSWERS };
  h.queueKey({ t: 'key', v: '2' });
  const result = await post(h, body);
  assert.deepEqual(result, { status: 409, body: { error: 'prompt changed' } });
  assert.deepEqual(h.sends, [{ queued: { t: 'key', v: '2' } }], 'the replay sent nothing after the queued key moved the dialog');
});
test('two racing /answers write one intent, and every intent gets its closing row', async () => {
  const h = harness();
  const body = { questionsHash: h.hash(), answers: ANSWERS };
  await Promise.all([post(h, body), post(h, body)]);
  const intents = h.audits.filter(r => r.kind === 'answers-intent').length, closes = h.audits.filter(r => r.kind === 'answers').length;
  assert.equal(intents, 1);
  assert.equal(closes, intents);
});
test('an expired tap is refused before any capture or audit', async () => {
  const h = harness();
  let captures = 0;
  const real = h.sandbox.pendingFor;
  h.sandbox.pendingFor = (...a) => { captures++; return real(...a); };
  const result = await post(h, { questionsHash: 'a'.repeat(16), answers: ANSWERS }, { scope: 'ui', deadline: h.clock() - 1 });
  assert.deepEqual(result, { status: 409, body: { error: 'request expired' } });
  assert.equal(captures, 0);
  assert.deepEqual(h.audits, []);
});

test('a terminal lane that fails still writes the closing audit', async () => {
  const h = harness();
  h.sandbox.chatsMod.withTermLane = () => Promise.reject(new Error('lane broke'));
  const result = await post(h, { questionsHash: h.hash(), answers: ANSWERS });
  assert.deepEqual(result, { status: 409, body: { error: 'prompt changed' } });
  assert.deepEqual(h.audits.map(r => [r.kind, r.status]), [['answers-intent', 'pending'], ['answers', 409]]);
});
