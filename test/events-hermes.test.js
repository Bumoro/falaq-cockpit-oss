'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HermesEvents: EventStore, TYPES } = require('../events-hermes');
// These tests model registered Cockpit chats; suppression cases pass an explicit registry.
class HermesEvents extends EventStore {
  observe(sessions, chats = [...new Set(sessions.map(session => session.chatName))]
    .filter(name => ['ck-h-one', 'ck-personal', 'ck-h-renamed'].includes(name)).map(name => ({ name }))) {
    return super.observe(sessions, chats);
  }
}

function fixture(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-events-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let time = Date.parse('2026-10-03T09:00:00Z');
  const options = { stateDir, host: 'mini', now: () => time, policy: { quietHours: null }, ...overrides };
  const events = new HermesEvents(options);
  if (!overrides.cold) events.observe([]);
  return { stateDir, options, events, setTime: value => { time = Date.parse(value); } };
}
function session(state, extra = {}) {
  return { sessionId: 'session-1', chatName: 'ck-h-one', state, promptCount: 1, title: 'Work', needsYou: { notification_type: 'permission_prompt' }, ...extra };
}
const all = events => events.read({ limit: 50 }).events;

test('same episode refreshes changed opaque promptIds without exposing command or tool identity', t => {
  const { parsePrompt, promptId } = require('../prompt-reader');
  const f = fixture(t);
  const makePending = (command, id) => {
    const pending = parsePrompt(`────────────────────────\n Bash command\n ${command}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n`);
    Object.defineProperty(pending, 'provider', { value: 'claude' });
    Object.defineProperty(pending, 'toolUse', { value: { id, name: 'Bash', input: { command } } });
    Object.defineProperty(pending, 'approvalScope', { value: ['session-1', 100] });
    return pending;
  };
  const first = makePending('printf FIRST', 'tool-first');
  const second = makePending('printf SECOND', 'tool-second');
  const repeated = makePending('printf SECOND', 'tool-third');
  for (const pending of [first, first, second, repeated]) f.events.observe([session('needs_you', { pending })]);
  const events = all(f.events);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map(event => event.data.pending.promptId), [first, second, repeated].map(promptId));
  assert.equal(new Set([first, second, repeated].map(promptId)).size, 3);
  for (const event of events) assert.deepEqual(Object.keys(event.data.pending).sort(), ['kind', 'options', 'promptId', 'tool']);
  f.events.observe([session('needs_you', { pending: repeated, needsYou: { at: 2, notification_type: 'permission_prompt' } })]);
  assert.equal(all(f.events)[3].data.pending.promptId, promptId(repeated), 'a new dialog episode still announces its fresh binding');
  assert.ok(!JSON.stringify(events).includes('printf'));
  assert.ok(!JSON.stringify(events).includes('tool-first'));
});

test('needs_you is once per title until cleared, including across restart', t => {
  const f = fixture(t);
  const pending = { title: 'Allow command?', options: [{ key: '1', label: 'Yes', secret: 'drop' }, { key: '2', label: 'No' }] };
  f.events.observe([session('needs_you', { pending })]);
  f.events.observe([session('needs_you', { pending })]);
  const restarted = new HermesEvents(f.options);
  restarted.observe([session('needs_you', { pending })]);
  assert.equal(all(restarted).length, 1);
  assert.deepEqual(all(restarted)[0].data.pending, { kind: 'permission', promptId: require('../prompt-reader').promptId(pending), options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] });
  restarted.observe([session('needs_you', { pending: { ...pending, title: 'Another?' } })]);
  restarted.observe([session('running')]);
  restarted.observe([session('needs_you', { pending })]);
  assert.equal(all(restarted).length, 4);
});

test('finished requires running to idle and a prompt; once per cycle across restart', t => {
  const f = fixture(t), e = f.events;
  e.observe([session('idle')]);
  e.observe([session('running', { promptCount: 0 })]);
  e.observe([session('idle', { promptCount: 0 })]);
  assert.equal(all(e).length, 0);
  e.observe([session('running')]);
  e.observe([session('idle', { lastAssistant: 'x'.repeat(2000), secret: 'drop', transcriptPath: '/private' })]);
  e.observe([session('running')]);
  e.observe([session('idle')]);
  const restarted = new HermesEvents(f.options);
  restarted.observe([session('running')]);
  restarted.observe([session('idle')]);
  assert.equal(all(restarted).length, 1);
  assert.deepEqual(all(restarted)[0].data, { title: 'Work', output: 'x'.repeat(1500) });
  restarted.observe([session('running', { promptCount: 2 })]);
  restarted.observe([session('idle', { promptCount: 2, lastAssistant: 'second' })]);
  assert.equal(all(restarted).length, 2);
});

test('durable hook completion catches cycles between observations and reused chat identity', t => {
  const { events: e } = fixture(t);
  e.observe([session('idle', { finishedPromptCount: 1 })]);
  e.observe([session('idle', { finishedPromptCount: 1 })]);
  e.observe([session('idle', { finishedPromptCount: 2, promptCount: 2 })]);
  e.observe([session('idle', { finishedPromptCount: 1, sessionId: 'new-session' })]);
  assert.deepEqual(all(e).map(x => x.type), ['chat.finished', 'chat.finished', 'chat.finished']);
});

test('finished accepts legacy prompts counters and needs_you is not idle', t => {
  const { events: e } = fixture(t);
  e.observe([session('running', { promptCount: undefined, prompts: 1 })]);
  e.observe([session('needs_you', { promptCount: undefined, prompts: 1 })]);
  e.observe([session('idle', { promptCount: undefined, prompts: 1 })]);
  assert.deepEqual(all(e).map(x => x.type), ['chat.needs_you', 'chat.cleared']);
  e.observe([session('running', { promptCount: undefined, prompts: ['one'] })]);
  e.observe([session('idle', { promptCount: undefined, prompts: ['one'] })]);
  assert.equal(all(e).at(-1).type, 'chat.finished');
});

test('ended and registry prompt-undelivered transitions are debounced and selected', t => {
  const { events: e } = fixture(t);
  const chat = { name: 'ck-h-one', title: 'Registry title', promptUndelivered: true, pendingPrompt: 'never expose' };
  e.observe([session('running')], [{ ...chat, promptUndelivered: false }]);
  e.observe([session('ended')], [chat]);
  e.observe([session('ended')], [chat]);
  assert.deepEqual(all(e).map(x => x.type), ['chat.ended', 'chat.prompt_undelivered']);
  assert.deepEqual(all(e)[0].data, { title: 'Registry title' });
  assert.ok(!JSON.stringify(all(e)).includes('never expose'));
  e.observe([], [{ ...chat, promptUndelivered: false }]);
  e.observe([], [chat]);
  assert.equal(all(e).length, 3);
});

test('default scope only finishes Hermes chats but needsYou includes personal chats', t => {
  const { events: e } = fixture(t);
  for (const chatName of ['ck-h-one', 'ck-personal']) {
    e.observe([session('running', { chatName })]);
    e.observe([session('idle', { chatName })]);
    e.observe([session('needs_you', { chatName })]);
    e.observe([session('ended', { chatName })]);
    e.observe([], [{ name: chatName, promptUndelivered: true }]);
  }
  assert.deepEqual(all(e).map(x => [x.type, x.chat]), [
    ['chat.finished', 'ck-h-one'], ['chat.needs_you', 'ck-h-one'], ['chat.cleared', 'ck-h-one'], ['chat.ended', 'ck-h-one'],
    ['chat.prompt_undelivered', 'ck-h-one'], ['chat.needs_you', 'ck-personal'], ['chat.cleared', 'ck-personal'],
  ]);
});

test('scope all/none and policy changes loaded from file', t => {
  const f = fixture(t, { policy: undefined });
  const file = path.join(f.stateDir, 'hermes-policy.json');
  fs.writeFileSync(file, JSON.stringify({ notify: { chats: 'all', needsYou: 'none', quietHours: null } }));
  f.events.emit('chat.ended', { owner: 'other', chat: 'ck-personal', data: {} });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {} });
  fs.writeFileSync(file, JSON.stringify({ notify: { chats: 'none', needsYou: 'hermes', quietHours: null } }));
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one', data: {} });
  f.events.emit('chat.needs_you', { owner: 'other', chat: 'ck-personal', data: {} });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {} });
  assert.deepEqual(all(f.events).map(x => x.type), ['chat.ended', 'chat.needs_you']);
});

test('Kuwait quiet boundary buffers and durably flushes one digest at 08:00', t => {
  const f = fixture(t, { policy: {} });
  f.setTime('2026-10-02T21:29:59Z'); // 00:29:59 Kuwait
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one', data: { title: 'Before' } });
  f.setTime('2026-10-02T21:30:00Z');
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'Done' } });
  f.events.emit('chat.needs_you', { owner: 'other', chat: 'ck-personal', data: { pending: { title: 'Wait' } } });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {} });
  f.events.emit('approval.pending', { data: { id: 'a' } });
  assert.deepEqual(all(f.events).map(x => x.type), ['chat.ended', 'chat.needs_you', 'approval.pending']);
  const restarted = new HermesEvents(f.options);
  f.setTime('2026-10-03T04:59:59Z');
  assert.equal(restarted.flush(), null);
  f.setTime('2026-10-03T05:00:00Z');
  const digest = restarted.flush();
  assert.equal(digest.type, 'digest');
  assert.equal(digest.data.count, 2);
  assert.equal(digest.data.overflow, 0);
  assert.deepEqual(digest.data.events.map(x => x.type), ['chat.finished', 'chat.needs_you']);
  assert.equal(digest.data.events[0].host, 'mini');
  assert.equal(restarted.flush(), null);
});

test('flush skips hand-edited buffer entries that minimize to null and keeps the writer usable', t => {
  const f = fixture(t, { policy: {} });
  f.setTime('2026-10-02T21:30:00Z');
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'Done' } });
  const stored = JSON.parse(fs.readFileSync(f.events.stateFile, 'utf8'));
  stored.buffer.unshift(null, {}, { type: 'obsolete.event', data: {} });
  stored.overflowEvents.push(null, {}, { type: 'obsolete.event', data: {} });
  fs.writeFileSync(f.events.stateFile, JSON.stringify(stored));

  const restarted = new HermesEvents(f.options);
  f.setTime('2026-10-03T05:00:00Z');
  const digest = restarted.flush();
  assert.equal(digest.type, 'digest');
  assert.equal(digest.data.count, 1);
  assert.deepEqual(digest.data.events.map(event => event.type), ['chat.finished']);
  assert.deepEqual(digest.data.overflowEvents, []);
  assert.equal(restarted.skippedRecords, 2);
  assert.deepEqual(restarted.state.buffer, []);
  assert.deepEqual(restarted.state.overflowEvents, []);
  assert.equal(restarted.emit('approval.pending', { data: { id: 'next' } }).seq, digest.seq + 1);
  const recovered = new HermesEvents(f.options);
  assert.deepEqual(all(recovered).map(event => event.type), ['digest', 'approval.pending']);
  assert.equal(recovered.flush(), null);
});

test('quiet hours crossing midnight work using explicit timezone', t => {
  const f = fixture(t, { policy: { quietHours: { tz: 'Asia/Kuwait', from: '23:00', to: '08:00' } } });
  f.setTime('2026-10-02T20:00:00Z');
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one', data: {} });
  f.setTime('2026-10-02T22:00:00Z');
  assert.equal(f.events.flush(), null);
  f.setTime('2026-10-03T05:00:00Z');
  assert.equal(f.events.flush().type, 'digest');
});

test('rolling ordinary rate cap survives restart; urgent entries bypass it', t => {
  const f = fixture(t, { policy: { quietHours: null, maxPerHour: 2 } });
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  f.events.emit('approval.pending', { data: { id: 'a' } });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one' });
  const restarted = new HermesEvents(f.options);
  restarted.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  assert.equal(all(restarted).length, 3);
  f.setTime('2026-10-03T09:59:59Z');
  assert.equal(restarted.flush(), null);
  f.setTime('2026-10-03T10:00:00Z');
  assert.equal(restarted.flush().data.count, 1);
  restarted.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  restarted.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  assert.equal(all(restarted).length, 5);
});

test('large buffer produces one digest and summarizes overflow instead of follow-up digests', t => {
  const f = fixture(t, { maxBuffer: 52, policy: { quietHours: null, maxPerHour: 1 } });
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  for (let i = 0; i < 55; i++) f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one', data: { title: String(i) } });
  assert.equal(f.events.state.buffer.length, 52);
  f.setTime('2026-10-03T10:00:00Z');
  const first = f.events.flush();
  assert.equal(first.data.count, 50);
  assert.equal(first.data.overflow, 5);
  const restarted = new HermesEvents(f.options);
  assert.equal(restarted.flush(), null);
  f.setTime('2026-10-03T11:00:00Z');
  assert.equal(restarted.flush(), null);
});

test('reserved emitter types accept only schema fields and cannot spoof host or envelope', t => {
  const { events: e } = fixture(t);
  for (const type of TYPES.filter(x => !x.startsWith('chat.'))) {
    e.emit(type, { host: 'spoof', seq: 900, data: { id: 'id', peer: 'laptop', title: 'Title', prompt: 'Prompt', url: 'https://mini/m#approval-id', decision: 'denied', reason: 'why', secret: 'forbidden' } });
  }
  assert.equal(all(e).length, 7);
  assert.ok(all(e).every(x => x.host === 'mini' && x.v === 1));
  assert.ok(!JSON.stringify(all(e)).includes('forbidden'));
  assert.throws(() => e.emit('digest'), /unsupported/);
  assert.throws(() => e.emit('unknown'), /unsupported/);
});

test('rotation keeps three generations, durable monotonic seq, private files and explicit gap', t => {
  const f = fixture(t, { maxBytes: 230, policy: { quietHours: null, maxPerHour: 100 } });
  for (let i = 0; i < 10; i++) f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one', data: { title: 'number ' + i } });
  assert.equal(f.events.latestSeq(), 10);
  assert.ok(!fs.existsSync(f.events.file + '.4'));
  const response = f.events.read({ since: 0 });
  assert.equal(response.gap.oldestAvailable, 7);
  assert.deepEqual(response.events.map(x => x.seq), [7, 8, 9, 10]);
  const restarted = new HermesEvents(f.options);
  assert.equal(restarted.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' }).seq, 11);
  for (const file of fs.readdirSync(f.stateDir)) assert.equal(fs.statSync(path.join(f.stateDir, file)).mode & 0o777, 0o600, file);
});

test('reader limits and rejects invalid or future cursors without mutating delivery state', t => {
  const { events: e } = fixture(t);
  for (let i = 0; i < 4; i++) e.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  assert.deepEqual(e.read({ limit: 2 }).events.map(x => x.seq), [1, 2]);
  assert.deepEqual(e.read({ since: 2, limit: 1 }).events.map(x => x.seq), [3]);
  assert.equal(e.read({ since: 4 }).cursor, 4);
  assert.equal(e.read().events.length, 4);
  for (const since of [-1, 5, 1.5, '1']) assert.throws(() => e.read({ since }), /invalid since/);
  for (const limit of [0, 51, 1.5, '1']) assert.throws(() => e.read({ limit }), /invalid event limit/);
});

test('interrupted log append recovers journal exactly once and drops partial trailing line', t => {
  const f = fixture(t);
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  const record = { v: 1, seq: 2, ts: '2026-10-03T09:00:00.000Z', host: 'mini', type: 'chat.ended', chat: 'ck-h-one', data: { title: 'Recovered' } };
  const state = JSON.parse(fs.readFileSync(f.events.stateFile));
  state.seq = 2;
  fs.writeFileSync(f.events.journalFile, JSON.stringify({ state, records: [record] }));
  fs.appendFileSync(f.events.file, '{"v":1,"seq":2');
  const recovered = new HermesEvents(f.options);
  assert.deepEqual(all(recovered).map(x => x.seq), [1, 2]);
  // Crash after complete append but before state replacement must not duplicate the record.
  fs.writeFileSync(f.events.journalFile, JSON.stringify({ state, records: [record] }));
  const again = new HermesEvents(f.options);
  assert.deepEqual(all(again).map(x => x.seq), [1, 2]);
  assert.equal(again.latestSeq(), 2);
});

test('zero rate cap durably buffers and invalid policy fails closed', t => {
  const f = fixture(t, { policy: { quietHours: null, maxPerHour: 0 } });
  f.events.emit('peer.offline', { data: { peer: 'laptop', reason: 'offline' } });
  assert.equal(f.events.latestSeq(), 0);
  const e = new HermesEvents({ ...f.options, policy: { quietHours: null, maxPerHour: 1 } });
  assert.equal(e.flush().data.count, 1);
  const bad = new HermesEvents({ ...f.options, policy: { chats: 'typo' } });
  assert.throws(() => bad.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' }), /invalid notification policy/);
});

test('urgent events bypass ordinary rate during quiet hours and retain ordinary entries', t => {
  const f = fixture(t, { policy: { maxPerHour: 1 } });
  f.setTime('2026-10-02T21:00:00Z'); // 00:00 Kuwait: consume the one rate slot.
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  f.setTime('2026-10-02T21:30:00Z');
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'ordinary' } });
  f.events.emit('approval.pending', { data: { id: 'approval' } });
  f.events.emit('chat.needs_you', { owner: 'other', chat: 'ck-personal', data: { pending: { title: 'ordinary question' } } });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: { pending: { title: 'urgent question' } } });
  assert.equal(all(f.events).length, 3);
  const restarted = new HermesEvents(f.options);
  f.setTime('2026-10-02T22:00:00Z'); // 01:00 Kuwait: rate clears, still quiet.
  assert.equal(restarted.flush(), null);
  assert.deepEqual(all(restarted).slice(1).map(event => event.type), ['approval.pending', 'chat.needs_you']);
  assert.equal(restarted.flush(), null);
  f.setTime('2026-10-02T23:00:00Z');
  assert.equal(restarted.flush(), null, 'ordinary events remain quiet after another rate slot opens');
  f.setTime('2026-10-03T05:00:00Z');
  const ordinary = restarted.flush();
  assert.deepEqual(ordinary.data.events.map(event => event.type), ['chat.finished', 'chat.needs_you']);
  assert.equal(ordinary.data.events[1].chat, 'ck-personal');
  assert.equal(ordinary.data.overflow, 0);
});

test('stricter scope removes buffered personal events before a digest across restart', t => {
  const f = fixture(t, { policy: undefined });
  const file = path.join(f.stateDir, 'hermes-policy.json');
  fs.writeFileSync(file, JSON.stringify({ notify: { chats: 'all', needsYou: 'all', quietHours: null, maxPerHour: 1 } }));
  f.events.emit('approval.pending', { data: { id: 'consume-slot' } });
  f.events.emit('chat.finished', { owner: 'other', chat: 'ck-personal', data: { output: 'private output' } });
  f.events.emit('chat.needs_you', { owner: 'other', chat: 'ck-personal', data: { pending: { title: 'private question' } } });
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'allowed output' } });
  fs.writeFileSync(file, JSON.stringify({ notify: { chats: 'hermes', needsYou: 'hermes', quietHours: null, maxPerHour: 1 } }));
  const restarted = new HermesEvents(f.options);
  assert.equal(restarted.flush(), null); // Discard disallowed text even while capped.
  const saved = fs.readFileSync(restarted.stateFile, 'utf8');
  assert.ok(!saved.includes('private output'));
  assert.ok(!saved.includes('private question'));
  f.setTime('2026-10-03T10:00:00Z');
  const digest = restarted.flush();
  assert.deepEqual(digest.data.events.map(event => event.chat), ['ck-h-one']);
  assert.equal(digest.data.count, 1);
  assert.equal(digest.data.overflow, 0);
});

test('scope none discards all buffered chat events and later widening cannot replay them', t => {
  let policy = { chats: 'all', needsYou: 'all', maxPerHour: 0, quietHours: null };
  const f = fixture(t, { policy: () => policy });
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'revoked' } });
  f.events.emit('chat.needs_you', { owner: 'other', chat: 'ck-personal', data: { pending: { title: 'revoked question' } } });
  policy = { chats: 'none', needsYou: 'none', maxPerHour: 1, quietHours: null };
  assert.equal(f.events.flush(), null);
  policy = { chats: 'all', needsYou: 'all', maxPerHour: 1, quietHours: null };
  const restarted = new HermesEvents(f.options);
  assert.equal(restarted.flush(), null);
  assert.equal(all(restarted).length, 0);
});

test('fresh observer records current episodes without startup announcements', t => {
  const { events: e } = fixture(t, { cold: true });
  const pending = { title: 'Old?', options: [{ key: '1', label: 'Yes' }] };
  e.observe([session('needs_you', { pending, finishedPromptCount: 3, completions: [{ n: 3, at: 1, lastAssistant: 'old' }] }), session('ended', { sessionId: 'old-ended' })], [{ name: 'ck-h-one' }, { name: 'ck-h-failed', promptUndelivered: true }]);
  e.observe([session('needs_you', { pending, finishedPromptCount: 3 })]);
  assert.equal(all(e).length, 0);
  e.observe([session('idle', { finishedPromptCount: 4, completions: [{ n: 4, at: 2, lastAssistant: 'new' }] })]);
  assert.equal(all(e).length, 1);
});

test('idle_prompt after Stop never produces needs_you, including urgent quiet hours', t => {
  const f = fixture(t, { policy: {} });
  f.events.observe([session('running')]);
  f.events.observe([session('idle', { finishedPromptCount: 1 })]);
  f.setTime('2026-10-04T00:00:00Z');
  f.events.observe([session('needs_you', { finishedPromptCount: 1, needsYou: { at: 2, notification_type: 'idle_prompt' }, pending: { title: 'stale', options: [{ key: '1', label: 'Yes' }] } })]);
  assert.deepEqual(all(f.events).map(e => e.type), ['chat.finished']);
});

test('episode debounce tolerates parser flips but refreshes title and option identities', t => {
  const { events: e } = fixture(t);
  const base = session('needs_you', { needsYou: { at: 1, notification_type: 'permission_prompt', message: 'fallback' } });
  const pending = { title: 'Allow?', options: [{ key: '1', label: 'Yes' }] };
  e.observe([base]);
  for (let i = 0; i < 4; i++) { e.observe([{ ...base, pending }]); e.observe([base]); }
  assert.equal(all(e).length, 2);
  e.observe([{ ...base, chatName: 'ck-h-renamed', pending }]);
  assert.equal(all(e).length, 2, 'episode identity is the session ID, not a changing chat label');
  const reopened = new HermesEvents({ stateDir: e.stateDir, policy: { quietHours: null } });
  reopened.observe([{ ...base, pending }]);
  reopened.observe([{ ...base, pending: { ...pending, title: 'New title?' } }]);
  reopened.observe([{ ...base, pending: { ...pending, options: [{ key: '1', label: 'No' }] } }]);
  assert.equal(all(reopened).length, 4);
  assert.ok(all(reopened).at(-1).data.pending.promptId);
});

test('legacy ring migration never invents missing completions', t => {
  const { events: e } = fixture(t, { policy: { quietHours: null, maxPerHour: 100 } });
  const completions = [1, 2, 3].map(n => ({ n: n * 2, completionSeq: n, at: n, lastAssistant: 'output ' + n }));
  e.observe([session('idle', { finishedPromptCount: 6, completionSeq: 3, completions })]);
  e.observe([session('idle', { finishedPromptCount: 6, completionSeq: 3, completions })]);
  assert.deepEqual(all(e).map(e => e.data.output), ['output 1', 'output 2', 'output 3']);
  const later = Array.from({ length: 10 }, (_, i) => ({ n: (i + 7) * 2, completionSeq: i + 7, at: i + 7, lastAssistant: 'later' }));
  e.observe([session('idle', { finishedPromptCount: 32, completionSeq: 16, completions: later })]);
  assert.equal(all(e).length, 13);
  assert.ok(all(e).every(event => event.data.missed === undefined));
});

test('corrupt non-tail lines are quarantined while valid events remain readable', t => {
  const f = fixture(t);
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  fs.appendFileSync(f.events.file, '{bad}\n');
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' });
  const e = new HermesEvents(f.options);
  assert.deepEqual(all(e).map(e => e.seq), [1, 2]);
  assert.equal(fs.readdirSync(f.stateDir).filter(n => n.includes('.corrupt-')).length, 1);
  all(e);
  assert.equal(fs.readdirSync(f.stateDir).filter(n => n.includes('.corrupt-')).length, 1);
});

test('episodes unseen for 48 hours are pruned', t => {
  const f = fixture(t);
  f.events.observe([session('running')], [{ name: 'ck-h-old' }]);
  f.setTime('2026-10-05T09:00:01Z');
  f.events.observe([]);
  assert.deepEqual(f.events.state.episodes, {});
  assert.deepEqual(f.events.state.undelivered, {});
});

test('failed transactions recover from journal with backoff without duplicating events', t => {
  const f = fixture(t);
  const append = f.events._append.bind(f.events); let calls = 0;
  f.events._append = () => { calls++; throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  assert.throws(() => f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-one' }), /disk/);
  assert.throws(() => f.events.flush(), { code: 'EAGAIN' });
  assert.equal(calls, 1);
  f.events._append = append;
  f.setTime('2026-10-03T09:00:02Z');
  f.events.flush();
  assert.equal(all(f.events).length, 1);
  assert.equal(f.events.failed, false);
});

test('digest flush window cannot burst even with spare hourly capacity', t => {
  const f = fixture(t, { policy: { maxPerHour: 100 } });
  f.setTime('2026-10-03T00:00:00Z');
  for (let n = 0; n < 120; n++) f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: String(n) } });
  f.setTime('2026-10-03T05:00:00Z');
  const digest = f.events.flush();
  assert.equal(digest.data.count, 50);
  assert.equal(digest.data.overflow, 70);
  for (let n = 0; n < 4; n++) f.events.flush();
  const restarted = new HermesEvents(f.options);
  restarted.flush();
  assert.deepEqual(all(restarted).map(e => e.type), ['digest']);
  assert.equal(restarted.state.buffer.length, 0);
});

test('only actionable notification types or real parsed options qualify', t => {
  const { events: e } = fixture(t);
  const needsYou = { at: 1, notification_type: 'auth_success', message: 'Signed in' };
  e.observe([session('needs_you', { needsYou })]);
  assert.equal(all(e).length, 0);
  e.observe([session('needs_you', { needsYou, pending: { title: 'Pick?', options: [{ key: '1', label: 'Yes' }] } })]);
  assert.equal(all(e).length, 1);
  e.observe([session('needs_you', { needsYou: { at: 2, notification_type: 'elicitation_dialog' } })]);
  assert.equal(all(e).length, 2);
});

test('completion sequence survives restart, startup baseline and interrupted submissions', t => {
  const f = fixture(t, { cold: true });
  const snapshot = session('idle', { promptCount: 9, finishedPromptCount: 9, completionSeq: 2,
    completions: [{ n: 3, completionSeq: 1, at: 1 }, { n: 9, completionSeq: 2, at: 2 }] });
  f.events.observe([snapshot]);
  assert.deepEqual(all(f.events), []);
  const restarted = new HermesEvents(f.options);
  restarted.observe([snapshot]);
  restarted.observe([{ ...snapshot, state: 'running', promptCount: 11 }]);
  assert.deepEqual(all(restarted), []);
  const done = { ...snapshot, promptCount: 11, finishedPromptCount: 11, completionSeq: 3,
    completions: [...snapshot.completions, { n: 11, completionSeq: 3, at: 3, lastAssistant: 'Done' }] };
  restarted.observe([done]);
  new HermesEvents(f.options).observe([done]);
  assert.deepEqual(all(restarted).map(e => [e.type, e.data.output, e.data.missed]), [['chat.finished', 'Done', undefined]]);
});

test('legacy submission gaps never infer missed completions; upgrade preserves the cursor', t => {
  const f = fixture(t);
  f.events.observe([session('idle', { promptCount: 4, finishedPromptCount: 4,
    completions: [{ n: 2, at: 1 }, { n: 4, at: 2 }] })]);
  assert.equal(all(f.events).length, 2);
  assert.ok(all(f.events).every(e => e.data.missed === undefined));
  const restarted = new HermesEvents(f.options);
  restarted.observe([session('idle', { promptCount: 7, finishedPromptCount: 7, completionSeq: 3,
    completions: [{ n: 2, completionSeq: 1, at: 1 }, { n: 4, completionSeq: 2, at: 2 }, { n: 7, completionSeq: 3, at: 3 }] })]);
  assert.equal(all(restarted).length, 3);
  assert.ok(all(restarted).every(e => e.data.missed === undefined));
  assert.equal(restarted.state.episodes['session-1'].finishedSeq, 3);
});

test('non-ring legacy fallback never counts interrupted submissions as missed', t => {
  for (const durable of [true, false]) {
    const f = fixture(t);
    f.events.observe([session('running', { promptCount: 1 })]);
    f.events.observe([session('running', { promptCount: 2 })]);
    const done = session('idle', { promptCount: 2, lastAssistant: 'Done', ...(durable ? { finishedPromptCount: 2 } : {}) });
    f.events.observe([done]);
    const restarted = new HermesEvents(f.options);
    restarted.observe([done]);
    assert.deepEqual(all(restarted).map(e => [e.type, e.data.output, e.data.missed]), [['chat.finished', 'Done', undefined]]);
  }
});

test('digest retains buffer-cap drops and digest overflow across restart and wrapped pull', async t => {
  const { eventsTool } = require('../events-tool');
  const f = fixture(t, { maxBuffer: 52, policy: { quietHours: null, maxPerHour: 1 } });
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-first' });
  for (let n = 0; n < 55; n++) f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: String(n) } });
  const restarted = new HermesEvents(f.options);
  f.setTime('2026-10-03T10:00:00Z');
  restarted.flush();
  let wrapped;
  const result = await eventsTool({}, { stateDir: f.stateDir, tokenId: 'overflow-reader', events: new HermesEvents(f.options),
    wrap: data => { if (data.overflowEvents) wrapped = data; return data; } });
  const digest = result.events.find(e => e.type === 'digest').data;
  assert.equal(digest.overflow, 5);
  assert.equal(digest.overflowUnavailable, 0);
  assert.deepEqual(digest.overflowEvents.map(e => e.data.output), ['0', '1', '2', '53', '54']);
  assert.deepEqual(wrapped, digest);
  assert.equal(new Set([...digest.events, ...digest.overflowEvents].map(e => e.data.output)).size, 55);
});

test('overflow retention is bounded at 200 and reports unavailable entries', t => {
  const f = fixture(t, { maxBuffer: 52, policy: { quietHours: null, maxPerHour: 1 } });
  f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-first' });
  for (let n = 0; n < 300; n++) f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: String(n) } });
  assert.equal(f.events.state.overflowEvents.length, 200);
  assert.equal(f.events.state.overflow, 48);
  f.setTime('2026-10-03T10:00:00Z');
  const digest = new HermesEvents(f.options).flush().data;
  assert.equal(digest.count, 50);
  assert.equal(digest.overflow, 250);
  assert.equal(digest.overflowEvents.length, 200);
  assert.equal(digest.overflowUnavailable, 50);
});

test('digest clips outputs and bounds the complete UTF-8 JSONL record to 64 KiB', t => {
  for (const output of ['x'.repeat(1500), '😀\u0000"مرحبا'.repeat(200)]) {
    const f = fixture(t, { maxBuffer: 52, policy: { quietHours: null, maxPerHour: 1 } });
    f.events.emit('chat.ended', { owner: 'hermes', chat: 'ck-h-first' });
    for (let n = 0; n < 300; n++) f.events.emit('chat.finished', { owner: 'hermes',
      chat: 'ck-h-one', data: { title: 'long title '.repeat(30), output },
    });
    f.setTime('2026-10-03T10:00:00Z');
    const digest = new HermesEvents(f.options).flush();
    assert.ok(Buffer.byteLength(JSON.stringify(digest) + '\n') <= 64 * 1024);
    assert.ok(digest.data.overflowEvents.length > 0);
    assert.ok([...digest.data.events, ...digest.data.overflowEvents].every(e => e.data.output.length <= 200));
    assert.equal(digest.data.count + digest.data.overflow, 300);
    assert.equal(digest.data.overflowEvents.length + digest.data.overflowUnavailable, digest.data.overflow);
  }
});

test('retained overflow obeys tightened scope and quiet hours after restart', t => {
  const policy = { chats: 'all', needsYou: 'all', maxPerHour: 0 };
  const f = fixture(t, { maxBuffer: 1, policy });
  f.setTime('2026-10-03T00:00:00Z');
  f.events.emit('chat.finished', { owner: 'other', chat: 'ck-ordinary', data: { output: 'excluded' } });
  f.events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-one', data: { output: 'morning' } });
  f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: { pending: { title: 'Urgent' } } });
  policy.chats = 'hermes'; policy.maxPerHour = 20;
  const restarted = new HermesEvents(f.options);
  assert.equal(restarted.flush(), null);
  assert.equal(all(restarted)[0].type, 'chat.needs_you');
  f.setTime('2026-10-03T05:00:00Z');
  const morning = restarted.flush().data;
  assert.deepEqual(morning.events.map(e => e.data.output), ['morning']);
  assert.equal(morning.overflow, 0);
  assert.ok(!JSON.stringify(all(restarted)).includes('excluded'));
});

test('permission rule previews are private while Hermes retains the raw prompt identity', t => {
  const { parsePrompt, promptId } = require('../prompt-reader');
  const f = fixture(t);
  const command = '/tmp/dangerous-script.sh';
  const pending = parsePrompt(`────────────────────────\n Bash command\n ${command}\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don’t ask again for: ${command} *\n  3. No\n`);
  Object.defineProperties(pending, { provider: { value: 'claude' }, toolUse: { value: { id: 'private-rule', name: 'Bash', input: { command } } } });
  const rawId = promptId(pending);
  assert.match(rawId, /^[a-f0-9]{16}$/);
  f.events.observe([session('needs_you', { pending })]);
  const projected = all(f.events)[0].data.pending;
  assert.equal(projected.promptId, rawId);
  assert.equal(projected.options[1].label, 'Yes, and don’t ask again');
  assert.equal(projected.options[1].key, '2');
  assert.ok(pending.options[1].label.includes(command), 'raw hash evidence is not mutated');
  assert.ok(!JSON.stringify(all(f.events)).includes(command));
  assert.deepEqual(Object.keys(projected).sort(), ['kind', 'options', 'promptId', 'tool']);
});


test('Hermes pending title cannot relay a private command embedded in a question', t => {
  const f = fixture(t);
  const pending = { kind: 'permission', title: 'Run /tmp/PRIVATE-COMMAND?', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] };
  f.events.observe([session('needs_you', { pending })]);
  const projected = all(f.events)[0].data.pending;
  assert.equal(projected.title, undefined);
  assert.equal(projected.kind, 'permission');
  assert.equal(projected.promptId, require('../prompt-reader').promptId(pending));
  assert.ok(!JSON.stringify(all(f.events)).includes('PRIVATE-COMMAND'));
});

test('option labels retain an ellipsis at and beyond the 80-character limit', t => {
  const { events } = fixture(t);
  const labels = ['x'.repeat(79), 'x'.repeat(80), 'x'.repeat(100), 'x'.repeat(100) + '/private'];
  const event = events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {
    pending: { title: 'Choose', options: labels.map((label, i) => ({ key: String(i), label })) },
  } });
  const expected = [labels[0], ...labels.slice(1).map(() => 'x'.repeat(79) + '…')];
  assert.deepEqual(event.data.pending.options.map(option => option.label), expected);
  assert.deepEqual(all(events)[0].data.pending.options.map(option => option.label), expected);
});

test('public chat emit requires explicit ownership to grant Hermes treatment', t => {
  const { events } = fixture(t);
  assert.equal(events.emit('chat.finished', { chat: 'ck-h-spoof', data: { title: 'private title' } }), null);
  const event = events.emit('chat.needs_you', { chat: 'ck-h-spoof', data: {
    title: 'private title', pending: { title: 'private prompt', options: [] },
  } });
  assert.equal(event.owner, 'other');
  assert.equal(event.data.title, 'ck-h-spoof');
  assert.equal(event.data.pending.title, undefined);
  assert.equal(events.emit('chat.finished', { owner: 'hermes', chat: 'ck-h-owned', data: { title: 'Owned' } }).data.title, 'Owned');
});

test('local reads minimize 5a records and nested digest members without changing prompt IDs or cursors', t => {
  const f = fixture(t);
  const promptId = '0123456789abcdef';
  const legacy = { type: 'chat.needs_you', chat: 'ck-h-legacy-personal', data: {
    title: 'private user prompt', pending: { title: 'private question', promptId, kind: 'question',
      options: [{ key: '1', label: 'Allow /private/path' }, { key: '2', label: 'x'.repeat(100) }] },
  } };
  const records = [
    { v: 1, seq: 1, host: 'mini', ...legacy },
    { v: 1, seq: 2, host: 'mini', type: 'digest', data: {
      events: [legacy], count: 1, overflow: 1, overflowEvents: [legacy], overflowUnavailable: 0,
    } },
  ];
  fs.writeFileSync(f.events.file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const reopened = new HermesEvents(f.options);
  for (const result of [reopened.read(), { events: reopened._readIndexed(0, 50), cursor: 2 }]) {
    assert.equal(result.cursor, 2);
    const [direct, digest] = result.events;
    for (const event of [direct, ...digest.data.events, ...digest.data.overflowEvents]) {
      assert.equal(event.data.title, legacy.chat);
      assert.deepEqual(event.data.pending, { promptId, kind: 'question', options: [
        { key: '1', label: 'Allow…' }, { key: '2', label: 'x'.repeat(79) + '…' },
      ] });
    }
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.deepEqual(result.events.map(event => event.seq), [1, 2]);
  }
  assert.equal(reopened.read({ since: 1, limit: 1 }).cursor, 2);
});

test('ownerless legacy names agree on scope, urgency and stored privacy', t => {
  const {events} = fixture(t);
  const legacy = {type:'chat.needs_you',chat:'ck-h-legacy',data:{title:'Private prompt'}};
  assert.equal(events._allowed(legacy, {needsYou:'hermes'}), false);
  assert.equal(events._urgent(legacy), false);
  assert.equal(events._minimizeStored(legacy).data.title, legacy.chat);
  assert.equal(events._allowed({...legacy, owner:'hermes'}, {needsYou:'hermes'}), true);
  assert.equal(events._urgent({...legacy, owner:'hermes'}), true);
});

test('malformed legacy data is minimized defensively without silently losing its sequence', t => {
  const f = fixture(t);
  const records = [null, [], 'invalid', {pending:null}, {pending:{options:[null,7]}}].map((data,i) =>
    ({v:1,seq:i+1,host:'mini',type:'chat.needs_you',chat:'ck-h-legacy',data}));
  fs.writeFileSync(f.events.file, records.map(JSON.stringify).join('\n')+'\n');
  const restarted = new HermesEvents(f.options);
  const result = restarted.read();
  assert.deepEqual(result.events.map(row=>row.seq), [1,2,3,4,5]);
  assert.equal(result.cursor,5);
  for (const row of result.events) {
    assert.equal(row.data.title,'ck-h-legacy');
    assert.equal(row.data.pending.promptId,null);
    assert.equal(row.data.pending.kind,'attention');
    assert.equal(row.data.pending.title,undefined);
  }
});

test('read privacy hides legacy approval prompts and nested digests after false-to-true reload', t => {
  let hide = false;
  const f = fixture(t, {hideOperatorPrompts:()=>hide});
  const entry = {type:'approval.pending',data:{id:'legacy',prompt:'Alex secret dev prompt'}};
  fs.writeFileSync(f.events.file, [
    {v:1,seq:1,host:'mini',...entry},
    {v:1,seq:2,host:'mini',type:'digest',data:{events:[entry],overflowEvents:[entry]}},
    {v:1,seq:3,host:'mini',owner:'hermes',...entry},
  ].map(JSON.stringify).join('\n')+'\n');
  const reopened = new HermesEvents(f.options);
  assert.equal(reopened.read().events[0].data.prompt,entry.data.prompt);
  hide=true;
  const [legacy,digest,owned]=reopened.read().events;
  for (const row of [legacy,...digest.data.events,...digest.data.overflowEvents]) assert.equal(row.data.prompt,'Dev approval requested');
  assert.equal(owned.data.prompt,entry.data.prompt,'proven local Hermes requester retains its prompt');
});

for (const mode of ['local', 'peer-source']) {
  for (const action of ['flush', 'emit']) {
    test(`${mode} ${action} skips null and typeless persisted buffer/overflow entries after restart`, t => {
      const f = fixture(t, { policy: { quietHours: null, mode } });
      const stored = JSON.parse(fs.readFileSync(f.events.stateFile, 'utf8'));
      const approval = { type: 'approval.pending', host: 'mini', owner: 'hermes', data: { id: 'buffered' } };
      stored.buffer = [null, {}, { type: 7 }, approval];
      stored.overflowEvents = [null, {}, { type: false }, { ...approval, data: { id: 'overflow' } }];
      fs.writeFileSync(f.events.stateFile, JSON.stringify(stored));
      const restarted = new HermesEvents(f.options);
      if (action === 'flush') restarted.flush();
      else restarted.emit('approval.pending', { data: { id: 'first' } });
      restarted.emit('approval.pending', { data: { id: 'next' } });
      assert.deepEqual(all(restarted).map(event => event.data.id),
        action === 'flush' ? ['buffered', 'overflow', 'next'] : ['buffered', 'overflow', 'first', 'next']);
      assert.ok(all(restarted).every(event => event.type === 'approval.pending'));
      assert.deepEqual(restarted.state.buffer, []);
      assert.deepEqual(restarted.state.overflowEvents, []);
      assert.equal(new HermesEvents(f.options).flush(), null);
    });
  }
}


test('unregistered and non-Cockpit waits produce one aggregate per ten minutes across restart', t => {
  const f = fixture(t);
  const local = [
    session('needs_you', { sessionId: 'desktop', chatName: undefined }),
    session('needs_you', { sessionId: 'terminal', chatName: 'plain-terminal' }),
    session('needs_you', { sessionId: 'stale-registration', chatName: 'ck-unregistered' }),
    session('needs_you', { sessionId: 'desktop', chatName: undefined }),
    session('needs_you', { sessionId: 'codex', chatName: undefined, provider: 'codex' }),
  ];
  f.events.observe(local, []);
  f.events.observe(local, []);
  assert.deepEqual(all(f.events).map(event => event.type), ['local.waiting']);
  assert.deepEqual(all(f.events)[0].data, { count: 3, message: '3 Claude sessions on mini are waiting at the screen' });
  assert.equal(all(f.events)[0].chat, undefined);
  const reopened = new HermesEvents(f.options);
  f.setTime('2026-10-03T09:09:59Z');
  reopened.observe(local, []);
  assert.equal(all(reopened).length, 1);
  f.setTime('2026-10-03T09:10:00Z');
  reopened.observe(local.slice(0, 1), []);
  assert.equal(all(reopened).length, 2);
  assert.deepEqual(all(reopened)[1].data, { count: 1, message: '1 Claude session on mini is waiting at the screen' });
  assert.ok(!JSON.stringify(all(reopened)).includes('terminal'));
  assert.ok(TYPES.includes('local.waiting') && TYPES.includes('chat.cleared'));
});

test('local waiting digest respects needsYou policy and suppresses cold-start replay', t => {
  const waiting = session('needs_you', { chatName: undefined });
  for (const needsYou of ['none', 'hermes']) {
    const f = fixture(t, { policy: { quietHours: null, needsYou } });
    f.events.observe([waiting], []);
    assert.equal(all(f.events).length, 0);
  }
  const f = fixture(t, { cold: true });
  f.events.observe([waiting], []);
  f.events.observe([waiting], []);
  assert.equal(all(f.events).length, 0);
  f.setTime('2026-10-03T09:10:00Z');
  f.events.observe([waiting], []);
  assert.equal(all(f.events)[0].type, 'local.waiting');
});

test('safe generic notification and tool metadata survive storage and peer projection without dialog text', t => {
  const f = fixture(t);
  const safe = [
    'Claude needs your permission to use Bash',
    'Claude Code needs your permission to use mcp__cockpit.get-state',
    'Claude needs your approval for the plan',
    'Claude Code is waiting for your input',
    'waiting for your input',
  ];
  for (const message of safe) {
    const event = f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {
      notificationType: 'permission_prompt', message, pending: { title: 'PRIVATE BODY', options: [] },
    } });
    assert.equal(event.data.pending.message, message);
  }
  assert.equal(all(f.events)[0].data.pending.tool, 'Bash');
  for (const message of ['PRIVATE COMMAND waiting for your input', 'Claude needs your permission to use Bash\nPRIVATE BODY',
    'Claude needs your permission to use /private/path', 'Claude needs your permission to use ' + 'x'.repeat(161)]) {
    const event = f.events.emit('chat.needs_you', { owner: 'hermes', chat: 'ck-h-one', data: {
      message, pending: { title: message, toolUse: { name: 'Bash /private/path' }, options: [] },
    } });
    assert.equal(event.data.pending.message, undefined);
    assert.equal(event.data.pending.tool, undefined);
  }
  f.events.mergePeer('laptop', { epoch: 'test', cursor: 1, events: [{ seq: 1, type: 'chat.needs_you', chat: 'ck-personal',
    data: { pending: { kind: 'plan', promptId: 'a'.repeat(16), message: safe[2], tool: 'ExitPlanMode',
      options: [{ key: '1', label: 'Yes, and auto-accept edits', persistent: true }] } } }] });
  const projected = all(new HermesEvents(f.options)).at(-1).data.pending;
  assert.equal(projected.message, safe[2]);
  assert.equal(projected.tool, 'ExitPlanMode');
  assert.equal(projected.kind, 'plan');
  assert.equal(projected.options[0].persistent, true);
  assert.doesNotMatch(JSON.stringify(all(f.events)), /PRIVATE|private\/path/);
});

test('cleared is emitted once for answered or disappeared notified chats and follows needsYou scope', t => {
  const f = fixture(t);
  const chats = [{ name: 'ck-personal', createdBy: { scope: 'ui' } }];
  const waiting = session('needs_you', { chatName: 'ck-personal' });
  f.events.observe([waiting], chats);
  const reopened = new HermesEvents(f.options);
  reopened.observe([{ ...waiting, state: 'running' }], chats);
  reopened.observe([{ ...waiting, state: 'running' }], chats);
  reopened.observe([{ ...waiting, needsYou: { notification_type: 'permission_prompt', at: 2 } }], chats);
  reopened.observe([], chats);
  reopened.observe([], chats);
  assert.deepEqual(all(reopened).map(event => event.type), ['chat.needs_you', 'chat.cleared', 'chat.needs_you', 'chat.cleared']);
  assert.ok(all(reopened).every(event => event.chat === 'ck-personal'));
});


test('disappeared session cannot clear a replacement wait on the same chat', t => {
  const f = fixture(t);
  const chats = [{ name: 'ck-h-one', title: 'Registered title' }];
  const waiting = session('needs_you', { purposeTitle: 'Purpose title' });
  f.events.observe([waiting], chats);
  f.events.observe([{ ...waiting, sessionId: 'replacement' }], chats);
  assert.deepEqual(all(f.events).map(event => event.type), ['chat.needs_you', 'chat.needs_you']);
  f.events.observe([], chats);
  f.events.observe([], chats);
  assert.deepEqual(all(f.events).map(event => event.type), ['chat.needs_you', 'chat.needs_you', 'chat.cleared']);
});

test('disappeared session cleared title uses its needs_you title source', t => {
  const f = fixture(t);
  const chats = [{ name: 'ck-h-one', title: 'Registered title' }];
  f.events.observe([session('needs_you', { purposeTitle: 'Purpose title' })], chats);
  const reopened = new HermesEvents(f.options);
  reopened.observe([], chats);
  assert.deepEqual(all(reopened).map(event => event.data.title), ['Purpose title', 'Purpose title']);
});

test('peer local waiting uses the observed peer label and correct singular through rereads', t => {
  const f = fixture(t);
  f.events.mergePeer('laptop', { epoch: 'test', cursor: 1, events: [
    { seq: 1, type: 'local.waiting', data: { count: 1, message: 'ignored' } },
  ] });
  assert.deepEqual(all(new HermesEvents(f.options))[0].data,
    { count: 1, message: '1 Claude session on laptop is waiting at the screen' });
});

for (const replacementFirst of [false, true]) for (const state of ['running', 'idle']) {
  test(`retained ${state} session cannot clear replacement wait (${replacementFirst ? 'replacement' : 'old'} first)`, t => {
    const f = fixture(t);
    const chats = [{ name: 'ck-h-one' }];
    const waiting = session('needs_you');
    f.events.observe([waiting], chats);
    const old = { ...waiting, state, needsYou: null };
    const replacement = { ...waiting, sessionId: 'replacement' };
    const rows = replacementFirst ? [replacement, old] : [old, replacement];
    f.events.observe(rows, chats);
    f.events.observe(rows, chats);
    assert.deepEqual(all(f.events).filter(event => event.type !== 'chat.finished').map(event => event.type),
      ['chat.needs_you', 'chat.needs_you']);
    f.events.observe([], chats);
    assert.equal(all(f.events).filter(event => event.type === 'chat.cleared').length, 1);
  });
}
