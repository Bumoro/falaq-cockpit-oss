'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTools } = require('../mcp-tools');
const { createHermesActions } = require('../hermes-actions');
const { HermesLedger } = require('../hermes-ledger');

test('registry delivery supersedes historical first-prompt failure without changing ledger authorship', async () => {
  const chat = { name: 'ck-h-recovered', alive: true, firstPromptSentAt: 200, createdBy: { scope: 'hermes', id: 'h' } };
  const entries = [{ actorId: 'h', host: 'mini', chat: chat.name, kind: 'first_prompt', status: 'failed', ts: 100 }];
  const tools = createTools({
    policy: { workspaces: {}, readMaxChars: 8000, privacy: { hideOperatorPrompts: true } },
    adapters: { listChats: () => [chat], buildSessions: () => [{ chatName: chat.name, state: 'idle' }], readTurns: () => [{ role: 'user', text: 'PRIVATE OPERATOR TEXT' }], pendingFor: () => null },
    ledger: { entries: () => entries, promptHashes: () => [], owns: () => false },
  });
  const status = async () => JSON.parse((await tools.call('cockpit_status', { chat: chat.name }, { actorId: 'h' })).content[0].text);
  assert.equal((await status()).promptUndelivered, false);
  assert.doesNotMatch(JSON.stringify(await status()), /PRIVATE OPERATOR TEXT/);
  assert.equal(entries.length, 1);
  chat.firstPromptSentAt = 99;
  assert.equal((await status()).promptUndelivered, true, 'manual input before a later first-prompt failure is not recovery');
  chat.lastSubmitAt = 99;
  assert.equal((await status()).promptUndelivered, true, 'T1 submit before T2 failure stays undelivered');
  chat.lastSubmitAt = 100;
  assert.equal((await status()).promptUndelivered, true, 'latest submit must be strictly newer than failure');
  chat.lastSubmitAt = 200;
  assert.equal((await status()).promptUndelivered, false, 'T3 manual submit recovers T2 failure while first submit stays at T1');
  assert.equal(chat.firstPromptSentAt, 99);
  delete chat.lastSubmitAt;
  chat.firstPromptSentAt = 100;
  assert.equal((await status()).promptUndelivered, true, 'delivery must be strictly newer than the failure');
  chat.firstPromptSentAt = 200;
  assert.equal((await status()).promptUndelivered, false, 'later manual delivery recovers the failure');
  chat.promptUndelivered = true;
  assert.equal((await status()).promptUndelivered, true, 'a current registry failure still wins');
  delete chat.promptUndelivered; delete chat.firstPromptSentAt;
  assert.equal((await status()).promptUndelivered, true, 'clearing a marker without delivery proof is insufficient');
});

test('pending inline prompt hard-cap failure is recorded once before forgetting delivery', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-prompt-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = new HermesLedger({ stateDir: dir }), chats = [];
  const api = createHermesActions({
    policy: { workspaces: { test: { host: 'mini', path: dir } }, defaults: { model: 'haiku', effort: 'low', profile: 'nondev' }, allowModels: ['haiku'], caps: { createsPerDay: 10, liveHermesChats: 4 } },
    actorActive: () => true, ledger, chats: () => chats, approvals: { list: () => [] },
    actions: { create: async body => { chats.push({ ...body, name: 'ck-h-pending', alive: true, pendingPrompt: body.prompt }); return { status: 201, body: { name: 'ck-h-pending', promptPending: true } }; } },
  });
  assert.deepEqual(await api.call('cockpit_create', { workspace: 'test', prompt: 'Hermes original' }, { actorId: 'h' }), { status: 'started', chat: 'mini:ck-h-pending', firstPrompt: 'pending' });
  chats[0].promptUndelivered = true;
  await api.reconcile(); await api.reconcile();
  const failures = ledger.entries().filter(row => row.kind === 'first_prompt');
  assert.equal(failures.length, 1); assert.equal(failures[0].status, 'failed');
  assert.equal(failures[0].chat, 'ck-h-pending'); assert.equal(failures[0].actorId, 'h');
  assert.deepEqual(ledger.promptHashes('h', 'mini', 'ck-h-pending'), []);
});
