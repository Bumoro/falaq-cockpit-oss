'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src', 'ck-store.js'), 'utf8');

const noPeers = url => url === '/api/fleet' ? { ok: false, status: 404 } : [];
function harness({ respond = noPeers } = {}) {
  let now = 0, nextId = 1;
  const timers = new Map(), streams = [], fetches = [], held = [];
  const schedule = (fn, ms, every) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every }); return id; };
  const clear = id => timers.delete(id);
  async function flush() { for (let i = 0; i < 50; i++) await Promise.resolve(); }
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every) t.at = now + t.every; else timers.delete(id);
      t.fn();
      await flush();
    }
    now = end;
    await flush();
  }
  class EventSource {
    constructor(url) { this.url = url; this.handlers = {}; this.closed = false; streams.push(this); }
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
    close() { this.closed = true; }
    emit(type, data) { for (const fn of this.handlers[type] || []) fn({ data: JSON.stringify(data) }); }
    fail() { this.onerror?.({}); }
  }
  let hold = false;
  const fetch = (url, options = {}) => {
    fetches.push({ url, options });
    const reply = () => url === '/api/token'
      ? { ok: true, status: 200, text: async () => 'tok' }
      : (r => r && r.status ? r : { ok: true, status: 200, json: async () => r })(respond(url, fetches.length));
    if (!hold) return Promise.resolve(reply());
    return new Promise(resolve => held.push(() => resolve(reply())));
  };
  const document = { hidden: false, handlers: [], addEventListener(type, fn) { if (type === 'visibilitychange') this.handlers.push(fn); } };
  const errors = [];
  const ctx = vm.createContext({ console: { error: (...args) => errors.push(args) }, document, EventSource, fetch, encodeURIComponent, JSON, Promise, Map, Set, Error, String, Array, Object,
    setTimeout: (fn, ms) => schedule(fn, ms, 0), clearTimeout: clear, setInterval: (fn, ms) => schedule(fn, ms, ms), clearInterval: clear });
  vm.runInContext(source, ctx);
  return {
    store: ctx.CkStore, document, errors, streams, fetches, advance, flush,
    stream: () => streams[streams.length - 1],
    urls: () => fetches.map(f => f.url).filter(u => u !== '/api/token'),
    holdFetches(on) { hold = on; },
    async release() { while (held.length) { held.shift()(); await flush(); } },
  };
}

test('a change event refetches only that topic, with the UI token', async () => {
  const h = harness();
  h.store.start({});
  h.stream().emit('hello', { v: 0, mac: 'laptop' });
  await h.flush();
  assert.equal(h.store.status(), 'live');
  h.fetches.length = 0;
  h.stream().emit('change', { topic: 'chats', v: 1 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats']);
  assert.equal(h.fetches[0].options.headers['x-cockpit-token'], 'tok');
  h.stream().emit('change', { topic: 'chat:ck-other', v: 2 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats'], 'an unwatched chat is ignored');
});

test('stream error switches to polling within 10 s and shows reconnecting', async () => {
  const h = harness();
  const seen = [];
  h.store.on('status', s => seen.push(s));
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.stream().fail();
  assert.equal(h.store.status(), 'reconnecting');
  for (let t = 0; t < 10000 && h.store.status() !== 'polling'; t += 500) {
    await h.advance(500);
    if (h.stream() && !h.stream().closed) h.stream().fail();
  }
  assert.equal(h.store.status(), 'polling');
  assert.deepEqual(seen, ['live', 'reconnecting', 'polling']);
  h.fetches.length = 0;
  await h.advance(5000);
  for (const s of h.streams) if (!s.closed) s.fail();
  assert.deepEqual(h.urls().sort(), ['/api/approvals', '/api/chats', '/api/fleet', '/api/sessions'], 'one poll every 5 s');
  h.fetches.length = 0;
  await h.advance(4900);
  assert.deepEqual(h.urls(), []);
});

test('stream comes back and polling stops; one change fetches its topic once', async () => {
  const h = harness();
  h.store.start({});
  h.stream().fail();
  await h.advance(6000);
  assert.equal(h.store.status(), 'polling');
  const back = h.streams.find(s => !s.closed);
  assert.ok(back, 'a reconnect attempt is open');
  back.emit('hello', { v: 3 });
  await h.flush();
  assert.equal(h.store.status(), 'live');
  h.fetches.length = 0;
  await h.advance(15000);
  assert.deepEqual(h.urls(), [], 'no polling once live');
  back.emit('change', { topic: 'approvals', v: 4 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/approvals']);
});

test('two quick changes for one topic cause one fetch in flight, then one more', async () => {
  const h = harness();
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.fetches.length = 0;
  h.holdFetches(true);
  for (let v = 1; v <= 4; v++) h.stream().emit('change', { topic: 'chats', v });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats']);
  h.holdFetches(false);
  await h.release();
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats', '/api/chats']);
});

test('messages topic merges by message id, never duplicates', async () => {
  const turn = (id, text) => ({ role: id.startsWith('u') ? 'you' : 'claude', ts: id, blocks: [{ type: 'text', text, id }] });
  let reply = [turn('u1', 'hi'), turn('a1', 'hello')];
  const h = harness({ respond: url => url === '/api/chats' ? [{ name: 'ck-abc', transcriptPath: '/tmp/x.jsonl' }] : url.includes('/messages') ? reply : [] });
  h.store.start({ chat: 'ck-abc' });
  assert.equal(h.stream().url, '/api/stream?chat=ck-abc');
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  assert.ok(h.urls().includes('/api/chats/ck-abc/messages?path=%2Ftmp%2Fx.jsonl'));
  assert.equal(h.store.get('chat:ck-abc').length, 2);
  h.stream().fail();
  await h.advance(1000);
  reply = [turn('u1', 'hi'), turn('a1', 'hello'), turn('u2', 'again')];
  h.stream().emit('hello', { v: 5 });
  await h.flush();
  h.stream().emit('change', { topic: 'chat:ck-abc', v: 6 });
  await h.flush();
  assert.deepEqual([...h.store.get('chat:ck-abc')].map(t => t.ts), ['u1', 'a1', 'u2']);
  reply = [turn('a1', 'hello'), turn('u2', 'again'), turn('a2', 'ok')];
  h.stream().emit('change', { topic: 'chat:ck-abc', v: 7 });
  await h.flush();
  assert.deepEqual([...h.store.get('chat:ck-abc')].map(t => t.ts), ['u1', 'a1', 'u2', 'a2'], 'earlier turns kept as the window slides');
});

test('switching chats reconnects for the new chat and re-reads every topic, catching changes made in the gap', async () => {
  let approvals = { approvals: [] };
  const h = harness({ respond: url => url === '/api/approvals' ? approvals : url === '/api/fleet' ? { ok: false, status: 404 } : [] });
  h.store.start({ chat: 'ck-one' });
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  const first = h.stream();
  h.fetches.length = 0;
  h.store.start({ chat: 'ck-two' });
  assert.ok(first.closed);
  assert.equal(h.stream().url, '/api/stream?chat=ck-two');
  approvals = { approvals: [{ id: 'new' }] };
  h.stream().emit('hello', { v: 1 });
  await h.flush();
  assert.ok(h.urls().includes('/api/chats/ck-two/messages'));
  assert.equal(h.store.get('approvals').approvals.length, 1, 'a change during the reconnect gap is picked up');
  h.store.start({ chat: 'ck-two' });
  assert.equal(h.streams.length, 2, 'same chat does not reconnect');
});

test('a chat switch whose new stream never answers still falls back to polling', async () => {
  const h = harness();
  h.store.start({ chat: 'ck-one' });
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.store.start({ chat: 'ck-two' });
  await h.advance(5000);
  assert.equal(h.store.status(), 'polling');
});

test('a failed read is retried on its own, backing off from 3 s, until it succeeds', async () => {
  let failures = 3;
  const h = harness({ respond: url => url === '/api/approvals' ? (failures-- > 0 ? { ok: false, status: 500 } : { approvals: [] }) : url === '/api/fleet' ? { ok: false, status: 404 } : [] });
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  const reads = () => h.urls().filter(u => u === '/api/approvals').length;
  assert.equal(reads(), 1);
  await h.advance(3000);
  assert.equal(reads(), 2);
  await h.advance(5900);
  assert.equal(reads(), 2, 'second retry waits 6 s');
  await h.advance(100);
  assert.equal(reads(), 3);
  await h.advance(12000);
  assert.equal(reads(), 4);
  assert.equal(JSON.stringify(h.store.get('approvals')), '{"approvals":[]}');
  await h.advance(60000);
  assert.equal(reads(), 4, 'no retries after success');
  assert.equal(h.store.status(), 'live');
});

test('on() notifies with the new value and can unsubscribe; a 403 refreshes the token once', async () => {
  let denied = 1;
  const h = harness({ respond: url => url === '/api/approvals' && denied-- > 0 ? { ok: false, status: 403 } : { approvals: [] } });
  const got = [];
  const off = h.store.on('approvals', v => got.push(v));
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  assert.equal(JSON.stringify(got), '[{"approvals":[]}]');
  assert.equal(h.fetches.filter(f => f.url === '/api/token').length, 2);
  off();
  await h.store.refresh('approvals');
  assert.equal(got.length, 1);
  assert.equal(JSON.stringify(h.store.get('approvals')), '{"approvals":[]}');
  assert.equal(h.store.get('nothing'), null);
});

test('a live store re-reads sessions every 30 s and nothing else', async () => {
  const h = harness();
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.fetches.length = 0;
  await h.advance(30000);
  assert.deepEqual(h.urls(), ['/api/sessions']);
});

test('a hidden tab closes its stream and a visible one reopens and catches up', async () => {
  const h = harness();
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.document.hidden = true;
  h.document.handlers.forEach(fn => fn());
  assert.ok(h.stream().closed);
  h.fetches.length = 0;
  await h.advance(60000);
  assert.deepEqual(h.urls(), [], 'no polling or reconnecting while hidden');
  assert.equal(h.streams.length, 1);
  h.document.hidden = false;
  h.document.handlers.forEach(fn => fn());
  assert.equal(h.streams.length, 2);
  assert.equal(h.store.status(), 'connecting', 'shown again: not live until the stream says hello');
  h.stream().emit('hello', { v: 1 });
  await h.flush();
  assert.deepEqual(h.urls().sort(), ['/api/approvals', '/api/chats', '/api/fleet', '/api/sessions']);
});

test('a local chat or session change also refreshes fleet when peers exist', async () => {
  const h = harness({ respond: url => url === '/api/fleet' ? { hosts: [] } : [] });
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.fetches.length = 0;
  h.stream().emit('change', { topic: 'chats', v: 1 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats', '/api/fleet']);
  h.fetches.length = 0;
  h.stream().emit('change', { topic: 'sessions', v: 2 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/sessions', '/api/fleet']);
});

test('without peers (fleet 404) a local change does not ask for fleet again', async () => {
  const h = harness({ respond: url => url === '/api/fleet' ? { ok: false, status: 404 } : [] });
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.fetches.length = 0;
  h.stream().emit('change', { topic: 'chats', v: 1 });
  await h.flush();
  assert.deepEqual(h.urls(), ['/api/chats']);
});

test('the watched chat is re-read once when its transcript path shows up later', async () => {
  let sessions = [];
  const h = harness({ respond: url => url === '/api/sessions' ? sessions : url.includes('/messages') ? (url.includes('path=') ? [{ role: 'you', ts: 't', blocks: [{ type: 'text', text: 'hi', id: 'u1' }] }] : []) : [] });
  h.store.start({ chat: 'ck-late' });
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  assert.deepEqual(h.urls().filter(u => u.includes('/messages')), ['/api/chats/ck-late/messages']);
  assert.equal(h.store.get('chat:ck-late').length, 0);
  h.fetches.length = 0;
  sessions = [{ chatName: 'ck-late', transcriptPath: '/tmp/late.jsonl', lastActivityAt: 1 }];
  h.stream().emit('change', { topic: 'sessions', v: 1 });
  await h.flush();
  assert.deepEqual(h.urls().filter(u => u.includes('/messages')), ['/api/chats/ck-late/messages?path=%2Ftmp%2Flate.jsonl']);
  assert.equal(h.store.get('chat:ck-late').length, 1);
  h.fetches.length = 0;
  h.stream().emit('change', { topic: 'sessions', v: 2 });
  await h.flush();
  assert.deepEqual(h.urls().filter(u => u.includes('/messages')), [], 'same path, no extra read');
});

test('status reads connecting until the first hello', async () => {
  const h = harness();
  assert.equal(h.store.status(), 'connecting');
  h.store.start({});
  assert.equal(h.store.status(), 'connecting');
  h.stream().fail();
  assert.equal(h.store.status(), 'reconnecting');
});

test('a tab that starts hidden opens no stream until shown, then falls back to polling if nothing answers', async () => {
  const h = harness();
  h.document.hidden = true;
  h.store.start({ chat: 'ck-one' });
  assert.equal(h.streams.length, 0);
  await h.advance(20000);
  assert.deepEqual(h.urls(), [], 'nothing fetched while hidden');
  h.document.hidden = false;
  h.document.handlers.forEach(fn => fn());
  assert.equal(h.stream().url, '/api/stream?chat=ck-one');
  await h.advance(5000);
  assert.equal(h.store.status(), 'polling');
});

test('the first read of a chat waits for both chats and sessions to learn its transcript', async () => {
  const h = harness({ respond: url => url === '/api/sessions' ? [{ chatName: 'ck-s', transcriptPath: '/tmp/s.jsonl' }] : url === '/api/fleet' ? { ok: false, status: 404 } : [] });
  h.store.start({ chat: 'ck-s' });
  await h.store.refresh('chat:ck-s');
  assert.deepEqual(h.urls().filter(u => u.includes('/messages')), ['/api/chats/ck-s/messages?path=%2Ftmp%2Fs.jsonl']);
});

test('a failed read stops retrying once its chat is no longer watched or the tab is hidden', async () => {
  const h = harness({ respond: url => url.includes('/messages') || url === '/api/approvals' ? { ok: false, status: 500 } : url === '/api/fleet' ? { ok: false, status: 404 } : [] });
  h.store.start({ chat: 'ck-one' });
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.store.start({ chat: 'ck-two' });
  h.stream().emit('hello', { v: 1 });
  await h.flush();
  h.fetches.length = 0;
  await h.advance(3000);
  assert.ok(!h.urls().some(u => u.includes('ck-one')), 'no retry for a chat that was left');
  h.document.hidden = true;
  h.document.handlers.forEach(fn => fn());
  h.fetches.length = 0;
  await h.advance(60000);
  assert.deepEqual(h.urls(), [], 'no retries while hidden');
});

test('nothing restarts in a hidden tab when reads settle after pause', async () => {
  const peers = url => url === '/api/approvals' ? { ok: false, status: 500 } : url === '/api/fleet' ? { hosts: [] } : [];
  const h = harness({ respond: peers });
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  h.holdFetches(true);
  h.stream().emit('change', { topic: 'approvals', v: 1 });
  h.stream().emit('change', { topic: 'chats', v: 2 });
  h.stream().emit('change', { topic: 'chats', v: 3 });
  await h.flush();
  h.document.hidden = true;
  h.document.handlers.forEach(fn => fn());
  h.holdFetches(false);
  await h.release();
  h.fetches.length = 0;
  await h.advance(60000);
  assert.deepEqual(h.urls(), [], 'no retry, fleet follow-up or queued read while hidden');
});

test('hello reads fleet once even when it answers before chats and sessions', async () => {
  const h = harness({ respond: url => url === '/api/fleet' ? { hosts: [] } : [] });
  h.store.start({});
  h.stream().emit('hello', { v: 0 });
  await h.flush();
  assert.equal(h.urls().filter(u => u === '/api/fleet').length, 1);
});

test('a throwing listener does not stop the others or fail the read', async () => {
  const h = harness();
  const got = [];
  h.store.on('chats', () => { throw new Error('bad listener'); });
  h.store.on('chats', value => got.push(value));
  h.store.start({});
  await h.store.refresh('chats');
  assert.equal(got.length, 1);
  assert.equal(h.errors.length, 1);
});

test('token() shares the cached UI token and follows a 403 refresh', async () => {
  let denied = 1, issued = 0;
  const h = harness({ respond: url => url === '/api/approvals' && denied-- > 0 ? { ok: false, status: 403 } : { approvals: [] } });
  assert.equal(await h.store.token(), 'tok');
  assert.equal(await h.store.token(), 'tok');
  issued = h.fetches.filter(f => f.url === '/api/token').length;
  assert.equal(issued, 1, 'second call uses the cache');
  await h.store.refresh('approvals');
  assert.equal(h.fetches.filter(f => f.url === '/api/token').length, 2, 'a 403 refreshed it');
  assert.equal(await h.store.token(), 'tok');
});

test('mac() is empty until the stream says hello, then names this Mac', async () => {
  const h = harness();
  assert.equal(h.store.mac(), '');
  h.store.start({});
  h.stream().emit('hello', { v: 0, mac: 'laptop' });
  assert.equal(h.store.mac(), 'laptop');
});

test('watching a live Codex chat refreshes rollout state without a Claude hook', async () => {
  const h = harness({ respond: url => url === '/api/chats' ? [{name:'ck-live', provider:'codex', alive:true}] : noPeers(url) });
  h.store.start({chat:'ck-live'});
  h.stream().emit('hello', {v:0});
  await h.flush();
  h.fetches.length = 0;
  await h.advance(5000);
  assert.deepEqual(h.urls(), ['/api/sessions']);
});
