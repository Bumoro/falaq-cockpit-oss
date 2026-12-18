'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTelegramApprovals } = require('../telegram-approvals');
const { totp } = require('../telegram-totp');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-telegram-poll-'));
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const config = { enabled: true, userId: 7, chatId: 7, botTokenFile: path.join(dir, 'bot'), totpSecretFile: path.join(dir, 'totp') };
  fs.writeFileSync(config.botTokenFile, '123:FAKE_TOKEN', { mode: 0o600 });
  fs.writeFileSync(config.totpSecretFile, secret, { mode: 0o600 });
  const calls = [], logs = [], actions = [], delays = [], polls = [], failures = new Set();
  let now = 1750000000000;
  let messageId = 100, waiting = false;
  const deps = {
    config, hostId: 'mini', stateDir: dir, now: () => now, random: () => 0,
    sleep: async ms => { delays.push(ms); }, logger: line => logs.push(line),
    getPending: async () => ({ status: 'pending' }),
    compose: async () => ({ text: 'Review request', url: 'https://cockpit.example/m' }),
    act: async ref => { actions.push(ref); },
    fetch: async (url, options) => {
      const method = url.split('/').at(-1), body = JSON.parse(options.body);
      calls.push({ method, body });
      if (method === 'getUpdates') {
        if (polls.length) {
          const next = polls.shift();
          if (typeof next === 'function') return next();
          if (next instanceof Error) throw next;
          return next;
        }
        waiting = true;
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
      }
      if (failures.has(method)) return response(400, { error_code: 400 });
      return response(200, { result: { message_id: body.message_id || ++messageId } });
    },
  };
  const bot = createTelegramApprovals(deps);
  t.after(async () => { await bot.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { bot, calls, logs, actions, delays, polls, failures, dir, deps, advance: ms => { now += ms; },
    ref: { host: 'mini', kind: 'approval', approvalId: 'a' },
    tap: id => ({ update_id: id, callback_query: { id: `callback-${id}`, from: { id: 7 }, message: { message_id: 101, chat: { id: 7, type: 'private' } }, data: Object.keys(bot.state.tokens)[0] } }),
    code: id => ({ update_id: id, message: { message_id: id, from: { id: 7 }, chat: { id: 7, type: 'private' }, text: totp(secret, { time: now }) } }),
    wait: async () => { for (let i = 0; i < 1000 && !waiting; i++) await new Promise(resolve => setImmediate(resolve)); assert(waiting, 'poll reached idle fetch'); },
  };
}
function response(status, body = {}) { return { ok: status === 200, status, json: async () => ({ ok: status === 200, ...body }) }; }

test('callback 400 and deletion 400 still process the next TOTP update and persist offset', async t => {
  const f = fixture(t); await f.bot.sendPending(f.ref);
  f.failures.add('answerCallbackQuery'); f.failures.add('deleteMessage');
  f.polls.push(response(200, { result: [f.tap(40), f.code(41), ...Array.from({ length: 20 }, (_, i) => f.tap(42 + i))] }));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.equal(f.actions.length, 1); assert.equal(f.bot.state.offset, 62);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'telegram-approvals-state.json'))).offset, 62);
  assert.equal(f.logs.filter(x => x.includes('answerCallbackQuery_failed')).length, 1);
  assert.equal(f.logs.filter(x => x.includes('deleteMessage_failed')).length, 1);
  assert.equal(f.logs.length, 2);
});

test('throwing sendMessage update is consumed and following TOTP still executes', async t => {
  const f = fixture(t); await f.bot.sendPending(f.ref); f.failures.add('sendMessage');
  f.polls.push(response(200, { result: [f.tap(20), f.code(21)] }));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.equal(f.actions.length, 1); assert.equal(f.bot.state.offset, 22);
  assert.equal(f.logs.filter(x => x.includes('update_failed')).length, 1);
});

test('failed final edit does not repeat an action or prevent subsequent updates', async t => {
  const f = fixture(t); await f.bot.sendPending(f.ref); f.bot.state.lastVerifiedAt = f.deps.now();
  f.failures.add('editMessageText'); f.failures.add('answerCallbackQuery');
  f.polls.push(response(200, { result: [f.tap(10), f.tap(11)] }));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.equal(f.actions.length, 1); assert.equal(f.bot.state.offset, 12);
  assert.equal(f.calls.filter(x => x.method === 'editMessageText').length, 1);
  assert.equal(f.logs.length, 2);
});

test('poll failures back off exponentially to 60 seconds, rate limit logs, and reset on success', async t => {
  const f = fixture(t);
  f.polls.push(...Array.from({ length: 9 }, () => response(500)), response(200, { result: [] }), response(500));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.deepEqual(f.delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 1000]);
  assert.deepEqual(f.logs, ['[telegram-approvals] poll_failed:500']);
});

test('429 honors retry_after and 409 uses long backoff with one conflict log', async t => {
  const f = fixture(t);
  f.polls.push(response(429, { parameters: { retry_after: 90 } }), response(409), response(409));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.deepEqual(f.delays, [90000, 60000, 60000]);
  assert.deepEqual(f.logs, ['[telegram-approvals] poll_failed:429', '[telegram-approvals] poll_failed:409']);
});


test('poll retry jitter stays capped and stop interrupts a long conflict backoff', async t => {
  const f = fixture(t); f.deps.random = () => 0.5;
  f.polls.push(response(500), response(500));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.deepEqual(f.delays, [1100, 2200]);
  const g = fixture(t); delete g.deps.sleep;
  g.polls.push(response(409)); g.bot.start();
  for (let i = 0; i < 1000 && !g.logs.length; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(g.logs[0], '[telegram-approvals] poll_failed:409');
  await g.bot.stop();
  assert.equal(g.calls.filter(x => x.method === 'getUpdates').length, 1);
});

test('long-poll aborts and timeouts are benign without increasing subsequent failure backoff', async t => {
  const f = fixture(t);
  f.polls.push(response(500),
    Object.assign(new Error('secret body'), { name: 'AbortError' }),
    Object.assign(new Error('secret body'), { name: 'TimeoutError' }),
    Object.assign(new Error('secret body'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('secret body'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }),
    Object.assign(new Error('secret token'), { code: 'ECONNRESET' }));
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.deepEqual(f.delays, [1000, 2000]);
  assert.deepEqual(f.logs, ['[telegram-approvals] poll_failed:500', '[telegram-approvals] poll_timeout consecutive=1', '[telegram-approvals] poll_failed:ECONNRESET']);
});

test('getUpdates abort deadline exceeds the 25 second server long-poll by at least 15 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  let signal;
  const fetch = f.deps.fetch;
  f.deps.fetch = (url, options) => { signal = options.signal; return fetch(url, options); };
  const bot = createTelegramApprovals(f.deps);
  bot.start();
  t.mock.timers.tick(39999); assert.equal(signal.aborted, false);
  t.mock.timers.tick(5001); assert.equal(signal.aborted, true);
  await bot.stop();
});

test('poll timeout diagnostics are bounded to ten minutes and count consecutive timeouts', async t => {
  const f = fixture(t);
  const timeout = () => { throw Object.assign(new Error('private response'), { name: 'TimeoutError' }); };
  f.polls.push(timeout, timeout,
    () => { f.advance(599999); return timeout(); },
    () => { f.advance(1); return timeout(); },
    response(200, { result: [] }),
    () => { f.advance(600000); return timeout(); });
  f.bot.start(); await f.wait(); await f.bot.stop();
  assert.deepEqual(f.delays, []);
  assert.deepEqual(f.logs, [
    '[telegram-approvals] poll_timeout consecutive=1',
    '[telegram-approvals] poll_timeout consecutive=4',
    '[telegram-approvals] poll_timeout consecutive=1',
  ]);
});
