'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { html, source, fleetBlock } = require('./_mobile-page');
const plain = value => JSON.parse(JSON.stringify(value));

test('thread_model_bubbles_and_tool_lines', () => {
  const { ctx } = fleetBlock();
  const turns = [
    { role: 'you', ts: 't1', blocks: [{ type: 'text', text: 'Fix the report', id: 'u1' }] },
    { role: 'claude', ts: 't2', blocks: [{ type: 'text', text: '**Done** soon', id: 'a1' }, { type: 'tool', name: 'Edit', label: '/w/report.md', id: 'k1' }, { type: 'tool', name: 'Bash', label: 'npm test', id: 'k2' }, { type: 'text', text: 'All green', id: 'a2' }] },
  ];
  const items = plain(ctx.threadModel(turns));
  assert.deepEqual(items.map(i => [i.kind, i.text]), [['user', 'Fix the report'], ['assistant', '**Done** soon'], ['tool', 'Edited report.md'], ['tool', 'Ran npm test'], ['assistant', 'All green']]);
  const markup = ctx.threadHtml(ctx.threadModel(turns));
  assert.match(markup, /^<div class="bubble me" dir="auto">Fix the report<\/div><div class="bubble them" dir="auto">/);
  assert.match(markup, /<details class="tool-steps"><summary>2 steps · Ran npm test<\/summary><div dir="auto">Edited report\.md<\/div><div dir="auto">Ran npm test<\/div><\/details>/, 'tool steps collapse into one grey line');
  assert.doesNotMatch(markup, /<details class="tool-steps" open/);
  assert.equal(ctx.threadHtml([]), '<div class="thread-note">No messages yet.</div>');
  assert.match(ctx.threadHtml(ctx.threadModel([{ role: 'you', blocks: [{ type: 'text', text: '<b>x</b>' }] }])), /&lt;b&gt;x&lt;\/b&gt;/);
});

async function readMessages(scrollTop) {
  const h = fleetBlock();
  const body = h.node('threadBody');
  Object.assign(body, { scrollHeight: 2000, clientHeight: 600, scrollTop });
  h.ctx.fetch = async () => ({ ok: true, text: async () => JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'new' }] }]) });
  h.run("fleetPanelCard={host:'laptop',chat:{name:'ck-a'},transcriptPath:'/t.jsonl'}");
  h.ctx.setHtml = (el, markup) => { el.innerHTML = markup; body.scrollHeight = 2100; }; // the new bubble grows the thread
  await h.run("fleetReadContent('messages')");
  return body.scrollTop;
}
test('autoscroll_only_near_bottom', async () => {
  assert.equal(await readMessages(1350), 2100, 'within 80 px of the end: follows the new message');
  assert.equal(await readMessages(200), 200, 'reading older messages: stays put');
});

test('draft_survives_rerender', () => {
  // The composer lives outside every region a poll rewrites: the list (#chatList), the answer
  // bubble (#fleetPending) and the messages (#threadMessages).
  const reader = source('fleetRead');
  const composer = reader.indexOf('<div class="fleet-composer"'), body = reader.indexOf('<div class="thread-body" id="threadBody">');
  assert.ok(body > 0 && composer > reader.indexOf('</div><p id="fleetHint"'), 'composer is after the thread body closes');
  for (const name of ['renderChatList', 'renderThreadPending', 'refreshLocalPanel', 'renderSessions', 'fleetRenderCards', 'fleetReadContent'])
    assert.doesNotMatch(source(name), /fleetInput/, name + ' never touches the draft');
  const { run, node } = fleetBlock();
  run("fleetRead({host:'laptop',controlled:true,provider:'claude',chat:{name:'ck-a',title:'A'}})");
  node('fleetInput').value = 'half-typed draft';
  run("renderChatList([{controlled:true,chat:{name:'ck-a'},_d:'needs_you',lastActivityAt:Date.now()}])");
  run("fleetRenderPanelPending()");
  assert.equal(node('fleetInput').value, 'half-typed draft');
  assert.match(html, /function fleetClose\(\)\{[\s\S]*globalThis\.scrollTo\?\.\(0,fleetListScroll\.y\)/, 'Back restores the list scroll');
});

test('view_only_has_no_composer', async () => {
  const { run, node, ctx } = fleetBlock();
  for (const [card, why] of [
    [{ controlled: false, sessionId: 's', purposeTitle: 'Desk session', _d: 'running' }, 'not started from Cockpit'],
  ]) {
    assert.equal(ctx.chatRow(card).viewOnly, true, why);
    await run('fleetRead(' + JSON.stringify(card) + ')');
    const panel = node('fleetPanel').innerHTML;
    assert.match(panel, /<div class="fleet-composer" id="fleetComposer" hidden>/, why);
    assert.doesNotMatch(panel, /id="fleetKeypad"/, why);
    assert.doesNotMatch(panel, /data-fleet-action="messages"/, why);
    run('fleetClose()');
  }
  await run("fleetRead({controlled:false,sessionId:'s',purposeTitle:'Desk session'})");
  assert.match(node('threadMessages').innerHTML + node('fleetScreen').innerHTML, /View only: this session was not started from Cockpit/);
  assert.equal(ctx.chatRow({ controlled: true, provider: 'claude', chat: { name: 'ck-mine' } }).viewOnly, false);
  run('fleetClose()');
  await run("fleetRead({controlled:true,provider:'codex',chat:{name:'ck-codex',title:'Codex'}})");
  assert.match(node('fleetPanel').innerHTML, /id="fleetComposer">/, 'a Codex chat takes messages');
  assert.match(node('fleetPanel').innerHTML, /id="fleetKeypad"/);
  assert.equal(run('fleetView'), 'screen', 'no readable transcript, so its thread is the screen');
});

test('an ended chat says so, offers Resume only when it can work, and has no message box', async () => {
  const { run, node } = fleetBlock(), open = chat => run('fleetRead(' + JSON.stringify({ controlled: true, state: 'dead', _d: 'dead', chat: { name: 'ck-a', alive: false, ...chat } }) + ')');
  await open({ transcriptPath: '/t.jsonl' });
  assert.equal(node('fleetComposer').hidden, true);
  assert.match(node('threadEnded').innerHTML, /This chat has ended\..*data-action="resume-chat" data-chat="ck-a"/);
  run('fleetClose()');
  await open({});
  assert.doesNotMatch(node('threadEnded').innerHTML, /resume/);
});

test('messages_polled_only_while_open', async () => {
  const h = fleetBlock();
  await h.run("fleetReadContent('messages')");
  assert.equal(h.fetches.length, 0, 'no thread open, no /messages read');
  assert.equal([...html.matchAll(/'\/'\+view/g)].length, 1, 'the reader route is the only place /messages is fetched');
  assert.doesNotMatch(source('tick'), /messages/);
  assert.doesNotMatch(source('fleetTick'), /messages/);
  // The open thread re-reads only when the sessions poll shows new activity or a new prompt.
  assert.match(source('refreshLocalPanel'), /if\(moved\)fleetReadContent\(fleetView\);/);
  assert.match(html, /^setInterval\(tick,3000\);$/m, 'sessions stay at 3 s');
  assert.match(source('tick'), /if\(!force&&document\.hidden\)return;/, 'hidden tab polls nothing');
});
