'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTools } = require('../mcp-tools');
const { createHermesActions } = require('../hermes-actions');
const { HermesLedger, promptHash } = require('../hermes-ledger');

const guidance = 'chat was created; the first prompt was not delivered; use cockpit_say on this chat after the draft is cleared; do NOT create again';
const decode = result => JSON.parse(result.content[0].text);

for (const [kind, prompt] of [['multiline', 'first line\nsecond line'], ['long', 'x'.repeat(1001)]]) {
  test(`failed ${kind} create exposes its chat so Hermes can recover with say without another create`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-create-recovery-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const policy = {
      workspaces: { test: { host: 'mini', path: dir } },
      defaults: { model: 'haiku', effort: 'low', profile: 'nondev' },
      allowModels: ['haiku'], caps: { createsPerDay: 10, liveHermesChats: 4 }, readMaxChars: 8000,
    };
    const ledger = new HermesLedger({ stateDir: dir }), chats = [], sends = [];
    let creates = 0, draftPresent = true;
    const actions = {
      create: async body => {
        creates++;
        assert.equal(body.prompt, undefined, 'the first prompt is delivered separately');
        chats.push({ ...body, name: 'ck-h-recover', alive: true });
        return { status: 201, body: { name: 'ck-h-recover' } };
      },
      input: async (name, body) => {
        if (body.checkOnly) return { status: 200, body: { ok: true } };
        if (draftPresent) return { status: 409, body: { error: 'draft present' } };
        sends.push({ name, ...body });
        return { status: 200, body: { ok: true } };
      },
    };
    const hermesActions = createHermesActions({ policy, actions, ledger, chats: () => chats, approvals: { list: () => [] }, actorActive: () => true });
    const tools = createTools({ policy, hermesActions, ledger, adapters: {} });
    const result = await tools.call('cockpit_create', { workspace: 'test', prompt }, { actorId: 'h' });
    assert.equal(result.isError, true);
    const error = decode(result);
    assert.deepEqual(error, { error: "draft present in the chat's input box; not sent", chat: 'mini:ck-h-recover', guidance });
    assert.deepEqual(sends, []);
    assert.deepEqual(ledger.promptHashes('h', 'mini', 'ck-h-recover'), []);
    assert.equal(ledger.entries().filter(row => row.kind === 'first_prompt' && row.status === 'failed').length, 1);

    draftPresent = false;
    const recovered = await tools.call('cockpit_say', { chat: error.chat, text: prompt }, { actorId: 'h' });
    assert.equal(recovered.isError, undefined);
    assert.deepEqual(decode(recovered), { status: 'sent' });
    assert.deepEqual(sends, [{ name: 'ck-h-recover', text: prompt, mode: 'paste' }]);
    assert.deepEqual(ledger.promptHashes('h', 'mini', 'ck-h-recover'), [promptHash(prompt)]);
    assert.equal(creates, 1);
    assert.equal(chats.length, 1);
  });
}

test('create recovery metadata also survives sanitized pending errors', async () => {
  const tools = createTools({
    policy: { workspaces: {}, readMaxChars: 8000 }, adapters: {},
    hermesActions: { call: async () => {
      throw Object.assign(new Error('prompt changed'), {
        chat: 'laptop:ck-h-recover',
        pending: { kind: 'permission', title: 'Allow?', options: [{ key: '1', label: 'Yes' }], approvalBinding: { sessionId: 'PRIVATE SESSION' } },
      });
    } },
  });
  const result = await tools.call('cockpit_create', { workspace: 'remote', prompt: 'one\ntwo' }, { actorId: 'h' });
  assert.equal(result.isError, true);
  const error = decode(result);
  assert.equal(error.chat, 'laptop:ck-h-recover');
  assert.equal(error.guidance, guidance);
  assert.equal(error.error, 'prompt changed');
  assert.match(error.pending.title, /UNTRUSTED_CHAT_OUTPUT/);
  assert.equal(error.pending.options[0].key, '1');
  assert.doesNotMatch(result.content[0].text, /PRIVATE SESSION|approvalBinding/);
});
