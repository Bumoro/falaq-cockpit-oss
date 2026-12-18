'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const { ckList } = require('./_chat-list.js')(vm.createContext({}));
const now = Date.now();
const sections = cards => Object.fromEntries(cards.map(card => [(card.host || '') + '/' + (card.chat?.name || card.sessionId), ckList.section(card)]));

test('one section per card: needs you wins for any live session, ended always wins', () => {
  const cards = ckList.build({ hosts: [{ alias: 'laptop' }, { alias: 'mini' }],
    chats: [{ host: 'laptop', name: 'ck-a', alive: true }, { host: 'mini', name: 'ck-a', alive: true }, { host: 'laptop', name: 'ck-dead', alive: false }, { host: 'laptop', name: 'ck-shut', alive: false, closed: 1 }],
    sessions: [{ host: 'laptop', sessionId: 's1', chatName: 'ck-a', state: 'needs_you', lastActivityAt: now }, { host: 'laptop', sessionId: 's2', state: 'running', lastActivityAt: now },
      { host: 'mini', sessionId: 's3', state: 'needs_you', lastActivityAt: now }, { host: 'laptop', sessionId: 's4', chatName: 'ck-dead', state: 'needs_you' }, { host: 'mini', sessionId: 's5', state: 'ended' }] });
  assert.deepEqual(sections(cards), { 'laptop/ck-a': 'needs', 'mini/ck-a': 'active', 'laptop/ck-dead': 'ended', 'laptop/s2': 'external', 'mini/s3': 'needs', 'mini/s5': 'ended' });
});

test('a leftover session of a closed Cockpit chat is no card; one with a live pane still shows', () => {
  const session = (sessionId, extra) => ({ host: 'mini', sessionId, state: 'idle', ...extra });
  const sessions = [session('closed', { chatName: 'ck-shut', chatAlive: false }), session('orphan', { chatName: 'ck-lost', chatAlive: true, state: 'needs_you' }), session('desk', { chatAlive: false })];
  for (const chats of [[], [{ host: 'mini', name: 'ck-shut', closed: 1, alive: false }]])
    assert.deepEqual(sections(ckList.build({ hosts: [{ alias: 'mini' }], sessions, chats })), { 'mini/orphan': 'needs', 'mini/desk': 'external' }, 'same with and without the closed list');
});

test('titles: purpose, then chat title, then a name that says which agent and where', () => {
  assert.equal(ckList.title({ purposeTitle: 'Purpose', chat: { title: 'Typed' } }), 'Purpose');
  assert.equal(ckList.title({ chat: { title: 'Typed' } }), 'Typed');
  assert.equal(ckList.title({ host: 'mini', cwd: '/Users/omar' }), 'Claude session · mini');
  assert.equal(ckList.title({ provider: 'codex', host: 'mini', cwd: '/Users/omar/shop/' }), 'Codex session · shop');
  assert.equal(ckList.title({}), 'Claude session · this Mac');
  const [card] = ckList.build({ hosts: [{ alias: 'mini' }], sessions: [{ host: 'mini', sessionId: 's', state: 'idle' }] });
  assert.equal(ckList.title({ ...card, host: null }), 'Claude session · mini', 'the thread keeps the list name');
});

test('ended and topics are newest first', () => {
  const card = (id, at, extra) => ({ sessionId: id, controlled: true, _d: 'idle', lastActivityAt: at, ...extra });
  const groups = ckList.group([card('a', 1, { _d: 'ended' }), card('b', 3, { _d: 'dead' }), card('c', 2, { client: 'X' }), card('d', 5), card('e', 9, { client: 'X' })]);
  assert.equal(groups.ended.map(c => c.sessionId).join(), 'b,a');
  assert.equal(groups.topics.map(t => t.name + ':' + t.cards.map(c => c.sessionId)).join(' '), 'X:e,c Other:d');
});

test('signed-out note: Claude\'s own notice only', () => {
  const note = 'Claude is signed out on mini. Run /login there.';
  assert.equal(ckList.signedOutNote('Login reached its time limit · Please run /login', 'mini'), note);
  assert.equal(ckList.signedOutNote('> \n  ? for shortcuts          Not logged in · Run /login', 'mini'), note);
  assert.equal(ckList.signedOutNote('He saw "Not logged in · Run /login" and asked why.', 'mini'), '');
  assert.equal(ckList.signedOutNote('', 'mini'), '');
});

test('all three pages load the module and keep no list rules of their own', () => {
  for (const page of ['mobile', 'live', 'chat']) {
    const html = fs.readFileSync(path.join(root, 'src', page + '.html'), 'utf8');
    assert.match(html, /<script src="\/chat-list\.js"><\/script>/);
    assert.match(html, /ckList\.build\(/);
    assert.doesNotMatch(html, /legacyMatch|agyMatch|function displayState/);
  }
});

test('/chat polls one at a time and runs a tick that was asked for meanwhile', async () => {
  const html = fs.readFileSync(path.join(root, 'src', 'chat.html'), 'utf8'), start = html.indexOf('let tickStarted=0'), waiting = [];
  const ctx = vm.createContext({ TOKEN: 't', NAME: '', failCount: 0, Date, answeredPending: new Map(), setOffline() {}, renderSidebar() {}, renderPicker() {}, setInterval() {}, loadChats: () => new Promise(resolve => waiting.push(resolve)) });
  vm.runInContext(html.slice(start, html.indexOf('function setOffline(', start)), ctx);
  const first = ctx.tick(); ctx.tick(); ctx.tick();
  assert.equal(waiting.length, 1);
  waiting[0]({ sessions: [], chats: [], cards: [] }); await first;
  assert.equal(waiting.length, 2);
});

test('an answer hides only the question it was given to; a startup question has its own card', () => {
  const card = extra => ({ _d: 'needs_you', chat: { name: 'ck-a', alive: true }, needsYou: { at: 100 }, ...extra });
  assert.equal(ckList.unreadable(card({ answered: { at: 99 } })), true, 'a new question right after an approval');
  assert.equal(ckList.unreadable(card({ answered: { at: 101 } })), false);
  assert.equal(ckList.unreadable(card({ answered: { at: 101 }, needsYou: {} })), true);
  const resumed = card({ sessionId: 's', lastActivityAt: 50, chat: { name: 'ck-a', alive: true, resumedAt: 200, startupQuestion: 201 } });
  assert.deepEqual([ckList.atStartupQuestion(resumed), ckList.unreadable(resumed)], [true, false]);
});

test('V30: an ended chat asks nothing', () => {
  const { CkCards } = require('./_ck-page.js').ckPage().ctx;
  const card = extra => ({ _d: 'needs_you', state: 'needs_you', chat: { name: 'ck-a', alive: true }, needsYou: { at: 100 }, ...extra });
  assert.equal(ckList.unreadable(card()), true);
  for (const extra of [{ chat: { name: 'ck-a', alive: false } }, { state: 'dead' }, { state: 'ended' }]) {
    assert.equal(ckList.unreadable(card(extra)), false, JSON.stringify(extra));
    assert.equal(CkCards.html({ key: 'ck-a', pending: null, unreadable: ckList.unreadable(card(extra)) }), '', 'no asking card on /new');
  }
});

test('V41: the message limit is counted the way the server cuts', () => {
  const server = fs.readFileSync(path.join(root, fs.existsSync(path.join(root, 'src/chats.js')) ? 'src/chats.js' : 'chats.js'), 'utf8');
  assert.match(server, /const clean = String\(text\)\.replace\(\/\[\\r\\n\]\+\/g, ' '\)\.slice\(0, 4000\);/);
  for (const text of ['', 'a'.repeat(4000), 'ا'.repeat(4000), '😀'.repeat(2000), 'a\r\n\n'.repeat(2000)]) assert.equal(ckList.tooLong(text), '');
  for (const [text, count] of [['a'.repeat(4001), '4,001'], ['ا'.repeat(5012), '5,012'], ['😀'.repeat(2001), '4,002'], ['a\n'.repeat(2001), '4,002']]) {
    assert.equal(ckList.tooLong(text), `Too long: ${count} of 4,000 characters. Shorten it or send it in parts.`);
  }
});
