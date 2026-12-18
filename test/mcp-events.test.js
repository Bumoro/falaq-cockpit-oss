'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { eventsExtraTool } = require('../mcp-events');
const { createTools } = require('../mcp-tools');
const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
const id = '00000000-0000-4000-8000-000000000001';
function fixture(t, entries = []) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-mcp-events-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const events = { epoch: () => 'test', latestSeq: () => entries.length, read: ({ since, limit }) => ({ events: entries.map((entry, index) => ({ v: 1, seq: index + 1, host: 'mini', ...entry })).filter(entry => entry.seq > since).slice(0, limit), cursor: Math.min(entries.length, since + limit) }) };
  const extra = eventsExtraTool({ getEvents: () => events, stateDir, localHost: () => 'mini', pairHost: () => 'mini.test.ts.net', peerOrigins: () => ({ laptop: 'https://laptop.test.ts.net' }), readMaxChars: 6000 });
  return { extra, tools: createTools({ policy, adapters: {}, extraTools: [extra] }) };
}
const decode = result => JSON.parse(result.content[0].text);
test('extension preserves all 4b definitions and validates strict schema', async t => {
  const { tools } = fixture(t);
  assert.deepEqual(tools.list().filter(row => row.name !== 'cockpit_events'), createTools({ policy, adapters: {} }).list());
  assert.equal(tools.list().filter(row => row.name === 'cockpit_events').length, 1);
  for (const args of [{ limit: 0 }, { limit: 51 }, { limit: 1.1 }, { ack: 3 }, { since: 'a'.repeat(513) }, { extra: true }]) await assert.rejects(tools.call('cockpit_events', args, { actorId: 'a' }), { code: -32602 });
});
test('lease redelivery, token isolation, ack, and repeated ack use actor IDs', async t => {
  const { tools } = fixture(t, [{ type: 'chat.finished', chat: 'ck-h-work', data: { title: 'Done', output: 'ok' } }]);
  const call = (args = {}, actorId = 'a') => tools.call('cockpit_events', args, { actorId }).then(decode);
  const first = await call(); assert.equal(first.events.length, 1);
  assert.deepEqual(await call(), first);
  assert.equal((await call({}, 'b')).events.length, 1);
  assert.equal((await tools.call('cockpit_events', { ack: first.cursor }, { actorId: 'b' })).isError, true);
  assert.equal((await call({ ack: first.cursor })).events.length, 0);
  assert.equal((await call({ ack: first.cursor })).events.length, 0);
});
test('structured wrapping redacts text, validates keys, scopes URLs by host, and drops unknown types', async t => {
  const laptopURL = `https://laptop.test.ts.net/m#approval-${id}`;
  const { extra } = fixture(t, [
    { type: 'chat.finished', host: 'laptop', chat: 'ck-h-work', data: { title: 'Done', output: 'ghp_' + 'a'.repeat(36), gap: true, missed: 2 } },
    { type: 'chat.needs_you', data: { pending: { kind: 'bad', promptId: 'invalid', options: [{ key: 'x', label: 'Yes' }] } } },
    ...[{ host: 'laptop', url: laptopURL }, { host: 'mini', url: laptopURL }, { host: 'laptop', url: `https://mini.test.ts.net/m#approval-${id}` }, { host: 'unknown', url: laptopURL }].map(({host,url}) => ({host,type:'approval.pending',data:{id,url,prompt:'first\nsecret'}})),
    { type: 'unknown', data: { secret: 'hidden' } },
    { type: 'digest', data: { count: 2, events: [{ type: 'unknown' }, { host: 'laptop', chat: 'ck-work', type: 'chat.ended', data: { title: 'done' } }], overflowEvents: [] } },
  ]);
  const value = await extra.call({}, { actorId: 'a' });
  assert.equal(value.dropped, 2); assert.equal(value.events.length, 7);
  assert.equal(value.events[0].chatId, 'laptop:ck-h-work'); assert.match(value.events[0].data.output, /UNTRUSTED_CHAT_OUTPUT.*\n\[redacted\]/); assert.doesNotMatch(JSON.stringify(value), /ghp_|secret/);
  assert.equal(value.events[1].data.pending.options[0].key, ''); assert.equal(value.events[1].data.pending.promptId, null);
  assert.equal(value.events[2].data.url, laptopURL);
  for (const row of value.events.slice(3, 6)) assert.equal(row.data.url, undefined);
  assert.equal(value.events[6].data.events[0].chatId, 'laptop:ck-work');
});
test('64 KiB digest wrapping stays below 50 ms', async t => {
  const events = Array.from({ length: 64 }, () => ({ type: 'chat.finished', host: 'mini', chat: 'ck-work', data: { title: 'done', output: 'ordinary prose '.repeat(74) } }));
  const { extra } = fixture(t, [{ type: 'digest', data: { events, overflowEvents: [], count: events.length } }]);
  await extra.call({}, { actorId: 'warmup' });
  const start = performance.now(); const result = await extra.call({}, { actorId: 'a' });
  const elapsed = performance.now() - start;
  assert.equal(result.events[0].data.events.length, 64); assert.ok(elapsed < 50, `digest wrap ${elapsed.toFixed(2)} ms`);
});
test('unavailable bind-winner returns top-level isError through unchanged 4b seam', async () => {
  const tools = createTools({ policy, adapters: {}, extraTools: [eventsExtraTool({ getEvents: () => null })] });
  assert.equal((await tools.call('cockpit_events', {}, { actorId: 'a' })).isError, true);
});
test('delivery drops unexpected envelope fields and rejects path-like metadata', async t => {
  const { extra } = fixture(t, [{ type: 'chat.ended', host: '/private/host', chat: '/private/chat', owner: 'secret-owner', extra: 'secret-extra', origin: { epoch: '/private/epoch', seq: 1 }, data: { title: 'done' } }]);
  const result = await extra.call({}, { actorId: 'a' });
  assert.equal(result.events[0].chat, undefined); assert.equal(result.events[0].host, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /private|secret-owner|secret-extra/);
});
test('delivery resolves config providers at call time after listener binding', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-events-config-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let config = {};
  const events = { latestSeq: () => 1, epoch: () => 'test', read: () => ({ cursor: 1, events: [{ seq: 1, host: 'mini', type: 'approval.pending', data: { id, prompt: 'Review', url: `https://mini.test.ts.net/m#approval-${id}` } }] }) };
  const extra = eventsExtraTool({ getEvents: () => events, stateDir, localHost: () => config.hostId, pairHost: () => config.pairHost, peerOrigins: () => config.peerOrigins });
  config = { hostId: 'mini', pairHost: 'mini.test.ts.net', peerOrigins: {} };
  const result = await extra.call({}, { actorId: 'a' });
  assert.equal(result.events[0].host, 'mini');
  assert.equal(result.events[0].data.url, `https://mini.test.ts.net/m#approval-${id}`);
});


test('delivery preserves safe pending metadata, persistent choices, cleared and aggregate waits', async t => {
  const { extra } = fixture(t, [
    { type: 'chat.needs_you', host: 'laptop', chat: 'ck-work', data: { pending: {
      kind: 'plan', promptId: 'a'.repeat(16), message: 'Claude needs your approval for the plan', tool: 'ExitPlanMode',
      options: [{ key: '1', label: 'Yes, and auto-accept edits', persistent: true }], body: 'PRIVATE BODY',
    } } },
    { type: 'chat.needs_you', data: { pending: { message: 'PRIVATE COMMAND waiting for your input', tool: '/private/path' } } },
    { type: 'chat.cleared', host: 'laptop', chat: 'ck-work', data: { title: 'ck-work' } },
    { type: 'local.waiting', host: 'laptop', data: { count: 3, message: 'PRIVATE BODY' } },
  ]);
  const result = await extra.call({}, { actorId: 'a' });
  assert.equal(result.dropped, 0);
  const pending = result.events[0].data.pending;
  assert.equal(pending.kind, 'plan');
  assert.equal(pending.message, 'Claude needs your approval for the plan');
  assert.equal(pending.tool, 'ExitPlanMode');
  assert.equal(pending.options[0].persistent, true);
  assert.equal(result.events[1].data.pending.message, undefined);
  assert.equal(result.events[1].data.pending.tool, undefined);
  assert.equal(result.events[2].type, 'chat.cleared');
  assert.equal(result.events[2].chatId, 'laptop:ck-work');
  assert.deepEqual(result.events[3].data, { count: 3, message: '3 Claude sessions on laptop are waiting at the screen' });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private\/path/);
});


test('local waiting delivery uses trusted host labels and singular grammar', async t => {
  const { extra } = fixture(t, [
    { type: 'local.waiting', host: 'mini', data: { count: 1 } },
    { type: 'local.waiting', host: '/private/host', data: { count: 2 } },
  ]);
  const result = await extra.call({}, { actorId: 'a' });
  assert.deepEqual(result.events.map(event => event.data.message), [
    '1 Claude session on mini is waiting at the screen',
    '2 Claude sessions on unknown are waiting at the screen',
  ]);
});
