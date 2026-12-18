'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage, El } = require('./_ck-page.js');

const permission = (extra = {}) => ({ kind: 'permission', promptId: 'p1', displayCommand: 'python3 tools/list_unpaid.py --older-than 30 --format table --out drafts/unpaid.txt',
  options: [{ key: '1', label: 'Yes' }, { key: '2', label: "Yes, and don't ask again", persistent: true }, { key: '3', label: 'No' }], ...extra });
const buttons = html => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1]).filter(label => label !== 'Copy');
const unesc = s => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function tap(html, name, dataset) {
  const card = new El({ matches: ['[data-sig]'], dataset: { sig: unesc(/data-sig="([^"]*)"/.exec(html)[1]), name } });
  return new El({ dataset }, card);
}

test('approval card shows the full command and exactly Allow once / Don\'t allow', () => {
  const { CkCards } = ckPage().ctx;
  const p = permission();
  const html = CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' });
  assert.ok(html.includes(p.displayCommand), 'full command');
  assert.match(html, /Needs your OK · runs on laptop/);
  assert.deepEqual(buttons(html), ['Allow once', "Don't allow"]);
  assert.doesNotMatch(html, /Always|approve all|allow all/i);
  assert.match(html, /data-key="1">Allow once</);
  assert.match(html, /data-key="3">Don't allow</);
});

test('missing or cut command falls back to Open the terminal', () => {
  const { CkCards } = ckPage().ctx;
  for (const p of [permission({ displayCommand: '' }), permission({ displayCommand: 'rm -rf build/ && node scripts/…' }), permission({ promptId: null })]) {
    const html = CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' });
    assert.deepEqual(buttons(html), []);
    assert.match(html, /<a class="btn quiet" href="#\/chats\/ck-a\/terminal">Open the terminal to answer<\/a>/);
  }
});

test('double tap sends one request and the card turns Answered', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { CkCards } = page.ctx, p = permission();
  const html = CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' });
  const el = tap(html, 'ck-a', { key: '1' });
  await Promise.all([CkCards.answer(el, () => p), CkCards.answer(el, () => p)]);
  assert.deepEqual(page.calls(), ['/api/chats/ck-a/approve']);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { choice: '1', promptId: 'p1' });
  assert.match(CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' }), /<span class="state">Answered<\/span>/);
});

test('stale hash shows Already answered', async () => {
  const page = ckPage({ respond: () => ({ status: 409, body: { error: 'prompt changed' } }) });
  const { CkCards } = page.ctx, p = { kind: 'choice', menuHash: 'm1', promptId: null, title: 'Pick one', options: [{ key: '1', label: 'Red' }, { key: '2', label: 'Blue' }] };
  const html = CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop' });
  assert.deepEqual(buttons(html), []);
  assert.match(html, /data-key="2"><span dir="auto">Blue/);
  await CkCards.answer(tap(html, 'ck-a', { key: '2' }), () => p);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { key: '2', menuHash: 'm1' });
  assert.equal(page.calls()[0], '/api/chats/ck-a/menu-key');
  assert.match(CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop' }), /Already answered/);
});

test('answer is bound to the request on screen: a change between render and tap sends nothing', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { CkCards } = page.ctx;
  let renders = 0;
  CkCards.onChange = () => { renders++; };
  const shown = permission(), now = permission({ promptId: 'p2' });
  const el = tap(CkCards.html({ key: 'ck-a', name: 'ck-a', pending: shown, mac: 'laptop', agent: 'Claude' }), 'ck-a', { key: '1' });
  await CkCards.answer(el, () => now);
  await CkCards.answer(el, () => null);
  assert.deepEqual(page.calls(), []);
  assert.equal(renders, 2);
});

test('multi-question form posts all answers once to /answers', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { CkCards } = page.ctx;
  const p = { kind: 'questions', questionsHash: 'qh', questions: [
    { index: 0, header: 'Photos', text: 'Which style?', options: [{ key: '1', label: 'Bright' }, { key: '2', label: 'Warm' }] },
    { index: 1, header: 'Sections', text: 'Which sections?', multiSelect: true, options: [{ key: '1', label: 'Breads' }, { key: '2', label: 'Cakes' }] },
    { index: 2, header: 'Note', text: 'Anything else?', allowsFreeText: true, options: [{ key: '1', label: 'No' }] },
  ] };
  const html = () => CkCards.html({ key: 'ck-q', name: 'ck-q', pending: p, mac: 'laptop' });
  assert.match(html(), /3 questions for you[^]*0 of 3 answered/);
  assert.match(html(), /data-ck="send-answers" disabled/);
  const t = dataset => tap(html(), 'ck-q', dataset);
  CkCards.pick(t({ ck: 'pick', index: '0', key: '2' }), () => p);
  CkCards.pick(t({ ck: 'pick', index: '1', key: '1' }), () => p);
  CkCards.pick(t({ ck: 'pick', index: '1', key: '2' }), () => p);
  CkCards.pick(t({ ck: 'other', index: '2' }), () => p);
  const input = tap(html(), 'ck-q', { index: '2' });
  input.value = 'Use the spring colours';
  CkCards.type(input, () => p);
  assert.match(html(), /3 of 3 answered/);
  const send = t({ ck: 'send-answers' });
  await Promise.all([CkCards.sendAnswers(send, () => p), CkCards.sendAnswers(send, () => p)]);
  assert.deepEqual(page.calls(), ['/api/chats/ck-q/answers']);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { questionsHash: 'qh', answers: [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1', '2'] }, { index: 2, text: 'Use the spring colours' }] });
  assert.match(html(), />Answered</);
});

test('a Hermes start-a-chat request shows as an approval card and is decided once', async () => {
  const page = ckPage({ respond: () => ({ ok: true, chatName: 'ck-h-x' }) });
  const { CkCards } = page.ctx;
  const entry = { id: 'a1', status: 'pending', body: { title: 'Tidy the footer', prompt: 'Tidy the footer on every page', cwd: 'site', provider: 'claude' }, requestedBy: { scope: 'hermes' } };
  const html = CkCards.html({ entry, mac: 'laptop' });
  assert.match(html, /Needs your OK · starts a chat on laptop/);
  assert.match(html, /Hermes asks to start a chat: Tidy the footer/);
  assert.ok(html.includes('Tidy the footer on every page'));
  assert.deepEqual(buttons(html), ['Allow once', "Don't allow"]);
  const card = new El({ matches: ['[data-request]'], dataset: { request: 'a1' } });
  const el = new El({ dataset: { decision: 'approve' } }, card);
  await Promise.all([CkCards.decide(el), CkCards.decide(el)]);
  assert.deepEqual(page.calls(), ['/api/approvals/a1/approve']);
  assert.match(CkCards.html({ entry, mac: 'laptop' }), /Allowed · chat started/);
});

test('a 409 that sent nothing keeps the card live with its reason and the terminal link', async () => {
  let reply = { status: 409, body: { error: 'request expired' } };
  const page = ckPage({ respond: () => reply });
  const { CkCards } = page.ctx, p = permission();
  const html = () => CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' });
  await CkCards.answer(tap(html(), 'ck-a', { key: '1' }), () => p);
  assert.deepEqual(buttons(html()), ['Allow once', "Don't allow"]);
  assert.match(html(), /role="alert">That tap took too long[^]*Open the terminal to answer/);
  reply = { status: 409, body: { error: 'already answered' } };
  await CkCards.answer(tap(html(), 'ck-a', { key: '1' }), () => p);
  assert.equal(page.fetches.length, 2);
  assert.match(html(), /Already answered/);
  assert.doesNotMatch(html(), /role="alert"/);
});

test('an unknown outcome (504) locks approvals and requests as Not confirmed', async () => {
  const page = ckPage({ respond: () => ({ status: 504, body: {} }) });
  const { CkCards } = page.ctx, p = permission({ promptId: 0 });
  const html = () => CkCards.html({ key: 'ck-a', name: 'ck-a', pending: p, mac: 'laptop', agent: 'Claude' });
  await CkCards.answer(tap(html(), 'ck-a', { key: '1' }), () => p);
  await CkCards.answer(tap(html(), 'ck-a', { key: '1' }), () => p);
  assert.equal(page.fetches.length, 1);
  assert.equal(page.fetches[0].body.promptId, 0);
  assert.match(html(), /Not confirmed: check the terminal/);
  const card = new El({ matches: ['[data-request]'], dataset: { request: 'r1' } });
  await CkCards.decide(new El({ dataset: { decision: 'approve' } }, card));
  await CkCards.decide(new El({ dataset: { decision: 'approve' } }, card));
  assert.equal(page.fetches.length, 2);
  assert.match(CkCards.html({ entry: { id: 'r1', status: 'pending', body: {} }, mac: 'laptop' }), /Not confirmed/);
});

test('promptId 0 and promptId 1 are different requests', () => {
  const { CkCards } = ckPage().ctx;
  const sig = p => /data-sig="([^"]*)"/.exec(CkCards.html({ key: 'k', name: 'k', pending: p, mac: 'm', agent: 'A' }))[1];
  assert.notEqual(sig(permission({ promptId: 0 })), sig(permission({ promptId: 1 })));
});

test('a refused /answers keeps the form open; a preset pick after Type an answer clears the typed answer', async () => {
  const page = ckPage({ respond: () => ({ status: 409, body: { error: 'request expired' } }) });
  const { CkCards } = page.ctx;
  const p = { kind: 'questions', questionsHash: 'q2', questions: [{ index: 0, text: 'Which?', multiSelect: true, allowsFreeText: true, options: [{ key: '1', label: 'A' }, { key: '2', label: 'B' }] }] };
  const html = () => CkCards.html({ key: 'ck-m', name: 'ck-m', pending: p, mac: 'laptop' });
  const t = dataset => tap(html(), 'ck-m', dataset);
  CkCards.pick(t({ ck: 'other', index: '0' }), () => p);
  assert.match(html(), /class="ask-text"/);
  CkCards.pick(t({ ck: 'pick', index: '0', key: '2' }), () => p);
  assert.doesNotMatch(html(), /class="ask-text"/);
  await CkCards.sendAnswers(t({ ck: 'send-answers' }), () => p);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body.answers)), [{ index: 0, keys: ['2'] }]);
  assert.match(html(), /data-ck="send-answers">Send answers</);
  assert.match(html(), /That tap took too long[^]*Open the terminal to answer/);
});

test('a multi-question prompt without questionsHash falls back to the terminal and shares no state', () => {
  const { CkCards } = ckPage().ctx;
  const p = { kind: 'questions', questions: [{ index: 0, text: 'Which?', options: [{ key: '1', label: 'A' }] }] };
  const html = CkCards.html({ key: 'ck-u', name: 'ck-u', pending: p, mac: 'laptop' });
  assert.doesNotMatch(html, /data-ck="(pick|send-answers)"/);
  assert.match(html, /Open the terminal to answer/);
});

test('another Mac\'s single question shows its body text', () => {
  const { CkCards } = ckPage().ctx;
  const html = CkCards.html({ key: 'ck-p@mini', name: 'ck-p', pending: { kind: 'choice', title: 'Choose an option', body: 'Ship the release today?', options: [{ key: '1', label: 'Yes' }] }, mac: 'mini', readOnly: true });
  assert.match(html, /Ship the release today\?/);
});

test('tapping Send or an option blurs the answer box so Safari redraws the form', async () => {
  let blurred = 0;
  const active = { matches: sel => sel === '.ask-text', blur() { blurred++; } };
  const page = ckPage({ respond: () => ({ ok: true }), extra: { document: { activeElement: active, addEventListener() {} } } });
  const { CkCards } = page.ctx;
  const p = { kind: 'questions', questionsHash: 'qb', questions: [{ index: 0, text: 'Which?', allowsFreeText: true, options: [{ key: '1', label: 'A' }] }] };
  const html = () => CkCards.html({ key: 'ck-b', name: 'ck-b', pending: p, mac: 'laptop' });
  CkCards.pick(tap(html(), 'ck-b', { ck: 'other', index: '0' }), () => p);
  const input = tap(html(), 'ck-b', { index: '0' });
  input.value = 'typed';
  CkCards.type(input, () => p);
  await CkCards.sendAnswers(tap(html(), 'ck-b', { ck: 'send-answers' }), () => p);
  assert.ok(blurred >= 1);
  assert.equal(page.fetches.length, 1);
});

test('a single single-select question answers in one tap', async () => {
  const page = ckPage({ respond: () => ({ ok: true }) });
  const { CkCards } = page.ctx;
  const p = { kind: 'questions', questionsHash: 'one', questions: [{ index: 0, header: 'Fruit', text: 'Which fruit?', options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] }] };
  const html = () => CkCards.html({ key: 'ck-1', name: 'ck-1', pending: p, mac: 'laptop' });
  assert.doesNotMatch(html(), /data-ck="send-answers"/);
  CkCards.pick(tap(html(), 'ck-1', { ck: 'pick', index: '0', key: '2' }), () => p);
  await page.flush();
  assert.deepEqual(page.calls(), ['/api/chats/ck-1/answers']);
  assert.deepEqual(JSON.parse(JSON.stringify(page.fetches[0].body)), { questionsHash: 'one', answers: [{ index: 0, keys: ['2'] }] });
  assert.match(html(), /Answered/);
});

test('a request whose start failed shows the server\'s reason and no buttons', () => {
  const { CkCards } = ckPage().ctx;
  const html = CkCards.html({ entry: { id: 'f', status: 'failed', error: 'Chat creation failed; check existing chats', body: { title: 'T' } }, mac: 'laptop' });
  assert.match(html, /Couldn&#39;t start the chat: Chat creation failed; check existing chats/);
  assert.deepEqual(buttons(html), []);
});

test('a form on this Mac keeps its picks when another Mac has a chat with the same name', () => {
  const { CkCards } = ckPage().ctx;
  const mine = { kind: 'questions', questionsHash: 'h1', questions: [{ index: 0, text: 'Q', multiSelect: true, options: [{ key: '1', label: 'A' }] }] };
  const theirs = { ...mine, questionsHash: 'h2' };
  const html = () => CkCards.html({ key: 'ck-same', name: 'ck-same', pending: mine, mac: 'laptop' });
  const card = new El({ matches: ['[data-sig]'], dataset: { sig: unesc(/data-sig="([^"]*)"/.exec(html())[1]), name: 'ck-same', key: 'ck-same' } });
  CkCards.pick(new El({ dataset: { ck: 'pick', index: '0', key: '1' } }, card), () => mine);
  CkCards.html({ key: 'ck-same@mini', name: 'ck-same', pending: theirs, mac: 'mini', readOnly: true });
  assert.match(html(), /aria-pressed="true"/);
});

test('another Mac\'s cards link to its own page, or keep the old words without one', () => {
  const { CkCards } = ckPage().ctx, base = { key: 'ck-a@laptop', name: 'ck-a', mac: 'laptop', agent: 'Claude', readOnly: true };
  const q = { index: 0, text: 'Which?', options: [{ key: '1', label: 'a' }] };
  for (const pending of [permission(), { kind: 'choice', title: 'Q', options: [] }, { questions: [q, q] }, { questions: [q, q], questionsHash: 'h' }, null]) {
    const html = CkCards.html({ ...base, pending, unreadable: true, pageHref: 'https://l.example/new#/chats/ck-a' });
    assert.match(html, /<a class="btn signal" href="https:\/\/l\.example\/new#\/chats\/ck-a" rel="noopener">Answer on laptop<\/a>/);
    assert.match(CkCards.html({ ...base, pending, unreadable: true }), /<span>Answer at laptop\.<\/span>/);
  }
  assert.match(CkCards.html({ ...base, key: 'ck-a', readOnly: false, pending: null, unreadable: true }), /href="#\/chats\/ck-a\/terminal"/);
  assert.equal(CkCards.html({ ...base, pending: null }), '');
});
