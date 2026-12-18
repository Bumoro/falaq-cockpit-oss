const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'src/live.html'), 'utf8');

test('terminal echo: single /frame fetch, no guard-bypassing refreshScreen timers', () => {
  assert.ok(html.includes('/frame'));
  assert.doesNotMatch(html, /setTimeout\(refreshScreen/);
  assert.match(html, /keydown'[^\n]*enqueueKey\(spec\)/);
  assert.doesNotMatch(html, /postTerm\(spec\)/);
  assert.match(html, /if\(panelRequest\)\{refreshPending=true;return;\}/);
  assert.match(html, /\[30,120,300\]/);
  assert.match(html, /if\(document\.hidden&&tickN%3\)return;/); // throttled, never skipped: beep + tab title run in background tabs
  assert.doesNotMatch(html, /if\(document\.hidden\)return;/);
  assert.match(html, /visibilitychange/);
});

function loadQueue({ hang = () => false } = {}) {
  const start = html.indexOf('async function postTerm(');
  const end = html.indexOf('function terminalFileBase64');
  const code = html.slice(start, end);
  const posts = [];
  const ctx = { openChat: 'c1', H: () => ({}), JSON, String, AbortController, clearTimeout, setTimeout: () => 0, refreshPanel() {},
    fetch: async (url, o) => { posts.push({ url, body: JSON.parse(o.body) }); if (hang(url)) return new Promise(() => {}); await new Promise(r => setImmediate(r)); return {}; } };
  vm.createContext(ctx);
  vm.runInContext(code + '\nthis.enqueueKey=enqueueKey;this.clearKeyQueue=clearKeyQueue;this.setChat=c=>{openChat=c};', ctx);
  return { ctx, posts };
}

test('key queue coalesces text, keeps order, one POST at a time', async () => {
  const { ctx, posts } = loadQueue();
  'hello'.split('').forEach(ch => ctx.enqueueKey({ t: 'text', v: ch }));
  ctx.enqueueKey({ t: 'key', v: 'Enter' });
  ctx.enqueueKey({ t: 'text', v: 'x' });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(posts.length <= 4);
  assert.deepStrictEqual(posts.map(p => p.body).filter(b => b.t === 'key'), [{ t: 'key', v: 'Enter' }]);
  const flat = posts.map(p => p.body.t === 'text' ? p.body.v : '<' + p.body.v + '>').join('');
  assert.strictEqual(flat, 'hello<Enter>x');
});

test('key queue sends nothing to a different chat after openChat changes', async () => {
  const { ctx, posts } = loadQueue();
  ctx.enqueueKey({ t: 'text', v: 'a' });
  ctx.enqueueKey({ t: 'key', v: 'Enter' });
  ctx.setChat('c2');
  await new Promise(r => setTimeout(r, 50));
  assert.ok(posts.every(p => p.url.includes('/c1/')) && posts.length <= 1);
});

test('a hung POST for one chat does not block typing after switching chats', async () => {
  const { ctx, posts } = loadQueue({ hang: url => url.includes('/c1/') });
  ctx.enqueueKey({ t: 'text', v: 'a' });           // c1's POST never settles
  ctx.clearKeyQueue(); ctx.setChat('c2');          // what openPanel() does on a switch
  ctx.enqueueKey({ t: 'text', v: 'b' }, 'c2');
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(posts.map(p => p.url.split('/')[3]), ['c1', 'c2']);
});
