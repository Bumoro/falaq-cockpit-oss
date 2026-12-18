'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HermesEvents } = require('../events-hermes');
const { createTelegramService } = require('../telegram-service');

test('approval source observer runs before Hermes scope/quiet policy for local and peer sources', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-telegram-sources-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const events = new HermesEvents({ stateDir: dir, host: 'mini', onSourceEvent: event => seen.push(event), policy: { needsYou: 'hermes', chats: 'hermes' } });
  events.emit('chat.needs_you', { chat: 'ck-human', owner: 'other', data: { pending: { options: [{ key: '1', label: 'Yes' }] } } });
  events.mergePeer('laptop', { epoch: 'test-epoch', cursor: 1, events: [{ seq: 1, type: 'chat.needs_you', owner: 'other', chat: 'ck-peer', data: { pending: { options: [{ key: '1', label: 'Yes' }] } } }] });
  assert.deepEqual(seen.map(row => [row.host, row.chat]), [['mini', 'ck-human'], ['laptop', 'ck-peer']]);
  assert.equal(events.state.seq, 0, 'Hermes delivery remains filtered');
});

test('disabled and malformed service config stay inert without source reads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-telegram-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const telegramApprovals of [undefined, { enabled: false }, { enabled: true, botTokenFile: 42, totpSecretFile: {}, userId: 1, chatId: 1 }]) {
    const logs = [];
    const service = createTelegramService({ config: { hostId: 'mini', telegramApprovals }, stateDir: dir,
      logger: code => logs.push(code), approvals: { list() { assert.fail('disabled source read'); } } });
    service.start(); await service.sweep(); await service.stop();
    assert.equal(service.bot.enabled, false); assert.equal(logs.length, 1);
  }
});

test('local fresh-capture conflicts become absent pending views without network delivery', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-telegram-conflict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'bot'), '123456:FAKE_telegram_TOKEN', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'totp'), require('../telegram-totp').encodeBase32(Buffer.alloc(20, 1)), { mode: 0o600 });
  const service = createTelegramService({ stateDir: dir, config: { hostId: 'mini', telegramApprovals: {
    enabled: true, chatId: 1, userId: 1, botTokenFile: 'bot', totpSecretFile: 'totp',
  } }, logger: () => {}, getChatPending: () => { throw Object.assign(new Error('changed'), { statusCode: 409 }); },
  fetchImpl: () => assert.fail('no request should be delivered') });
  assert.equal(service.bot.enabled, true);
  await service.bot.sendPending({ host: 'mini', kind: 'chat', chat: 'ck-demo' });
  await service.stop();
});
