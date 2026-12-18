'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createTelegramApprovals } = require('../telegram-approvals');
const { totp } = require('../telegram-totp');
const { parsePrompt, promptId } = require('../prompt-reader');

function questionPending() {
  const pane = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/ask-single-v2.1.304.txt'), 'utf8');
  const pending = parsePrompt(pane, { continuations: true });
  Object.defineProperties(pending, {
    provider: { value: 'claude' }, approvalScope: { value: ['session-question', 1234] },
    screenToolUse: { value: { id: 'question-1', name: 'AskUserQuestion', evidenceSource: 'hook' } },
  });
  // The approver bot uses the normal UI binding, never a Hermes question ID.
  pending.promptId = promptId(pending, { scope: 'ui' });
  return pending;
}

test('AskUserQuestion remains unbound and creates no approver-bot answer buttons locally or on peers', async t => {
  const f = await fixture(t);
  const pending = questionPending();
  assert.equal(pending.singleQuestionDialog, true);
  assert.equal(pending.promptId, null);
  assert.ok(pending.options.length > 0);
  f.setPending({ provider: 'claude', pending });
  for (const host of ['mini', 'laptop']) {
    await f.bot.sendPending({ host, kind: 'chat', chat: 'ck-question', promptId: 'stale-permission-id' });
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.bot.state.tokens, {});
  assert.deepEqual(f.actions, []);
});

test('an existing approver-bot permission button cannot answer a replacement question', async t => {
  const f = await fixture(t);
  const ref = { host: 'laptop', kind: 'chat', chat: 'ck-question' };
  f.setPending({ pending: { kind: 'permission', promptId: 'permission-id', options: [{ key: '1', label: 'Yes' }] } });
  await f.bot.sendPending(ref);
  const tap = f.tap();
  f.bot.state.lastVerifiedAt = f.deps.now();
  f.setPending({ provider: 'claude', pending: questionPending() });
  await f.bot.handleUpdate(tap);
  assert.deepEqual(f.actions, []);
  assert.equal(f.calls.filter(call => call.method === 'sendMessage').length, 1);
  assert.ok(f.calls.some(call => call.method === 'answerCallbackQuery' && call.body.text === 'Changed — not applied'));
  assert.deepEqual(f.calls.findLast(call => call.method === 'editMessageText').body.reply_markup.inline_keyboard, []);
});

test('unbound prompts never create buttons or invalid persisted references', async t => {
  const f = await fixture(t);
  for (const promptId of [null, undefined, '']) {
    f.setPending({ pending: { promptId, options: [{ key: '1', label: 'Yes' }] } });
    await f.bot.sendPending({ host: 'mini', kind: 'chat', chat: 'ck-demo' });
  }
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.bot.state.tokens, {});
  f.restart(); assert.equal(f.bot.enabled, true);
});

test('offline peer reconciliation does not block local outcome edits', async t => {
  const f = await fixture(t);
  await f.bot.sendPending({ ...f.ref, host: 'laptop' });
  await f.bot.sendPending(f.ref);
  f.deps.getPending = async ref => {
    if (ref.host === 'laptop') throw new Error('offline');
    return { status: 'approved' };
  };
  f.restart();
  await f.bot.reconcile();
  assert.equal(f.calls.filter(row => row.method === 'editMessageText').length, 1);
  assert.equal(f.bot.state.messages['mini:approval:a'].finished, true);
  assert.equal(f.bot.state.messages['laptop:approval:a'].finished, undefined);
});

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-telegram-'));
  const botToken = '123456:FAKE_telegram_TOKEN';
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const botTokenFile = path.join(dir, 'bot'); const totpSecretFile = path.join(dir, 'totp');
  fs.writeFileSync(botTokenFile, botToken, { mode: 0o600 }); fs.writeFileSync(totpSecretFile, secret, { mode: 0o600 });
  const calls = [], logs = [], actions = []; let updates = []; let id = 100;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const method = req.url.split('/').pop(), body = JSON.parse(raw);
    calls.push({ method, body });
    if (method === 'getUpdates') { await new Promise(resolve => setTimeout(resolve, 15)); const result = updates; updates = []; res.end(JSON.stringify({ ok: true, result })); }
    else res.end(JSON.stringify({ ok: true, result: { message_id: body.message_id || ++id } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let clock = 1750000000000, pending = { status: 'pending' };
  const deps = { config: { enabled: true, botTokenFile, totpSecretFile, userId: 7, chatId: 7 }, hostId: 'mini', stateDir: dir, baseUrl: `http://127.0.0.1:${server.address().port}`, now: () => clock, logger: line => logs.push(line), getPending: async () => pending, compose: async (ref, data) => ({ text: 'Review request', options: data.pending?.options, url: 'https://cockpit.example/m#approval-a' }), act: async (ref, actor) => { actions.push({ ref, actor }); } };
  let bot = createTelegramApprovals(deps);
  t.after(async () => { await bot.stop(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); assert(!logs.join('\n').includes(botToken)); assert(!logs.join('\n').includes(secret)); });
  const ref = { host: 'mini', kind: 'approval', approvalId: 'a' };
  function tap(token, overrides = {}) { const sent = calls.findLast(call => call.method === 'sendMessage' && call.body.reply_markup?.inline_keyboard); return { callback_query: { id: 'callback-id', from: { id: 7 }, message: { message_id: 101, chat: { id: 7, type: 'private' } }, data: token || sent.body.reply_markup.inline_keyboard[0][0].callback_data, ...overrides } }; }
  return { get bot() { return bot; }, deps, calls, logs, actions, ref, tap, secret, dir, setPending: value => pending = value, advance: value => clock += value, code: () => totp(secret, { time: clock }), codeMessage: code => ({ message: { from: { id: 7 }, chat: { id: 7, type: 'private' }, text: code, message_id: 500 } }), restart: () => { bot = createTelegramApprovals(deps); }, queue: value => updates = value };
}

test('filters sender/chat, parks action, deletes wrong and correct codes, resumes only once', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref);
  const tap = f.tap(); assert.match(tap.callback_query.data, /^[A-Za-z0-9_-]{22}$/);
  await f.bot.handleUpdate(f.tap(null, { from: { id: 8 } }));
  await f.bot.handleUpdate(f.tap(null, { message: { message_id: 101, chat: { id: 8, type: 'private' } } }));
  assert.equal(f.calls.length, 1);
  await f.bot.handleUpdate(tap); assert.equal(f.actions.length, 0);
  assert.equal(f.calls.findLast(x => x.method === 'sendMessage').body.reply_markup.force_reply, true);
  await f.bot.handleUpdate(f.codeMessage('bad'));
  await f.bot.handleUpdate(f.codeMessage(f.code()));
  assert.equal(f.calls.filter(x => x.method === 'deleteMessage').length, 2);
  assert.equal(f.actions.length, 1); assert.equal(f.actions[0].actor.auditBasis, 'telegram_totp');
  assert.match(f.calls.findLast(x => x.method === 'editMessageText').body.text, /Open in Cockpit: https:\/\/cockpit.example\/m#approval-a/);
  await f.bot.handleUpdate(tap); assert.equal(f.actions.length, 1);
  assert.match(f.calls.at(-1).body.text, /Expired/);
});

test('freshness prevents approval after decision elsewhere and reconciliation edits', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); f.bot.state.lastVerifiedAt = f.deps.now();
  f.setPending({ status: 'approved' }); await f.bot.handleUpdate(f.tap());
  assert.equal(f.actions.length, 0); assert(f.calls.some(x => x.method === 'editMessageText' && x.body.text.includes('Changed')));
  await f.bot.handleEvent({ type: 'approval.decided', ...f.ref });
  assert.deepEqual(f.calls.at(-1).body.reply_markup.inline_keyboard, []);
});

test('persistent options omitted, fresh prompt bound, changed option cannot act', async t => {
  const f = await fixture(t); const ref = { kind: 'chat', host: 'laptop', chat: 'ck-test', promptId: 'old-event-id' };
  f.setPending({ pending: { promptId: 'current', options: [{ key: 'yes', label: 'Yes' }, { key: 'always', label: 'Always allow' }] } });
  await f.bot.sendPending(ref); const keyboard = f.calls[0].body.reply_markup.inline_keyboard;
  assert.equal(keyboard.length, 2); assert.equal(f.bot.state.tokens[keyboard[0][0].callback_data].promptId, 'current');
  f.bot.state.lastVerifiedAt = f.deps.now(); f.setPending({ pending: { promptId: 'current', options: [{ key: 'no', label: 'No' }] } });
  await f.bot.handleUpdate(f.tap()); assert.equal(f.actions.length, 0);
});

test('expiry, reauth timeout, lockout, and restart persistence', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); const tap = f.tap();
  await f.bot.handleUpdate(tap);
  for (let i = 0; i < 5; i++) await f.bot.handleUpdate(f.codeMessage('bad'));
  assert(f.bot.state.lockedUntil > f.deps.now());
  f.restart(); assert(f.bot.state.lockedUntil > f.deps.now());
  await f.bot.handleUpdate(f.codeMessage(f.code())); assert.equal(f.actions.length, 0);
  f.advance(86400000); await f.bot.handleUpdate(tap); assert.match(f.calls.at(-1).body.text, /Expired/);
  assert.equal(fs.statSync(path.join(f.dir, 'telegram-approvals-state.json')).mode & 0o777, 0o600);
});

test('poll offset persists across restart and dedupes messages', async t => {
  const f = await fixture(t); f.queue([{ update_id: 42, message: { from: { id: 8 }, chat: { id: 8, type: 'private' } } }]);
  f.bot.start();
  for (let i = 0; i < 100 && f.bot.state.offset !== 43; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await f.bot.stop(); assert.equal(f.bot.state.offset, 43); f.restart(); assert.equal(f.bot.state.offset, 43);
  await f.bot.sendPending(f.ref); await f.bot.sendPending(f.ref);
  assert.equal(f.calls.filter(x => x.method === 'sendMessage').length, 1);
});

test('disabled, invalid config and laptop stay off without HTTP', async t => {
  const f = await fixture(t);
  for (const overrides of [{ config: { enabled: false } }, { hostId: 'laptop' }, { config: { ...f.deps.config, userId: '7' } }, { baseUrl: 'http://example.com' }]) {
    const bot = createTelegramApprovals({ ...f.deps, ...overrides }); assert.equal(bot.enabled, false); bot.start(); await bot.stop();
  }
  assert.equal(f.calls.length, 0);
});

test('unused callbacks expire after 24 hours and parked codes expire after five minutes', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); const tap = f.tap();
  f.advance(86400000); await f.bot.handleUpdate(tap);
  assert.match(f.calls.at(-1).body.text, /Expired/); assert.equal(f.bot.state.parked, null);
  await f.bot.sendPending({ ...f.ref, approvalId: 'b' });
  const token = Object.keys(f.bot.state.tokens).at(-2);
  const msg = Object.values(f.bot.state.messages).at(-1);
  await f.bot.handleUpdate(f.tap(token, { message: { message_id: msg.messageId, chat: { id: 7, type: 'private' } } }));
  assert(f.bot.state.parked); f.advance(300001);
  await f.bot.handleUpdate(f.codeMessage(f.code()));
  assert.equal(f.bot.state.parked, null); assert.equal(f.actions.length, 0); assert.equal(f.calls.at(-1).method, 'deleteMessage');
});

test('prompt disappearance reconciliation removes keyboard and changed prompt does not resume', async t => {
  const f = await fixture(t); const ref = { host: 'mini', kind: 'chat', chat: 'ck-test', promptId: 'first' };
  f.setPending({ pending: { promptId: 'first', options: [{ key: 'yes', label: 'Yes' }] } });
  await f.bot.sendPending(ref); await f.bot.handleUpdate(f.tap());
  f.setPending({ pending: { promptId: 'second', options: [{ key: 'yes', label: 'Yes' }] } });
  await f.bot.handleUpdate(f.codeMessage(f.code())); assert.equal(f.actions.length, 0);
  assert(f.calls.some(x => x.method === 'editMessageText' && x.body.text.includes('Changed')));
  await f.bot.sendPending(ref); f.setPending({ pending: null }); await f.bot.reconcile();
  assert.deepEqual(f.calls.at(-1).body.reply_markup.inline_keyboard, []);
});

test('invalid credential permissions and corrupt state disable with safe coded logs', async t => {
  const f = await fixture(t);
  fs.chmodSync(f.deps.config.botTokenFile, 0o644); f.restart(); assert.equal(f.bot.enabled, false);
  fs.chmodSync(f.deps.config.botTokenFile, 0o600);
  fs.writeFileSync(path.join(f.dir, 'telegram-approvals-state.json'), '{bad', { mode: 0o600 });
  f.restart(); assert.equal(f.bot.enabled, false); assert.match(f.logs.at(-1), /invalid_state_file/);
});


test('credential and recipient rotation clear authorization, callbacks and offsets', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); await f.bot.handleUpdate(f.tap());
  await f.bot.handleUpdate(f.codeMessage(f.code())); assert(f.bot.state.lastVerifiedAt);
  const file = path.join(f.dir, 'telegram-approvals-state.json'); const original = fs.readFileSync(file);
  for (const mutation of [() => { f.deps.config.userId = 8; }, () => { f.deps.config.chatId = 9; }, () => { fs.writeFileSync(f.deps.config.botTokenFile, '123:rotated_fake_token'); }, () => { fs.writeFileSync(f.deps.config.totpSecretFile, 'MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U'); }]) {
    f.deps.config.userId = 7; f.deps.config.chatId = 7;
    fs.writeFileSync(f.deps.config.botTokenFile, '123456:FAKE_telegram_TOKEN'); fs.writeFileSync(f.deps.config.totpSecretFile, f.secret);
    fs.writeFileSync(file, original); mutation(); f.restart();
    assert.equal(f.bot.enabled, true); assert.equal(f.bot.state.lastVerifiedAt, 0);
    assert.deepEqual(f.bot.state.tokens, {}); assert.equal(f.bot.state.parked, null); assert.equal(f.bot.state.offset, 0);
  }
});

test('malformed state fields and malformed API origin fail closed', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref);
  const file = path.join(f.dir, 'telegram-approvals-state.json'); const valid = JSON.parse(fs.readFileSync(file));
  for (const patch of [{ lastVerifiedAt: '9999999999999' }, { lockedUntil: -1 }, { failedAttempts: 6 }, { lastUsedStep: 'wrong' }, { tokens: [] }, { messages: [] }, { parked: { token: 'x', expiresAt: 'tomorrow' } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...valid, ...patch })); f.restart(); assert.equal(f.bot.enabled, false);
  }
  assert.equal(createTelegramApprovals({ ...f.deps, baseUrl: 'not a url' }).enabled, false);
});

test('future verification time requires reauthentication', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref);
  f.bot.state.lastVerifiedAt = f.deps.now() + 1000;
  await f.bot.handleUpdate(f.tap()); assert.equal(f.actions.length, 0); assert(f.bot.state.parked);
});

test('lockout and expired reauth parks leave buttons usable, then execute once', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); const tap = f.tap();
  const token = tap.callback_query.data;
  f.bot.state.lockedUntil = f.deps.now() + 1000;
  await f.bot.handleUpdate(tap); assert.equal(f.bot.state.tokens[token].used, false);
  f.advance(1001); await f.bot.handleUpdate(tap);
  f.advance(300001); await f.bot.handleUpdate(f.codeMessage(f.code()));
  assert.equal(f.bot.state.tokens[token].used, false);
  await f.bot.handleUpdate(tap); await f.bot.handleUpdate(f.codeMessage(f.code()));
  await f.bot.handleUpdate(tap); assert.equal(f.actions.length, 1);
});

test('verified response explains how to continue when parked token was pruned', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref); await f.bot.handleUpdate(f.tap());
  delete f.bot.state.tokens[f.bot.state.parked.token];
  await f.bot.handleUpdate(f.codeMessage(f.code()));
  assert.equal(f.actions.length, 0); assert.equal(f.calls.at(-1).body.text, 'Verified — tap the button again');
});

test('finished messages are pruned after 24 hours and laptop construction is silent', async t => {
  const f = await fixture(t); await f.bot.sendPending(f.ref);
  await f.bot.handleEvent({ type: 'approval.decided', ...f.ref });
  f.advance(86400001); await f.bot.reconcile();
  assert.deepEqual(f.bot.state.messages, {});
  const count = f.logs.length;
  for (let i = 0; i < 3; i++) createTelegramApprovals({ ...f.deps, hostId: 'laptop' });
  assert.equal(f.logs.length, count);
});

for (const trigger of ['sendPending', 'reconcile']) {
  test(`incomplete review-only card upgrades in place once via ${trigger}, including after restart`, async t => {
    const f = await fixture(t);
    f.deps.compose = (ref, data) => require('../telegram-composition').composeApproval(ref, data, { pairHost: 'https://cockpit.example' });
    const ref = { host: 'mini', kind: 'chat', chat: 'ck-review', promptId: 'bound-prompt' };
    const pending = { promptId: ref.promptId, commandExact: 'echo verified', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
    f.setPending({ pending: { ...pending, truncated: true } }); f.restart();
    await f.bot.sendPending(ref);
    const key = 'mini:chat:ck-review:bound-prompt';
    assert.equal(Object.keys(f.bot.state.tokens).length, 0);
    assert.equal(f.calls[0].body.reply_markup.inline_keyboard.length, 1);
    // Cards persisted before this fix have no explicit reviewOnly field.
    delete f.bot.state.messages[key].reviewOnly;
    fs.writeFileSync(path.join(f.dir, 'telegram-approvals-state.json'), JSON.stringify(f.bot.state));
    f.restart();
    const refresh = () => trigger === 'sendPending' ? f.bot.sendPending(ref) : f.bot.reconcile();
    await refresh();
    assert.equal(f.calls.length, 1);
    f.setPending({ pending });
    await Promise.all([refresh(), refresh()]); await refresh();
    assert.equal(f.calls.filter(call => call.method === 'sendMessage').length, 1);
    const edits = f.calls.filter(call => call.method === 'editMessageText');
    assert.equal(edits.length, 1);
    assert.equal(edits[0].body.message_id, 101);
    assert.equal(edits[0].body.reply_markup.inline_keyboard.length, 3);
    assert.equal(Object.keys(f.bot.state.tokens).length, 2);
    assert.equal(f.bot.state.messages[key].reviewOnly, false);
    f.bot.state.lastVerifiedAt = f.deps.now();
    const token = edits[0].body.reply_markup.inline_keyboard[0][0].callback_data;
    await f.bot.handleUpdate(f.tap(token));
    assert.equal(f.actions.length, 1);
  });
}

test('re-emitted prompt ID refreshes identical-option buttons and stale card cannot act', async t => {
  const f = await fixture(t);
  const ref = { host: 'mini', kind: 'chat', chat: 'ck-refresh', promptId: 'first' };
  const options = [{ key: '1', label: 'Yes' }];
  f.setPending({ pending: { promptId: 'first', options } });
  await f.bot.sendPending(ref); const oldTap = f.tap();
  f.setPending({ pending: { promptId: 'second', options } });
  await f.bot.handleEvent({ type: 'chat.needs_you', ref: { ...ref, promptId: 'second' } });
  f.bot.state.lastVerifiedAt = f.deps.now();
  await f.bot.handleUpdate(oldTap); assert.equal(f.actions.length, 0);
  const token = Object.keys(f.bot.state.tokens).find(key => !f.bot.state.tokens[key].used && f.bot.state.tokens[key].promptId === 'second');
  const messageId = f.bot.state.messages['mini:chat:ck-refresh:second'].messageId;
  await f.bot.handleUpdate(f.tap(token, { message: { message_id: messageId, chat: { id: 7, type: 'private' } } }));
  assert.equal(f.actions.length, 1);
  assert.equal(f.actions[0].ref.promptId, 'second');
});
