'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { html, fleetBlock } = require('./_mobile-page');

test('files_menu_hidden_for_remote', () => {
  const { ctx } = fleetBlock();
  const localCard = { controlled: true, provider: 'claude', chat: { name: 'ck-a' } }, remote = { ...localCard, host: 'laptop' };
  assert.match(ctx.threadMenuHtml(localCard, ctx.chatRow(localCard)), /data-fleet-action="files">Files</);
  assert.doesNotMatch(ctx.threadMenuHtml(remote, ctx.chatRow(remote)), /data-fleet-action="files"/, 'files routes are not peer routes');
  assert.match(html, /<link rel="stylesheet" href="\/files-view\.css">/);
  assert.match(html, /<script src="\/files-view\.js"><\/script>/);
  assert.match(html, /<script src="\/md\.js"><\/script>/);
});

test('inline_card_at_matching_message', () => {
  const { ctx, run } = fleetBlock();
  ctx.threadFilesStub = { cardsHTML: id => id === 'k1' ? '<button class="ckf-card" data-ckf-path="/w/report.md">✎ Created <code>report.md</code></button>' : id === 'a1' ? '<button class="ckf-card" data-ckf-path="/w/notes.md">📎 Mentioned <code>notes.md</code></button>' : '' };
  run("threadFiles=threadFilesStub;fleetPanelCard={host:null,chat:{name:'ck-a'}}");
  const markup = ctx.threadHtml(ctx.threadModel([{ role: 'claude', blocks: [
    { type: 'text', text: 'See notes', id: 'a1' }, { type: 'tool', name: 'Write', label: '/w/report.md', id: 'k1' }, { type: 'text', text: 'Done', id: 'a2' }] }]));
  const notes = markup.indexOf('Mentioned'), created = markup.indexOf('Created'), tool = markup.indexOf('Wrote report.md'), done = markup.indexOf('>Done<');
  assert.ok(markup.indexOf('See notes') < notes && notes < tool, 'mention card right after its message');
  assert.ok(tool < created && created < done, 'created card right after the step that wrote it');
  assert.match(markup, /<div class="thread-files"><button class="ckf-card" data-ckf-path="\/w\/report\.md">/);
});

test('files view lists only this device and escapes back to the opener', async () => {
  const { run, node, ctx } = fleetBlock();
  await run("fleetRead({host:'laptop',controlled:true,provider:'claude',chat:{name:'ck-r',title:'R'}})");
  await run("fleetReadContent('files')");
  assert.match(node('threadFiles').innerHTML, /only shown for chats on this device/);
  assert.equal(node('threadFiles').hidden, false);
  assert.equal(node('threadMessages').hidden, true);
  ctx.view = { set() {}, refresh: async () => true, listHTML: () => '<button class="ckf-row" data-ckf-path="/w/report.md">report.md</button>' };
  run("fleetClose();threadFiles=view");
  await run("fleetRead({host:null,controlled:true,provider:'claude',chat:{name:'ck-l',title:'L'},transcriptPath:'/t.jsonl'})");
  await run("fleetReadContent('files')");
  assert.match(node('threadFiles').innerHTML, /data-ckf-path="\/w\/report\.md"/);
  assert.match(html, /if\(fleetPanelCard&&threadFiles&&threadFiles\.handleClick\(e\)\)return;/, 'file rows and cards open the shared preview (Esc closes it and refocuses the opener)');
});
