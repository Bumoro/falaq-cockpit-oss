'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTelegramService } = require('../telegram-service');
function fixture(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-remote-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(stateDir, 'bot'), '123:fake', { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'totp'), require('../telegram-totp').encodeBase32(Buffer.alloc(20, 1)), { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, 'peer'), 'a'.repeat(64), { mode: 0o600 });
  const calls = [], logs = [];
  const service = createTelegramService({ stateDir, config: { hostId: 'mini', privacy: { hideOperatorPrompts: true }, telegramApprovals: { enabled: true, chatId: 7, userId: 7, botTokenFile: 'bot', totpSecretFile: 'totp' }, peers: [{ alias: 'laptop', url: 'https://laptop.example', approverTokenFile: 'peer' }] },
    approvals: { list: () => [], get: () => ({ status: 'pending', tool: 'test' }) }, listChats: async () => [], logger: line => logs.push(line),
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      const body = String(url).includes('laptop.example') ? { status: 'pending', tool: 'test' } : { ok: true, result: { message_id: calls.length } };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    }, ...overrides });
  return { service, calls, logs };
}
const ref = index => ({ host: 'laptop', kind: 'approval', approvalId: `${String(index).padStart(8, '0')}-0000-0000-0000-000000000000` });
test('background remote reads dedupe before fetch and stay within per-sweep and minute budgets', async t => {
  const f = fixture(t, { listRemoteApprovals: () => Array.from({ length: 20 }, (_, i) => ref(i)) });
  await f.service.sweep();
  assert.equal(f.calls.filter(x => x.url.includes('laptop.example')).length, 4);
  const sent = ref(0), before = f.calls.length;
  await f.service.bot.sendPending(sent);
  assert.equal(f.calls.length, before);
  await f.service.sweep(); await f.service.sweep();
  assert.equal(f.calls.filter(x => x.url.includes('laptop.example')).length, 8);
  assert.equal(f.logs.length, 1, 'unavailable sources are rate limited');
});
test('offline peers and remote needs_you without options are never fetched', async t => {
  const f = fixture(t, { listPeers: () => [{ alias: 'laptop', status: 'offline' }], listRemoteApprovals: () => [ref(0)], listChats: async () => [{ host: 'laptop', state: 'needs_you', provider: 'claude', name: 'ck-demo' }] });
  await f.service.sweep();
  assert.equal(f.calls.length, 0);
  await f.service.handleEvent({ host: 'laptop', type: 'chat.needs_you', chat: 'ck-demo', data: { pending: { options: [] } } });
  assert.equal(f.calls.length, 0);
});
test('unresolved remote discovery does not queue local callback handling', async t => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const requests = [];
  const f = fixture(t, { fetchImpl: async (url, options) => {
    if (String(url).includes('laptop.example')) { began(); return new Promise(resolve => { release = () => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ status: 'pending' }) }); }); }
    requests.push(String(url));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  } });
  const pending = f.service.bot.sendPending(ref(0));
  await started;
  await f.service.bot.handleUpdate({ callback_query: { id: 'expired', data: 'missing', from: { id: 7 }, message: { message_id: 1, chat: { id: 7, type: 'private' } } } });
  assert(requests.some(url => url.endsWith('/answerCallbackQuery')));
  release(); await pending;
});

test('approval.pending fetches the full Hermes dev-create prompt and metadata despite event privacy redaction', async t => {
  const prompt = 'Do the complete requested work. '.repeat(25) + 'Final requirement here.';
  const record = { status: 'pending', requestedBy: { scope: 'peer', id: 'mini' }, body: {
    title: 'Hermes task', prompt, cwd: '/work/project', workspace: 'project', provider: 'claude', model: 'opus', profile: 'dev',
  } };
  const sent = [];
  const f = fixture(t, { fetchImpl: async (url, options) => {
    if (String(url).includes('laptop.example')) return { ok: true, status: 200, text: async () => JSON.stringify(record) };
    sent.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  } });
  await f.service.handleEvent({ host: 'laptop', type: 'approval.pending', data: { id: ref(0).approvalId, prompt: 'Dev approval requested' } });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(prompt));
  assert.match(sent[0].text, /Workspace: project/);
  assert.match(sent[0].text, /Provider: claude · Model: opus/);
  assert.deepEqual(sent[0].reply_markup.inline_keyboard.slice(0, 2).map(row => row[0].text), ['✅ Approve', '❌ Deny']);
  await f.service.stop();
});

test('a changed prompt cannot inherit the previous notification header', async t => {
  const sent = [];
  const options = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
  const f = fixture(t, { fetchImpl: async (url, request) => {
    if (String(url).includes('laptop.example')) return { ok: true, status: 200, text: async () => JSON.stringify({
      provider: 'claude', pending: { promptId: 'current-edit', toolName: 'Edit', options },
    }) };
    sent.push(JSON.parse(request.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  } });
  await f.service.handleEvent({ host: 'laptop', type: 'chat.needs_you', chat: 'ck-changed',
    data: { pending: { promptId: 'previous-bash', options, message: 'Claude needs your permission to use Bash', tool: 'Bash' } } });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /^Edit\n/);
  assert.doesNotMatch(sent[0].text, /Bash/);
  await f.service.stop();
});

test('laptop bound permission and plan cards appear once after options arrive with generic event headers', async t => {
  let record;
  const sent = [];
  const f = fixture(t, { fetchImpl: async (url, options) => {
    if (String(url).includes('laptop.example')) return { ok: true, status: 200, text: async () => JSON.stringify(record) };
    sent.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  } });
  for (const [tool, message, options] of [
    ['Bash', 'Claude needs your permission to use Bash', [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }]],
    ['ExitPlanMode', 'Claude needs your approval for the plan', [{ key: '1', label: 'Yes, and auto-accept edits', persistent: true }, { key: '2', label: 'Yes, and manually approve edits' }, { key: '3', label: 'No, keep planning' }]],
  ]) {
    const chat = 'ck-' + tool.toLowerCase();
    const event = { host: 'laptop', type: 'chat.needs_you', chat, data: { pending: { kind: 'permission', promptId: null, options: [], message, tool } } };
    const before = sent.length;
    await f.service.handleEvent(event); assert.equal(sent.length, before);
    record = { provider: 'claude', pending: { kind: 'permission', promptId: tool + '-bound', options } };
    event.data.pending = { ...event.data.pending, promptId: record.pending.promptId, options };
    await f.service.handleEvent(event); await f.service.handleEvent(event);
    assert.equal(sent.length, before + 1);
    assert.ok(sent.at(-1).text.startsWith(message + '\n'));
    const buttons = sent.at(-1).reply_markup.inline_keyboard.flat().filter(button => button.callback_data);
    assert.deepEqual(buttons.map(button => button.text), options.filter(option => !option.persistent).map(option => option.label));
  }
  await f.service.stop();
});
