'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { html, page } = require('./_mobile-page');

const LIST = ['fleetIsLocal', 'rowKey', 'sectionHtml', 'permissionLine', 'chatPreview', 'chatRow', 'chatListModel', 'chatAgo', 'initials', 'chatRowHtml', 'chatListHtml', 'renderChatList', 'cardColor'];
function list(extra = {}) {
  const nodes = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, { id, hidden: false, textContent: '' }); return nodes.get(id); };
  const writes = [];
  const h = page(LIST, { fleetHosts: [], openLinkedChat() {}, CARD_COLORS: [{ name: 'Teal', hex: '#168C89' }, { name: 'Gold', hex: '#9A7410' }], document: { getElementById: node, title: '' }, setHtml: (el, markup) => { if (el._html !== markup) { writes.push(markup); el._html = markup; } }, ...extra },
    ['const openSections=', 'let listCards=']);
  return { ...h, node, writes };
}
const now = Date.now();
const plain = value => JSON.parse(JSON.stringify(value)); // vm-realm arrays
const card = (name, extra = {}) => ({ controlled: true, chat: { name, title: name + ' title' }, provider: 'claude', _d: 'idle', lastActivityAt: now - 60000, ...extra });

test('needs_pinned_oldest_first_with_counts', () => {
  const { ctx } = list();
  const model = ctx.chatListModel([
    card('ck-new', { _d: 'needs_you', needsYou: { at: now - 1000 } }),
    card('ck-three', { _d: 'needs_you', needsYou: { at: now - 5000 }, questionCount: 3 }),
    card('ck-old', { _d: 'needs_you', needsYou: { at: now - 9000 } }),
    card('ck-idle'),
  ]);
  assert.deepEqual(plain(model.needs.map(r => [r.name, r.count])), [['ck-old', 1], ['ck-three', 3], ['ck-new', 1]]);
  assert.equal(model.total, 5);
  assert.deepEqual(plain(model.topics.flatMap(t => t.rows.map(r => r.name))), ['ck-idle'], 'a needs-you chat is not repeated in its topic');
});

test('topics_from_client_other_fallback', () => {
  const { ctx } = list();
  const model = ctx.chatListModel([
    card('ck-a', { client: 'Example-App', lastActivityAt: now - 50000 }),
    card('ck-b', { client: 'Falaq Pixel', lastActivityAt: now - 1000 }),
    card('ck-c', { client: 'Example-App', lastActivityAt: now - 2000 }),
    card('ck-d', { lastActivityAt: now - 3000 }),
  ]);
  assert.deepEqual(plain(model.topics.map(t => [t.name, t.rows.map(r => r.name).join()])),
    [['Falaq Pixel', 'ck-b'], ['Example-App', 'ck-c,ck-a'], ['Other', 'ck-d']], 'topics by newest activity, rows newest first');
  assert.equal(model.topics[1].rows[0].title, 'ck-c title');
  assert.equal(ctx.ckList.title({ purposeTitle: 'Purpose', chat: { title: 'Chat' } }), 'Purpose');
  assert.equal(ctx.ckList.title({ cwd: '/Users/x/work/acme-seo' }), 'Claude session · acme-seo');
});

test('ended_go_to_ended', () => {
  const { ctx, run, node } = list();
  const model = ctx.chatListModel([card('ck-live'), card('ck-dead', { _d: 'dead', chat: { name: 'ck-dead', title: 'ck-dead', alive: false } }), { sessionId: 's1', _d: 'ended', client: 'Example-App', purposeTitle: 'Finished audit', lastActivityAt: now - 9 }]);
  assert.deepEqual(plain(model.ended.map(r => r.title)), ['Finished audit', 'ck-dead']);
  run('renderChatList(' + JSON.stringify([card('ck-live'), { sessionId: 's1', _d: 'ended', purposeTitle: 'Finished audit' }]) + ')');
  const markup = node('chatList')._html;
  assert.match(markup, /<details class="chat-fold" id="section-ended"><summary>Ended \(1\)<\/summary>/, 'collapsed by default');
  assert.ok(markup.indexOf('ck-live title') < markup.indexOf('Ended (1)'));
});

test('title_shows_total', () => {
  const { run, ctx, node } = list();
  run('renderChatList(' + JSON.stringify([card('ck-a', { _d: 'needs_you', questionCount: 3 }), card('ck-b', { _d: 'needs_you' }), card('ck-c', { _d: 'needs_you', questionCount: 1 })]) + ')');
  assert.equal(ctx.document.title, '(5) Cockpit');
  assert.equal(node('needsTotal').textContent, '5');
  assert.equal(node('needsTotal').hidden, false);
  run('renderChatList([])');
  assert.equal(ctx.document.title, 'Cockpit');
  assert.equal(node('needsTotal').hidden, true);
});

test('rows_truncate_and_dir_auto', () => {
  const { ctx } = list();
  const row = ctx.chatRow(card('ck-ar', { purposeTitle: 'تقرير المبيعات الشهري للعميل ' + 'طويل '.repeat(40), lastPrompt: 'اكتب ملخص المبيعات', client: 'Falaq (home)' }));
  const markup = ctx.chatRowHtml(row);
  assert.match(markup, /<span class="chat-title" dir="auto">تقرير/);
  assert.match(markup, /<span class="chat-preview" dir="auto">You: اكتب/);
  for (const rule of ['.chat-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', '.chat-preview{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', '.chat-main{display:flex;flex-direction:column;justify-content:center;gap:2px;flex:1;min-width:0'])
    assert.ok(html.includes(rule), rule);
  assert.match(html, /html\{background:var\(--bg\);overflow-x:hidden\}/);
  assert.equal(ctx.chatRowHtml(ctx.chatRow(card('ck-x', { purposeTitle: '<img onerror=1>' }))).includes('<img'), false, 'titles are escaped');
  assert.match(markup, /class="chat-row" id="row-\/ck-ar" data-action="open-chat" data-row="\/ck-ar"/);
});

test('build_cards_keeps_client', () => {
  const { ckList } = page([]).ctx, sessions = [{ sessionId: 's', chatName: 'ck-a', client: 'Example-App', state: 'idle', questionCount: 2 }], chats = [{ name: 'ck-a', title: 'Chat title', alive: true }];
  const [built] = ckList.build({ sessions, chats });
  assert.equal(built.client, 'Example-App', 'topic comes from the session, never the chat title');
  assert.equal(built.questionCount, 2);
});

test('no_rerender_without_change', () => {
  const { run, writes } = list();
  const cards = JSON.stringify([card('ck-a', { client: 'Example-App' }), card('ck-b', { _d: 'needs_you' })]);
  run('renderChatList(' + cards + ')'); run('renderChatList(' + cards + ')'); run('renderChatList()');
  assert.equal(writes.length, 1, 'an unchanged tick writes nothing, so focus and scroll stay put');
  assert.match(html, /function setHtml\(el,html\)\{\n  if\(el\._html===html\)return;/);
});

test('rendering 30 rows stays under 16 ms', () => {
  const { ctx } = list();
  const cards = Array.from({ length: 30 }, (_, i) => card('ck-' + i, { client: 'Topic ' + (i % 4), _d: i < 3 ? 'needs_you' : 'idle', lastActivityAt: now - i * 60000 }));
  ctx.chatListHtml(ctx.chatListModel(cards), 0);
  const started = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) ctx.chatListHtml(ctx.chatListModel(cards), 1);
  const ms = Number(process.hrtime.bigint() - started) / 1e6 / 20;
  assert.ok(ms < 16, `${ms.toFixed(2)} ms per render`);
});
