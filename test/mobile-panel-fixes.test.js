'use strict';
// Panel round 1 (2026-12-06): regressions found by Codex/agy in the chat-style /m.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { html, source, fleetBlock } = require('./_mobile-page');

test('view-only rows keep the composer hidden across polls', () => {
  const h = fleetBlock();
  const codex = { controlled: false, provider: 'codex', chat: { name: 'ck-codex', title: 'Codex' }, _d: 'running', lastActivityAt: 1 };
  h.ctx.localCards = [codex];
  h.run('fleetRead(' + JSON.stringify(codex) + ')');
  assert.equal(h.node('fleetComposer').hidden, true);
  for (const at of [2, 3]) { h.ctx.localCards = [{ ...codex, lastActivityAt: at }]; h.run('refreshLocalPanel()'); }
  assert.equal(h.node('fleetComposer').hidden, true, 'two polls later the composer is still hidden');
  h.ctx.localCards = []; h.run('refreshLocalPanel()');
  assert.equal(h.node('fleetComposer').hidden, true, 'even when the card drops out of the list');
});

const QUESTIONS = [{ index: 0, header: 'Color', text: 'Which color?', multiSelect: false, allowsFreeText: true, options: [{ key: '1', label: 'Red' }, { key: '2', label: 'Green' }] }];
test('answer picks are kept per chat while another chat asks its own questions', () => {
  const h = fleetBlock();
  const open = (name, hash) => { h.ctx.p = { kind: 'choice', options: [], questions: QUESTIONS, questionsHash: hash }; h.run(`fleetPanelCard={chat:{name:'${name}'},controlled:true,provider:'claude',pending:p}`); };
  const pick = (name, hash, key) => { h.ctx.el = { dataset: { action: 'ask-pick', index: '0', key }, closest: () => ({ dataset: { questionsHash: hash, chat: name } }) }; h.run('askPick(el)'); };
  open('ck-a', 'aaaaaaaaaaaaaaaa'); pick('ck-a', 'aaaaaaaaaaaaaaaa', '2');
  open('ck-b', 'bbbbbbbbbbbbbbbb'); pick('ck-b', 'bbbbbbbbbbbbbbbb', '1');
  open('ck-a', 'aaaaaaaaaaaaaaaa');
  assert.match(h.run('questionsHtml(fleetPanelCard,fleetPanelCard.pending)'), /data-key="2" aria-pressed="true"/);
});

test('a failed read never leaves the messages memo pointing at the error text', async () => {
  const h = fleetBlock();
  for (const name of ['setHtml', 'focusKey']) vm.runInContext(source(name), h.ctx);
  const msgs = h.node('threadMessages'), body = JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'hello' }] }]);
  let ok = true;
  Object.assign(msgs, { childNodes: [], replaceChildren() {} });
  Object.defineProperty(msgs, 'textContent', { set(v) { this._text = v; this.innerHTML = v; }, get() { return this._text; } });
  h.ctx.document.createElement = () => ({ set innerHTML(v) { this.content = { childNodes: [{ outerHTML: v }] }; } });
  h.ctx.document.activeElement = null;
  h.ctx.fetch = async () => ok ? { ok: true, text: async () => body } : { ok: false };
  h.run("fleetPanelCard={host:'laptop',chat:{name:'ck-a'}}");
  await h.run("fleetReadContent('messages')"); ok = false;
  await h.run("fleetReadContent('messages')"); ok = true;
  assert.equal(msgs._html, null, 'the error path drops the memo');
});

test('chat-list chrome: Send answers style, duplicate row, offline style, badge label, menu outside-close', () => {
  assert.match(html, /#fleetPanel button:where\(:not\(\.option-row,\.free-text,\.ask-send,/);
  assert.match(html, /\.chat-list\.offline\{filter:grayscale\(1\);opacity:\.78\}/);
  const h = fleetBlock();
  h.run('duplicatesWaiting=1');
  assert.match(h.run("chatListHtml({needs:[],topics:[],external:[],ended:[],total:0},0)"), /id="row-duplicates" data-action="open-status"[\s\S]*Duplicate work detected/);
  h.run("renderChatList([{controlled:true,chat:{name:'ck-a'},_d:'needs_you',questionCount:3}])");
  assert.equal(h.node('needsTotal').ariaLabel, '3 questions waiting');
  assert.match(html, /addEventListener\('pointerdown',event=>\{const menu=document\.getElementById\('threadMenu'\);if\(menu&&!menu\.hidden&&!event\.target\.closest\('#threadMenu,\[data-fleet-action="menu"\]'\)\)toggleThreadMenu\(false\);\},true\);/);
  assert.match(source('answerCard'), /Open ⋯ → Screen/);
  assert.doesNotMatch(source('answerCard'), /Use Answer in chat/);
});

test('the thread menu is rebuilt from the current chat each time it opens', () => {
  const h = fleetBlock();
  h.run("fleetRead({controlled:true,provider:'claude',chat:{name:'ck-a',title:'A',transcriptPath:'/t.jsonl'},_d:'running'})");
  h.run("fleetPanelCard={...fleetPanelCard,_d:'dead',state:'dead'};toggleThreadMenu(true)");
  const menu = h.node('threadMenu').innerHTML;
  assert.match(menu, /data-action="resume-chat" data-chat="ck-a"/, 'an ended chat offers Resume');
  assert.doesNotMatch(menu, /disabled/, 'no stale disabled items');
});

test('Kill closes the open thread for that chat', async () => {
  let closed = 0;
  const ctx = vm.createContext({ confirm: () => true, tapFetch: async () => ({ ok: true, json: async () => ({}) }), tick: async () => {}, H: () => ({}),
    encodeURIComponent, approvalToast() {}, errorText: String, fleetPanelCard: { chat: { name: 'ck-a' } }, fleetDismiss: () => { closed++; } });
  vm.runInContext(source('killChat'), ctx);
  await ctx.killChat({ dataset: { chat: 'ck-a' }, disabled: false });
  assert.equal(closed, 1);
});

test('row focus survives a timestamp tick; permission lines tell commands from edits', () => {
  const ctx = vm.createContext({});
  vm.runInContext(source('focusKey'), ctx);
  const node = text => ({ id: 'row-/ck-a', tagName: 'BUTTON', textContent: text, dataset: {}, getAttribute: () => null, closest: () => null });
  assert.equal(ctx.focusKey(node('A 1m')), ctx.focusKey(node('A 2m')));
  const { ctx: block } = fleetBlock();
  assert.equal(block.permissionLine({ displayCommand: '/usr/bin/rm' }), 'Wants to run a command');
  assert.equal(block.permissionLine({ displayCommand: '/w/report.md' }), 'Wants to edit report.md');
  assert.equal(block.permissionLine({ displayCommand: '~/notes/todo.txt' }), 'Wants to edit todo.txt');
});

// ---- Panel round 2 ----
function fleetMode() {
  const h = fleetBlock();
  h.run("fleetPeers=[{alias:'mini',status:'online'}];fleetHosts=[{alias:'laptop',local:true},{alias:'mini',status:'online'}]");
  h.ctx.localCards = [];
  h.ctx.fleetCards = undefined;
  const local = { host: 'laptop', controlled: true, provider: 'claude', chat: { name: 'ck-l', title: 'Local' }, _d: 'needs_you', lastActivityAt: 1, transcriptPath: '/t.jsonl', questionCount: 3,
    pending: { kind: 'choice', options: [{ key: '1', label: 'Red' }], questionsHash: 'aaaaaaaaaaaaaaaa', questions: [{ index: 0, header: 'Color', text: 'Which color?', multiSelect: false, allowsFreeText: true, options: [{ key: '1', label: 'Red' }] }] } };
  const remote = { host: 'mini', controlled: true, provider: 'claude', chat: { name: 'ck-r', title: 'Remote' }, _d: 'idle', lastActivityAt: 1 };
  h.ctx.cards = [local, remote];
  h.run('fleetCards=cards;renderChatList(fleetCards)');
  return { ...h, local, remote };
}
test('fleet mode: a local row opens with its full session and keeps updating', async () => {
  const h = fleetMode();
  h.ctx.el = { dataset: { row: 'laptop/ck-l' } };
  h.run('openChatRow(el)');
  assert.equal(h.run('fleetPanelCard.host'), null, 'routed to this device');
  assert.equal(h.run('fleetPanelCard.transcriptPath'), '/t.jsonl');
  assert.match(h.node('fleetPanel').innerHTML, /data-questions-hash="aaaaaaaaaaaaaaaa"/, 'questions render');
  await new Promise(r => setImmediate(r));
  const reads = h.fetches.length;
  h.run("fleetCards=[{...cards[0],lastActivityAt:2,_d:'running',pending:undefined},cards[1]];fleetRenderPanelPending()");
  await new Promise(r => setImmediate(r));
  assert.ok(h.fetches.length > reads, 'new activity re-reads the thread');
  assert.equal(h.node('threadTyping').hidden, false, 'working indicator follows the session');
});

test('remote threads re-read on activity and follow the working state', async () => {
  const h = fleetMode();
  h.run('fleetRead(cards[1])');
  await new Promise(r => setImmediate(r));
  const reads = h.fetches.length;
  h.run('fleetRenderPanelPending()');
  assert.equal(h.fetches.length, reads, 'no activity, no read');
  h.run("fleetCards=[cards[0],{...cards[1],lastActivityAt:5,_d:'running'}];fleetRenderPanelPending()");
  await new Promise(r => setImmediate(r));
  assert.equal(h.fetches.length, reads + 1);
  assert.match(h.fetches.at(-1).url, /\/api\/peers\/mini\/chats\/ck-r\/messages/);
  assert.equal(h.node('threadTyping').hidden, false);
});

test('messages load without waiting for the files list; cards fill in when it arrives', { timeout: 5000 }, async () => {
  const h = fleetBlock();
  let finishFiles;
  h.ctx.view = { refresh: () => new Promise(r => { finishFiles = r; }), cardsHTML: id => (h.ctx.filesReady && id === 'w1' ? '<button class="ckf-card">Created</button>' : '') };
  h.ctx.fetch = async () => ({ ok: true, text: async () => JSON.stringify([{ role: 'claude', blocks: [{ type: 'tool', name: 'Write', label: '/w/a.md', id: 'w1' }] }]) });
  h.run("threadFiles=view;fleetPanelCard={host:null,chat:{name:'ck-a'},transcriptPath:'/t.jsonl'};fleetView='messages'");
  await h.run("fleetReadContent('messages')");
  assert.match(h.node('threadMessages').innerHTML, /Wrote a\.md/, 'messages are on screen while files still load');
  assert.doesNotMatch(h.node('threadMessages').innerHTML, /ckf-card/);
  h.ctx.filesReady = true; finishFiles(true);
  await new Promise(r => setImmediate(r));
  assert.match(h.node('threadMessages').innerHTML, /ckf-card/);
});

test('Info and Files hide the answer bubble and typing line; Info buttons keep their own style', async () => {
  const h = fleetBlock();
  h.run("fleetPanelCard={host:null,chat:{name:'ck-a'},controlled:true}");
  await h.run("fleetReadContent('info')");
  assert.equal(h.node('threadBody').attrs['data-view'], 'info');
  assert.match(html, /\.thread-body:is\(\[data-view="info"\],\[data-view="files"\]\) :is\(#fleetPending,#threadTyping\)\{display:none\}/);
  assert.match(html, /#fleetPanel button:where\(:not\(\.option-row,\.free-text,\.ask-send,#threadInfo \*,/);
});

// ---- Panel round 3 ----
const ASK = { kind: 'choice', options: [{ key: '1', label: 'Red' }], questionsHash: 'aaaaaaaaaaaaaaaa', questions: [{ index: 0, header: 'Color', text: 'Which color?', multiSelect: false, allowsFreeText: true, options: [{ key: '1', label: 'Red' }] }] };
test('a saved free-text answer is back in its input when the thread reopens', () => {
  const h = fleetBlock();
  const input = { dataset: { index: '0' }, value: '' };
  h.node('fleetPending').querySelectorAll = selector => (selector === '.ask-text' ? [input] : []);
  h.ctx.card = { host: null, controlled: true, provider: 'claude', chat: { name: 'ck-a', title: 'A' }, pending: ASK };
  h.run("askFor('ck-a','aaaaaaaaaaaaaaaa').picks.set(0,{keys:[],other:true,text:'Teal'})");
  h.run('fleetRead(card)');
  assert.equal(input.value, 'Teal');
});

test('a late answer result for chat A never moves chat B', async () => {
  let release;
  const h = fleetBlock({ fetch: () => new Promise(r => { release = () => r({ ok: false, status: 409, json: async () => ({ error: 'prompt changed', partial: true }) }); }) });
  const views = [];
  h.ctx.p = ASK;
  h.run("fleetPanelCard={chat:{name:'ck-a'},controlled:true,provider:'claude',pending:p};askFor('ck-a',p.questionsHash).picks.set(0,{keys:['1'],other:false})");
  h.ctx.fleetReadContent = view => views.push(view);
  const sending = h.run("sendAnswers({dataset:{chat:'ck-a',questionsHash:'aaaaaaaaaaaaaaaa'}})");
  h.run("fleetPanelCard={chat:{name:'ck-b'},controlled:true,provider:'claude'}");
  release(); await sending;
  assert.deepEqual(views, [], 'B keeps its view');
  assert.match(h.run("askStates.get('ck-a').status"), /Not sure all answers were delivered/, "A keeps its result");
});

test('switching threads drops the old messages and file cards, and late file lists are ignored', async () => {
  const h = fleetBlock();
  let finishA;
  const setCalls = [];
  h.ctx.view = { refresh: () => new Promise(r => { finishA = r; }), cardsHTML: () => '<button class="ckf-card">A file</button>', set: list => setCalls.push(list), isOpen: () => false };
  h.ctx.fetch = async url => ({ ok: true, text: async () => JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: url.includes('ck-a') ? 'From A' : 'From B', id: 'x1' }] }]) });
  h.run('threadFiles=view');
  await h.run("fleetRead({host:null,controlled:true,provider:'claude',chat:{name:'ck-a',title:'A'},transcriptPath:'/a.jsonl'})");
  await h.run("fleetRead({host:'mini',controlled:true,provider:'claude',chat:{name:'ck-b',title:'B'}})");
  assert.equal(h.run('threadItems?.[0]?.text'), 'From B');
  assert.ok(setCalls.length >= 1, 'the file cache is cleared when another thread opens');
  finishA(true); await new Promise(r => setImmediate(r));
  assert.doesNotMatch(h.node('threadMessages').innerHTML, /From A|A file/, "A's late file list never paints into B");
});

test('files-view buttons, Send answers spacing, Escape closes only the top layer', () => {
  assert.match(html, /#fleetPanel button:where\(:not\(\.option-row,\.free-text,\.ask-send,#threadInfo \*,\[class\^="ckf-"\]\)\)/);
  assert.match(html, /\.ask-send\{min-height:48px;margin-top:4px;padding:10px 16px;/);
  assert.match(html, /if\(event\.key==='Escape'\)\{if\(threadFiles\?\.isOpen\(\)\)return;/);
});

// ---- Panel round 4 ----
function pendingGrowth(scrollTop) {
  const h = fleetBlock();
  const body = h.node('threadBody');
  Object.assign(body, { scrollHeight: 2000, clientHeight: 600, scrollTop });
  h.ctx.setHtml = (el, markup) => { if (el._html !== markup) { el._html = markup; el.innerHTML = markup; body.scrollHeight = 2300; } };
  h.ctx.card = { host: null, controlled: true, provider: 'claude', chat: { name: 'ck-a' }, pending: ASK };
  h.run('fleetPanelCard=card;renderThreadPending()');
  return body.scrollTop;
}
test('a new answer bubble is scrolled into view when the reader was near the bottom', () => {
  assert.equal(pendingGrowth(1350), 2300, 'near the bottom: follow the new prompt');
  assert.equal(pendingGrowth(200), 200, 'reading older messages: stay put');
});

test('composer height resets after a send; offline dims the answer controls; Screen view hides the answer bubble', async () => {
  const h = fleetBlock();
  h.run("fleetRead({host:'mini',controlled:true,provider:'claude',chat:{name:'ck-r',title:'R'}})");
  Object.assign(h.node('fleetInput'), { value: 'hi', style: { height: '120px' } });
  h.ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
  h.ctx.fleetTick = async () => {};
  await h.run("fleetSend(fleetPanelCard,fleetPanelInstance,'hi')");
  assert.equal(h.node('fleetInput').style.height, '');
  for (const action of ['ask-pick', 'ask-other', 'ask-send', 'resume-chat'])
    assert.match(html, new RegExp(`body\\.is-offline :is\\([^)]*\\[data-action="${action}"\\]`), action);
  assert.match(html, /\.thread-body\[data-view="screen"\] #fleetPending\{display:none\}/);
});

// ---- Panel round 5 ----
test('tool lines say when a step failed or is still running', () => {
  const { ctx } = fleetBlock();
  const line = (status, name = 'Write') => ctx.threadModel([{ role: 'claude', blocks: [{ type: 'tool', name, label: '/w/report.md', status }] }])[0].text;
  assert.equal(line('done'), 'Wrote report.md');
  assert.equal(line('error'), "Couldn't write report.md");
  assert.equal(line('running'), 'Writing report.md…');
  assert.equal(line('error', 'Bash'), "Couldn't run /w/report.md");
  assert.equal(line('running', 'Grep'), 'Searching /w/report.md…');
});

test('the screen note and hidden composer belong to Screen only', async () => {
  const h = fleetBlock();
  const card = { host: null, controlled: true, provider: 'claude', chat: { name: 'ck-q', title: 'Q' }, transcriptPath: '/t.jsonl', _d: 'needs_you', lastActivityAt: 1,
    pending: { kind: 'choice', menuHash: 'm', options: [{ key: '1', label: 'Red' }, { key: '2', label: 'Type something.', freeText: true }] } };
  h.ctx.pendingHtml = () => '<div class="approve">menu</div>';
  h.run('localCards=' + JSON.stringify([card]));
  await h.run("openDetail('ck-q',true)");
  assert.equal(h.node('fleetHint').hidden, false); assert.equal(h.node('fleetComposer').hidden, true);
  await h.run("fleetReadContent('messages')");
  assert.equal(h.node('fleetHint').hidden, true, 'Chat view hides the screen note');
  assert.equal(h.node('fleetComposer').hidden, false, 'and brings the composer back');
  h.run('refreshLocalPanel()');
  assert.equal(h.node('fleetComposer').hidden, false, 'a poll keeps it that way');
});

test('approvals before the first poll do not paint an empty list; resume and kill match the open thread', async () => {
  const h = fleetBlock();
  h.run("approvalsWaiting=1;renderChatList()");
  assert.equal(h.node('chatList')._html, undefined, 'no list until sessions arrive');
  h.ctx.local = { host: null, controlled: true, provider: 'claude', chat: { name: 'ck-a', alive: false }, _d: 'dead', lastActivityAt: 1 };
  h.ctx.localCards = [];
  h.run("fleetPanelCard={...local};localCards=[{...local,chat:{name:'ck-a',alive:true},_d:'running',lastActivityAt:2}];refreshLocalPanel()");
  assert.equal(h.run('fleetPanelCard.chat.alive'), true, 'a resumed chat is alive in the open thread');
  const dead = { host: 'mini', controlled: true, provider: 'claude', chat: { name: 'ck-r', createdBy: { scope: 'peer', id: 'me' } }, _d: 'dead', state: 'dead' };
  h.run("fleetPeers=[{alias:'mini',selfId:'me'}]");
  assert.doesNotMatch(h.ctx.threadMenuItems(dead, h.ctx.chatRow(dead)), /Wrap up/, 'no Wrap on a dead remote chat');
  assert.doesNotMatch(h.ctx.threadMenuItems({ ...dead, _d: 'running', state: 'running', provider: 'codex' }, h.ctx.chatRow({ ...dead, provider: 'codex' })), /Wrap up/, 'nor on a non-Claude one');
  assert.match(html, /if\(!fleetPanelCard\?\.host&&fleetPanelCard\?\.chat\.name===name\)fleetDismiss\(\);/, 'Kill closes only the local thread of that name');
  assert.match(html, /const here=\(\)=>!fleetPanelCard\?\.host&&fleetPanelCard\?\.chat\.name===name/);
  assert.doesNotMatch(html, /id="fleetInput"[^>]*enterkeyhint/, 'Enter in the composer is a newline, so it does not promise Send');
});

// Another Mac's own page: every dead end of a peer chat links there; without an origin the old words stay.
const PAGE = 'https://laptop.example.ts.net';
function peerThread(pending, { peer = {}, card = {} } = {}) {
  const h = fleetBlock({ providerName: () => 'Claude' });
  h.run(source('chatLink'));
  h.ctx.seed = { peers: [{ alias: 'laptop', status: 'online', pageUrl: PAGE, ...peer }], card: { host: 'laptop', _d: pending ? 'needs_you' : 'idle', chat: { name: 'ck-a', alive: true }, pending, ...card } };
  h.run('fleetPeers=seed.peers;fleetHosts=[{alias:"mini",local:true},...seed.peers];');
  return { ...h, html: () => h.run('fleetPanelPendingHtml(seed.card)'), bar: () => h.run('peerBarHtml(seed.card)') };
}
const LINK = `<a class="peer-link" href="${PAGE}/m#chat=/ck-a" rel="noopener">Answer on laptop</a>`;

test('a chat on another Mac: dead ends link to its own page and working buttons stay', () => {
  const yesNo = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
  const permission = peerThread({ kind: 'permission', title: 'Approve?', promptId: 'p1', options: yesNo }).html();
  assert.ok(permission.includes(LINK) && /data-choice="2"/.test(permission) && !/data-choice="1"/.test(permission));
  const choice = [{ key: '1', label: 'A' }, { key: '2', label: 'Type something.', freeText: true }];
  const question = peerThread({ kind: 'choice', title: 'Which?', body: 'Which?', promptId: null, menuHash: 'a'.repeat(16), options: choice }).html();
  assert.ok(question.includes(LINK) && /data-choice="1"/.test(question));
  for (const pending of [{ kind: 'choice', title: 'Several', promptId: null, options: choice }, { kind: 'attention', title: 'Codex', options: [] }, undefined]) {
    const html = peerThread(pending, { card: { _d: 'needs_you' } }).html();
    assert.equal(html.split(LINK).length, 2, 'exactly one link: ' + html);
    assert.doesNotMatch(html, /desk/);
  }
  const answerable = peerThread({ kind: 'choice', title: 'Which?', body: 'Which?', promptId: null, menuHash: 'a'.repeat(16), options: choice.slice(0, 1) }).html();
  assert.ok(!answerable.includes('peer-link'));
});

test('the open thread always offers the other Mac\'s page, also offline; no origin means the old words', () => {
  assert.match(peerThread().bar(), /<span><\/span><a class="peer-link"[^>]*>Open on laptop</);
  assert.match(peerThread(null, { peer: { status: 'offline' } }).bar(), /laptop is offline\. It may be asleep\..*Open on laptop/);
  const old = peerThread({ kind: 'choice', title: 'Several', promptId: null, options: [{ key: '1', label: 'A' }] }, { peer: { pageUrl: undefined } });
  assert.equal(old.bar(), '');
  assert.match(old.html(), /Answer at the desk/);
  assert.ok(!old.html().includes('<a '));
  const hostile = peerThread(null, { peer: { pageUrl: 'https://x"><script>' } }).bar();
  assert.ok(!hostile.includes('"><script>'));
});

test('New chat asks which Mac only when another Mac has a page', () => {
  const h = peerThread();
  h.run('renderNewChatMacs()');
  assert.equal(h.node('mMacs').hidden, false);
  assert.match(h.node('mMacs').innerHTML, /aria-pressed="true">mini|aria-pressed="true">this Mac/);
  assert.ok(h.node('mMacs').innerHTML.includes(`href="${PAGE}/m#new-chat"`));
  h.run('fleetPeers=[];renderNewChatMacs()');
  assert.equal(h.node('mMacs').hidden, true);
});

test('a chat at a startup question, or one Cockpit cannot read, opens the screen keys in one tap', () => {
  const h = peerThread();
  for (const card of [{ _d: 'running', chat: { name: 'ck-a', alive: true, createdAt: 5, startupQuestion: 6 } }, { _d: 'needs_you', chat: { name: 'ck-a' }, needsYou: { at: 5 } }]) {
    h.ctx.seed.card = { host: null, ...card };
    assert.match(h.html(), /data-action="open-detail" data-free-text="1" data-chat="ck-a">Answer on the screen/);
    assert.equal(h.run('typingText(seed.card)'), '');
  }
  h.ctx.seed.card = { host: null, _d: 'needs_you', chat: { name: 'ck-a', answeredAt: 6 }, needsYou: { at: 5 } };
  assert.equal(h.html(), '', 'already answered: the tool is running');
  h.ctx.seed.card = { host: null, _d: 'idle', liveAgents: [{ id: 'a' }], chat: { name: 'ck-a' } };
  assert.equal(h.run('typingText(seed.card)'), 'helpers are still working…');
});

test('a dead end that is both a refusal and typed text links once; a missing prompt time never hides a card', () => {
  const html = peerThread({ kind: 'permission', title: 'Approve?', promptId: 'p1', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No, and tell Claude what to do', freeText: true }] }).html();
  assert.equal(html.split(LINK).length, 2, html);
  const h = peerThread();
  for (const [needsYou, answeredAt] of [[undefined, 5], [{}, 5], [null, null], [{ at: 0 }, 5], [{ at: 9 }, 5]]) {
    h.ctx.seed.card = { host: null, _d: 'needs_you', chat: { name: 'ck-a', answeredAt }, needsYou };
    assert.match(h.html(), /Answer on the screen/, JSON.stringify([needsYou, answeredAt]));
  }
});

test('a prompt that came with a title keeps it when it has no options', () => {
  const pending = { kind: 'attention', title: 'Pick a colour', body: 'Red or green', options: [] };
  const peer = peerThread(pending).html();
  assert.match(peer, /Pick a colour[^]*Red or green/);
  assert.equal(peer.split(LINK).length, 2, peer);
  const h = fleetBlock({ providerName: () => 'Claude', permissionLine: () => '', wrapNotices: new Map() });
  for (const name of ['chatLink', 'pendingHtml', 'questionHtml', 'isAnswered']) h.run(source(name));
  h.ctx.seed = { host: null, _d: 'needs_you', chat: { name: 'ck-a' }, pending, needsYou: { at: 5 } };
  const local = h.run('fleetPanelPendingHtml(seed)');
  assert.match(local, /Pick a colour[^]*Answer on the screen/);
});

test('V30: the thread of an ended chat shows no asking card', () => {
  const h = peerThread();
  for (const host of [null, 'laptop']) {
    h.ctx.seed.card = { host, _d: 'needs_you', state: 'dead', chat: { name: 'ck-a', alive: false }, needsYou: { at: 5 } };
    assert.equal(h.html(), '');
  }
});

test('V40: every card that hides Yes offers the screen in one tap', () => {
  const h = peerThread(), options = [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }];
  h.run('pendingKey=()=>"k";isAnswered=()=>false;permissionLine=()=>"";' + source('questionHtml') + source('pendingHtml'));
  const html = pending => { h.ctx.seed.card = { host: null, controlled: true, provider: 'claude', _d: 'needs_you', chat: { name: 'ck-a', alive: true }, pending: { kind: 'permission', title: 'Proceed?', options, ...pending } }; return h.html(); };
  for (const ids of [{ promptId: 'p1' }, { menuHash: 'h1' }]) {
    const blind = html(ids);
    assert.match(blind, /Yes is hidden/);
    assert.doesNotMatch(blind, /data-key="1"/);
    assert.equal(blind.match(/Answer on the screen ›/g).length, 1);
  }
  const shown = html({ promptId: 'p1', displayCommand: 'ls' });
  assert.match(shown, /data-key="1"/);
  assert.doesNotMatch(shown, /Answer on the screen/);
});

function sender(status, reply) {
  const h = fleetBlock(), calls = [];
  h.ctx.fleetPeers0 = [{ alias: 'mini', status }];
  h.run("fleetPeers=fleetPeers0;fleetRead({host:'mini',controlled:true,provider:'claude',chat:{name:'ck-r',title:'R'}})");
  h.ctx.fetch = async (url, opts) => { if (opts?.method === 'POST') calls.push(JSON.parse(opts.body)); return reply(calls.length); };
  h.ctx.fleetTick = async () => {};
  const notice = h.node('fleetNotice'), buttons = [];
  notice.appendChild = child => buttons.push(child);
  h.ctx.document.createElement = () => ({ dataset: {}, style: {} });
  h.ctx.document.createTextNode = text => ({ text });
  notice.insertAdjacentHTML = () => {};
  return { h, calls, notice, queue: () => buttons.filter(b => b.dataset?.fleetAction === 'queue-send') };
}
test('V41: /m refuses a message over the limit before sending and keeps it, also from Queue it', async () => {
  const { h, calls, notice } = sender('online', () => ({ ok: true, status: 200, json: async () => ({}) }));
  h.ctx.long = 'a'.repeat(5000);
  h.node('fleetInput').value = h.ctx.long;
  for (const queue of [false, true]) {
    await h.run(`fleetSend(fleetPanelCard,fleetPanelInstance,long,${queue})`);
    assert.equal(calls.length, 0);
    assert.equal(h.node('fleetInput').value.length, 5000);
    assert.equal(notice.textContent, 'Too long: 5,000 of 4,000 characters. Shorten it or send it in parts.');
  }
  await h.run("fleetSend(fleetPanelCard,fleetPanelInstance,'a'.repeat(4000))");
  assert.equal(calls[0].text.length, 4000);
});

test('V43: an offline answer never offers a resend, and says the text is kept and to check first', async () => {
  const offline = { ok: false, status: 503, json: async () => ({ error: 'mini offline', host: 'mini' }) };
  for (const status of ['offline', 'online']) {
    const { h, calls, notice, queue } = sender(status, () => offline);
    h.node('fleetInput').value = 'only once please';
    await h.run("fleetSend(fleetPanelCard,fleetPanelInstance,'only once please')");
    assert.equal(notice.textContent, 'mini went offline. Your text is kept. Check the chat before you send it again.');
    assert.equal(queue().length, 0);
    assert.equal(h.node('fleetInput').value, 'only once please');
    assert.equal(calls.length, 1);
    h.ctx.fetch = async () => ({ ok: false, status: 503 });
    await h.run("fleetReadContent('messages')");
    const note = h.node('threadMessages').textContent;
    assert.equal(note, status === 'offline' ? 'Could not read this chat. mini is offline. It may be asleep.' : 'Could not read this chat. Refresh when mini is online.');
  }
  const busy = sender('online', () => ({ ok: false, status: 409, json: async () => ({ error: 'busy' }) }));
  await busy.h.run("fleetSend(fleetPanelCard,fleetPanelInstance,'hi')");
  assert.equal(busy.queue().length, 1, 'a busy chat still offers Queue it');
});

test('V44: a local Ollama chat takes a message of any length; the same chat on another Mac does not', async () => {
  for (const [host, sends] of [[null, 1], ['mini', 0]]) {
    const { h, calls } = sender('online', () => ({ ok: true, status: 202, json: async () => ({ busy: true }) }));
    h.ctx.card = { host, chat: { name: 'ck-o', provider: 'ollama', mediated: true } };
    h.run('fleetPanelCard=card');
    await h.run("fleetSend(fleetPanelCard,fleetPanelInstance,'a'.repeat(5000))");
    assert.equal(calls.length, sends, String(host));
    if (sends) assert.equal(calls[0].text.length, 5000);
  }
});
