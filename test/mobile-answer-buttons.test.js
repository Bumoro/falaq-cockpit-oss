'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { html, line, page, fleetBlock } = require('./_mobile-page');

const HELPERS = ['isBound', 'blindPermission', 'approvalTargetHtml', 'answerOptions', 'questionHtml', 'permissionLine', 'chatLink', 'pendingHtml'];
const local = () => page(HELPERS, { pendingKey: () => 'k', isAnswered: () => false }, ['const REFUSAL_LABEL=']);
const permission = extra => ({ kind: 'permission', title: 'Do you want to proceed?', promptId: 'p1', options: [{ key: '1', label: 'Yes' }, { key: '2', label: "Yes, and don't ask again" }, { key: '3', label: 'No' }], ...extra });
const QUESTIONS = [
  { index: 0, header: 'Color', text: 'Which color?', multiSelect: false, allowsFreeText: true, options: [{ key: '1', label: 'Red' }, { key: '2', label: 'Green' }] },
  { index: 1, header: 'Pets', text: 'Which pets?', multiSelect: true, allowsFreeText: false, options: [{ key: '1', label: 'Cat' }, { key: '2', label: 'Dog' }] },
];
function thread(hash = 'aaaaaaaaaaaaaaaa', fetchImpl) {
  const h = fleetBlock(fetchImpl ? { fetch: fetchImpl } : {});
  h.ctx.pending = { kind: 'choice', options: [{ key: '1', label: 'Red' }], questions: QUESTIONS, questionsHash: hash };
  h.run("fleetPanelCard={chat:{name:'ck-ask'},controlled:true,provider:'claude',pending}");
  h.ctx.box = { dataset: { questionsHash: hash, chat: 'ck-ask' } };
  const tap = (action, index, key) => { h.ctx.el = { dataset: { action, index: String(index), key }, closest: () => h.ctx.box }; h.run('askPick(el)'); };
  return { ...h, tap, markup: () => h.run('questionsHtml(fleetPanelCard,fleetPanelCard.pending)') };
}

test('permission_yes_only_in_ui_scope', () => {
  const { ctx } = local();
  const shown = ctx.pendingHtml({ chat: { name: 'ck-a' } }, permission({ displayCommand: 'npm run build -- --prod' }));
  assert.match(shown, /<div class="permission-line">Wants to run a command<\/div>/);
  assert.match(shown, /<pre class="cmd" aria-label="What this approves">npm run build -- --prod<\/pre>/);
  assert.match(shown, /data-key="1"[^>]*><span class="option-label">Yes<\/span>/, 'UI scope shows Yes next to what it approves');
  assert.match(ctx.pendingHtml({ chat: { name: 'ck-a' } }, permission({ displayCommand: '/w/report.md' })), /Wants to edit report\.md/);
  // A peer-scope projection never carries displayCommand, so the same prompt is refuse-only.
  const peer = ctx.pendingHtml({ chat: { name: 'ck-a' } }, permission());
  assert.doesNotMatch(peer, /data-key="1"/);
  assert.match(peer, /data-key="3"/);
});

test('unbound_permission_has_no_yes', () => {
  const { ctx } = local();
  const markup = ctx.pendingHtml({ chat: { name: 'ck-a' } }, permission({ promptId: null, displayCommand: 'rm -rf build' }));
  assert.doesNotMatch(markup, /data-action="answer-card"/);
  assert.match(markup, /This one needs the screen\./);
  assert.match(markup, /data-action="open-detail" data-free-text="1" data-chat="ck-a">Answer on the screen ›/);
});

test('questions_send_enabled_when_complete', () => {
  const t = thread();
  assert.match(t.markup(), /class="ask-send" data-action="ask-send" data-chat="ck-ask" data-questions-hash="aaaaaaaaaaaaaaaa" disabled>Send answers/);
  t.tap('ask-pick', 0, '2');
  assert.match(t.markup(), /data-index="0" data-key="2" aria-pressed="true"/);
  assert.match(t.markup(), /data-action="ask-send"[^>]* disabled/, 'Pets still unanswered');
  t.tap('ask-pick', 1, '1'); t.tap('ask-pick', 1, '2'); t.tap('ask-pick', 1, '1');
  assert.match(t.markup(), /data-index="1" data-key="1" aria-pressed="false"/, 'multiSelect toggles');
  assert.match(t.markup(), /data-index="1" data-key="2" aria-pressed="true"/);
  assert.match(t.markup(), /class="ask-send" data-action="ask-send" data-chat="ck-ask" data-questions-hash="aaaaaaaaaaaaaaaa">Send answers/);
  t.tap('ask-other', 0);
  assert.match(t.markup(), /<input class="ask-text" data-index="0"/, 'Type an answer… opens an inline 16 px input');
  assert.match(t.markup(), /data-action="ask-send"[^>]* disabled/, 'empty free text is not an answer');
  t.run("askStates.get('ck-ask').picks.get(0).text='Teal'");
  assert.match(t.markup(), /class="ask-send" data-action="ask-send" data-chat="ck-ask" data-questions-hash="aaaaaaaaaaaaaaaa">Send answers/);
  assert.match(html, /\.ask-text\{[^}]*font:16px/);
});

test('thread_resets_selection_on_new_hash', () => {
  const t = thread('aaaaaaaaaaaaaaaa');
  t.tap('ask-pick', 0, '1');
  assert.equal(t.run("askStates.get('ck-ask').picks.size"), 1);
  t.run("fleetPanelCard.pending={...pending,questionsHash:'bbbbbbbbbbbbbbbb'}");
  assert.match(t.markup(), /data-questions-hash="bbbbbbbbbbbbbbbb"/);
  assert.doesNotMatch(t.markup(), /aria-pressed="true"/, 'a new prompt never inherits the old picks');
  t.tap('ask-pick', 0, '2');
  assert.equal(t.run("askStates.get('ck-ask').picks.size"), 0, 'a tap on the stale bubble is ignored');
});

function answered(t) { t.tap('ask-pick', 0, '2'); t.tap('ask-pick', 1, '1'); }
test('double_tap_sends_once', async () => {
  const calls = [];
  let release;
  const t = thread(undefined, (url, options) => { calls.push({ url, options }); return new Promise(resolve => { release = () => resolve({ ok: true, status: 200, json: async () => ({ ok: true }) }); }); });
  answered(t);
  const first = t.run('sendAnswers(box)'), second = t.run('sendAnswers(box)');
  release(); await first; await second;
  await t.run('sendAnswers(box)');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/chats/ck-ask/answers');
  assert.deepEqual(JSON.parse(calls[0].options.body), { questionsHash: 'aaaaaaaaaaaaaaaa', answers: [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1'] }] });
  assert.match(t.markup(), /disabled>Sent ✓/);
});

test('offline_disables_buttons', () => {
  const controls = line('const OFFLINE_CONTROLS=');
  for (const action of ['ask-pick', 'ask-other', 'ask-send', 'answer-card']) assert.ok(controls.includes(`[data-action="${action}"]`), action);
  assert.match(line('const OFFLINE_BLOCKED='), /'ask-pick','ask-other','ask-send'/);
  assert.match(html, /async function tapFetch\(url,options=\{\},deadline=true\)\{\n  if\(document\.body\.classList\.contains\('is-offline'\)\)throw new Error\('offline'\);/);
});

test('partial_opens_screen', async () => {
  const t = thread(undefined, async () => ({ ok: false, status: 409, json: async () => ({ error: 'prompt changed', partial: true }) }));
  const views = [];
  t.ctx.fleetReadContent = view => views.push(view);
  answered(t);
  await t.run('sendAnswers(box)');
  assert.deepEqual(views, ['screen']);
  assert.match(t.markup(), /<div class="ask-status" role="status">Not sure all answers were delivered: check the screen\.<\/div>/);
  const lost = thread(undefined, async () => { throw new Error('504'); });
  const lostViews = [];
  lost.ctx.fleetReadContent = view => lostViews.push(view);
  answered(lost);
  await lost.run('sendAnswers(box)');
  assert.deepEqual(lostViews, ['screen'], 'no reply in time: some keys may have landed, so show the screen');
  assert.match(lost.markup(), /Not sure all answers were delivered/);
  const changed = thread(undefined, async () => ({ ok: false, status: 409, json: async () => ({ error: 'prompt changed' }) }));
  answered(changed);
  await changed.run('sendAnswers(box)');
  assert.equal(changed.run("askStates.get('ck-ask').picks.size"), 0, 'a changed prompt clears the selections');
});

test('a form is lined up at question 1 once; picks and messages above it keep the place', async () => {
  const { fleetBlock } = require('./_mobile-page'), h = fleetBlock(), body = h.node('threadBody');
  let messages = 1000, form = { dataset: { questionsHash: 'a' }, getBoundingClientRect: () => ({ top: messages - body.scrollTop }) };
  Object.assign(body, { scrollTop: 0, scrollHeight: 3000, clientHeight: 600, getBoundingClientRect: () => ({ top: 0, bottom: 600 }) });
  h.ctx.document.querySelector = selector => selector === '#fleetPending .ask' ? form : null;
  h.ctx.setHtml = (el, markup) => { el.innerHTML = markup; if (el.id === 'threadMessages') messages += 80; };
  h.run("fleetPanelCard={chat:{name:'ck-a'}};threadItems=[]");
  h.run('paintMessages(true)'); assert.equal(body.scrollTop, 1080, 'question 1 at the top');
  body.scrollTop = 2400; h.run('renderThreadPending()'); assert.equal(body.scrollTop, 2400, 'a pick at the bottom stays there');
  h.run('paintMessages(true)'); assert.equal(body.scrollTop, 2480, 'moves with the form, not to question 1');
  body.scrollTop = 100; h.run('paintMessages(false)'); assert.equal(body.scrollTop, 100, 'reading older messages: stays put');
  await h.run("fleetReadContent('messages',true)"); assert.equal(body.scrollTop, messages, 'opening or switching back to Chat shows question 1 again');
  form = { ...form, dataset: { questionsHash: 'b' } }; h.run('renderThreadPending()'); assert.equal(body.scrollTop, messages, 'a new prompt starts at its question 1');
  form = null; h.run('paintMessages(true)'); assert.equal(body.scrollTop, 3000, 'no form: follows the newest message');
});
