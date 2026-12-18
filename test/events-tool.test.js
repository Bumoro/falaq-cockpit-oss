const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { eventsTool } = require('../events-tool');
function fixture(t, count = 4) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'events-tool-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const rows = Array.from({ length: count }, (_, i) => ({ v: 1, seq: i + 1, type: 'chat.finished', data: { output: `out ${i}` } }));
  const events = { latestSeq: () => rows.length, read: ({ since, limit }) => {
    const events = rows.filter(r => r.seq > since).slice(0, limit);
    return { events, cursor: events.at(-1)?.seq ?? since };
  } };
  return { stateDir, tokenId: 'test-token-id', wrap: x => x, events };
}
test('pagination, explicit replay and no cursor regression', async t => {
  const ctx = fixture(t);
  const first = await eventsTool({ limit: 1 }, ctx);
  const second = await eventsTool({ ack: first.cursor, limit: 2 }, ctx);
  assert.deepEqual(second.events.map(x => x.seq), [2, 3]);
  assert.deepEqual((await eventsTool({ since: first.cursor, limit: 1 }, ctx)).events.map(x => x.seq), [2]);
  const last = await eventsTool({ ack: second.cursor }, ctx);
  assert.deepEqual(last.events.map(x => x.seq), [4]);
  await eventsTool({ ack: last.cursor }, ctx);
  assert.equal((await eventsTool({}, ctx)).events.length, 0);
  assert.equal(fs.statSync(path.join(ctx.stateDir, 'events-hermes-cursors.json')).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(ctx.stateDir, 'events-hermes-cursors.json'), 'utf8').includes(ctx.tokenId));
});
test('cursor survives actual process restart without replay or loss', async t => {
  const ctx = fixture(t);
  const first = await eventsTool({ limit: 2 }, ctx);
  await eventsTool({ ack: first.cursor, limit: 1 }, ctx);
  const script = `const { eventsTool } = require(${JSON.stringify(require.resolve('../events-tool'))});
    const events = {latestSeq:()=>4,read:({since,limit})=>{const events=[1,2,3,4].filter(seq=>seq>since).slice(0,limit).map(seq=>({seq,data:{}}));return {events,cursor:events.at(-1)?.seq??since}}};
    eventsTool({}, {stateDir:process.argv[1],tokenId:'test-token-id',wrap:x=>x,events}).then(x=>console.log(JSON.stringify(x)));`;
  const result = JSON.parse(execFileSync(process.execPath, ['-e', script, ctx.stateDir], { encoding: 'utf8' }));
  assert.deepEqual(result.events.map(x => x.seq), [3, 4]);
  assert.deepEqual((await eventsTool({ since: first.cursor }, ctx)).events.map(x => x.seq), [3, 4]);
  assert.equal((await eventsTool({ ack: result.cursor }, ctx)).events.length, 0);
});
test('tokens are isolated and cursors reject tampering or another token', async t => {
  const ctx = fixture(t);
  const first = await eventsTool({ limit: 1 }, ctx);
  await assert.rejects(eventsTool({ since: first.cursor }, { ...ctx, tokenId: 'other' }), /invalid cursor/);
  await assert.rejects(eventsTool({ since: first.cursor + 'x' }, ctx), /invalid cursor/);
  assert.deepEqual((await eventsTool({}, { ...ctx, tokenId: 'other' })).events.map(x => x.seq), [1, 2, 3, 4]);
  const regressed = { ...ctx, events: { ...ctx.events, latestSeq: () => 0 } };
  await assert.rejects(eventsTool({ since: first.cursor }, regressed), /beyond/);
});
test('strict schema and required trusted context', async t => {
  const ctx = fixture(t);
  for (const args of [null, [], { extra: 1 }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: '2' }, { since: 3 }, { since: 'x'.repeat(513) }]) await assert.rejects(eventsTool(args, ctx), TypeError);
  await assert.rejects(eventsTool({}, { ...ctx, wrap: undefined }), /wrapper/);
  await assert.rejects(eventsTool({}, { ...ctx, tokenId: '' }), /tokenId/);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'events-hermes-cursors.json')), false);
});
test('whole nested digest payload reaches wrapper; failure never consumes events', async t => {
  const ctx = fixture(t, 1);
  ctx.events.read = () => ({ events: [{ seq: 1, type: 'digest', data: { events: [{ data: { output: 'untrusted' } }] } }], cursor: 1 });
  await assert.rejects(eventsTool({}, { ...ctx, wrap: () => { throw new Error('wrapper failed'); } }), /wrapper failed/);
  assert.equal(fs.existsSync(path.join(ctx.stateDir, 'events-hermes-cursors.json')), false);
  let wrapped;
  const result = await eventsTool({}, { ...ctx, wrap: async value => { wrapped = value; return 'wrapped'; } });
  assert.equal(wrapped.events[0].data.output, 'untrusted');
  assert.equal(result.events[0].data, 'wrapped');
});
test('concurrent calls serialize and concurrent token writes survive', async t => {
  const ctx = fixture(t);
  ctx.wrap = async x => { await new Promise(resolve => setTimeout(resolve, 5)); return x; };
  const results = await Promise.all([eventsTool({ limit: 1 }, ctx), eventsTool({ limit: 1 }, ctx), eventsTool({ limit: 1 }, { ...ctx, tokenId: 'second' })]);
  assert.deepEqual(results.map(x => x.events[0].seq), [1, 1, 1]);
  assert.deepEqual((await eventsTool({}, ctx)).events.map(x => x.seq), [1, 2, 3, 4]);
  assert.deepEqual((await eventsTool({}, { ...ctx, tokenId: 'second' })).events.map(x => x.seq), [1, 2, 3, 4]);
});
test('retention gaps are surfaced; corrupt store fails closed', async t => {
  const ctx = fixture(t);
  const read = ctx.events.read;
  ctx.events.read = args => ({ ...read(args), gap: { oldest: 3 } });
  assert.deepEqual((await eventsTool({}, ctx)).gap, { oldest: 3 });
  fs.writeFileSync(path.join(ctx.stateDir, 'events-hermes-cursors.json'), '{broken');
  await assert.rejects(eventsTool({}, ctx), SyntaxError);
});
test('real event log and pull cursor both reconstruct across restart', async t => {
  const { HermesEvents } = require('../events-hermes');
  const ctx = fixture(t, 0);
  const options = { stateDir: ctx.stateDir, host: 'mini', policy: { notify: { chats: 'all', quietHours: null, maxPerHour: 20 } } };
  const events = new HermesEvents(options);
  events.emit('chat.ended', {owner:'hermes', chat: 'ck-h-one', data: { title: 'One' } });
  events.emit('chat.ended', {owner:'hermes', chat: 'ck-h-two', data: { title: 'Two' } });
  const first = await eventsTool({ limit: 1 }, { ...ctx, events });
  assert.equal(first.events[0].chat, 'ck-h-one');
  const reopened = new HermesEvents(options);
  const second = await eventsTool({ ack: first.cursor }, { ...ctx, events: reopened });
  assert.equal(second.events.length, 1); assert.equal(second.events[0].chat, 'ck-h-two');
  assert.equal((await eventsTool({ ack: second.cursor }, { ...ctx, events: new HermesEvents(options) })).events.length, 0);
});

test('lost response is redelivered; ack advances; repeated and older acks are idempotent', async t => {
  const ctx = fixture(t);
  const lost = await eventsTool({ limit: 2 }, ctx);
  assert.deepEqual(await eventsTool({ limit: 2 }, ctx), lost);
  const next = await eventsTool({ ack: lost.cursor }, ctx);
  assert.deepEqual(next.events.map(e => e.seq), [3, 4]);
  assert.deepEqual(await eventsTool({ ack: lost.cursor }, ctx), next);
  assert.equal((await eventsTool({ ack: next.cursor }, ctx)).events.length, 0);
  assert.equal((await eventsTool({ ack: lost.cursor }, ctx)).events.length, 0);
});

test('old epoch cursors explicitly report a gap and restart at the new log start', async t => {
  const { HermesEvents } = require('../events-hermes');
  const ctx = fixture(t, 0);
  const options = { stateDir: ctx.stateDir, policy: { quietHours: null } };
  ctx.events = new HermesEvents(options);
  ctx.events.emit('chat.ended', {owner:'hermes', chat: 'ck-h-old' });
  const old = await eventsTool({}, ctx);
  await eventsTool({ ack: old.cursor }, ctx);
  fs.unlinkSync(ctx.events.stateFile); fs.unlinkSync(ctx.events.file);
  ctx.events = new HermesEvents(options);
  ctx.events.emit('chat.ended', {owner:'hermes', chat: 'ck-h-new' });
  const fresh = await eventsTool({}, ctx);
  assert.equal(fresh.gap.reason, 'epoch_changed');
  assert.equal(fresh.events[0].chat, 'ck-h-new');
  assert.equal((await eventsTool({ since: old.cursor }, ctx)).gap.reason, 'epoch_changed');
  assert.equal((await eventsTool({ ack: fresh.cursor }, ctx)).events.length, 0);
  assert.equal((await eventsTool({ ack: old.cursor }, ctx)).events.length, 0);
});

test('wrapper receives the stored envelope as its second argument', async t => {
  const ctx = fixture(t, 1);
  const event = { seq: 1, type: 'chat.finished', host: 'laptop', chat: 'ck-h-one', data: { output: 'ready' } };
  ctx.events.read = () => ({ events: [event], cursor: 1 });
  ctx.wrap = (data, envelope) => { assert.deepEqual(envelope, event); assert.equal(data, event.data); return data; };
  await eventsTool({}, ctx);
});
