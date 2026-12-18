'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseAskFrame, screenQuestions, answerSteps } = require('../screen-menu');

const dir = path.join(__dirname, 'fixtures/ask-multi');
const frame = name => fs.readFileSync(path.join(dir, name + '.txt'), 'utf8');
const tools = JSON.parse(fs.readFileSync(path.join(dir, 'tool-inputs.json'), 'utf8'));
function pending(pane, tool = tools.ask, overrides = {}) {
  return { provider: 'claude', evidenceStable: true, approvalScope: ['session-1', 1234],
    askTool: tool, askFrame: parseAskFrame(pane), ...overrides };
}
const project = (pane, tool, overrides) => screenQuestions(pending(pane, tool, overrides), { state: 'needs_you' });

test('projects_three_questions_from_bound_tool', () => {
  const result = project(frame('ask-00-initial'));
  assert.match(result.questionsHash, /^[a-f0-9]{16}$/);
  assert.deepEqual(result.questions.map(q => [q.header, q.text, q.multiSelect, q.allowsFreeText, q.options.map(o => o.key + o.label).join()]), [
    ['Color', 'Which color?', false, true, '1Red,2Green,3Blue'],
    ['Pets', 'Which pets?', true, false, '1Cat,2Dog,3Fish'],
    ['Name', 'Which name?', false, true, '1Alpha,2Beta'],
  ]);
  assert.equal(project(frame('d-00-initial'), tools.d).questions.length, 1, 'one question with free text');
});

test('null_for_hook_digest_only', () => {
  const digest = { id: tools.ask.id, name: 'AskUserQuestion', inputHash: 'a'.repeat(64) };
  assert.equal(project(frame('ask-00-initial'), digest), null);
  assert.equal(project(frame('ask-00-initial'), null), null);
});

test('null_when_frame_not_on_first_question', () => {
  for (const name of ['ask-01-after-q1-key2', 'ask-05-after-q3-key3', 'ask-07-after-q3-enter', 'ask-09-reply'])
    assert.equal(project(frame(name)), null, name);
  assert.equal(project(frame('b-00-initial'), tools.ask), null, 'frame for a different tool');
  assert.equal(project(frame('ask-00-initial').replace(/Enter to select.*/, '')), null, 'footer cut off');
  assert.equal(project(frame('ask-00-initial').replace('  2. Green', '❯ 2. Green')), null, 'two cursors');
  assert.equal(project(frame('ask-00-initial').replace('☐ Name', '☐ Nam')), null, 'truncated header');
});

test('state, provider, episode and unstable evidence fail closed', () => {
  const pane = frame('ask-00-initial');
  for (const state of ['idle', 'running', undefined]) assert.equal(screenQuestions(pending(pane), { state }), null);
  for (const overrides of [{ provider: 'codex' }, { evidenceStable: false }, { approvalScope: ['s', null] }])
    assert.equal(project(pane, tools.ask, overrides), null);
});

test('hash_changes_when_any_option_changes', () => {
  const base = project(frame('ask-00-initial')).questionsHash;
  const changed = structuredClone(tools.ask);
  changed.input.questions[1].options[2].description = 'A goldfish';
  assert.notEqual(project(frame('ask-00-initial'), changed).questionsHash, base, 'description is part of the bound input');
  assert.notEqual(project(frame('ask-00-initial'), { ...tools.ask, id: 'toolu_other' }).questionsHash, base);
  assert.notEqual(project(frame('ask-00-initial'), tools.ask, { approvalScope: ['session-1', 1235] }).questionsHash, base);
  const relabel = structuredClone(tools.ask);
  relabel.input.questions[0].options[0].label = 'Rouge';
  assert.equal(project(frame('ask-00-initial'), relabel), null, 'screen no longer agrees');
  assert.equal(project(frame('ask-00-initial').replace('1. Red', '1. Rouge'), relabel)?.questionsHash !== base, true);
});

test('multiSelect one-question dialogs and multiSelect free text are not offered', () => {
  const single = structuredClone(tools.d);
  single.input.questions[0].multiSelect = true;
  assert.equal(project(frame('d-00-initial'), single), null);
  const { questions } = project(frame('ask-00-initial'));
  assert.equal(answerSteps(questions, [{ index: 0, keys: ['1'] }, { index: 1, text: 'Hamster' }, { index: 2, keys: ['1'] }]), null);
});

function replay(questions, answers, initial, frames) {
  const steps = answerSteps(questions, answers);
  assert.ok(steps, 'answers accepted');
  assert.equal(steps.length, frames.length + 1);
  assert.equal(steps.at(-1).expect, null, 'final submit has no expectation');
  frames.forEach((name, i) => {
    assert.ok(steps[i].expect(parseAskFrame(frame(name))), `step ${i} accepts ${name}`);
    const before = i ? frames[i - 1] : initial;
    assert.equal(steps[i].expect(parseAskFrame(frame(before))), false, `step ${i} refuses the frame before it (${before})`);
  });
  return steps.map(step => step.send);
}

test('answers_replays_protocol_in_order (recorded frames)', () => {
  const { questions } = project(frame('ask-00-initial'));
  const sends = replay(questions, [{ index: 0, keys: ['2'] }, { index: 1, keys: ['3', '1'] }, { index: 2, text: 'Gamma zeta' }], 'ask-00-initial',
    ['ask-01-after-q1-key2', 'ask-02-after-q2-key1', 'ask-03-after-q2-key3', 'ask-04-after-q2-tab', 'ask-05-after-q3-key3', 'ask-06-after-q3-text', 'ask-07-after-q3-enter']);
  assert.deepEqual(sends, [{ t: 'key', v: '2' }, { t: 'key', v: '1' }, { t: 'key', v: '3' }, { t: 'key', v: 'Tab' },
    { t: 'key', v: '3' }, { t: 'text', v: 'Gamma zeta' }, { t: 'key', v: 'Enter' }, { t: 'key', v: '1' }]);
  const one = project(frame('d-00-initial'), tools.d).questions;
  assert.deepEqual(replay(one, [{ index: 0, text: 'Karak chai' }], 'd-00-initial', ['d-01-key3', 'd-02-typed']),
    [{ t: 'key', v: '3' }, { t: 'text', v: 'Karak chai' }, { t: 'key', v: 'Enter' }]);
  const two = project(frame('c-00-initial'), tools.c).questions;
  const steps = answerSteps(two, [{ index: 0, keys: ['1'] }, { index: 1, keys: ['2'] }]);
  assert.deepEqual(steps.map(step => step.send.v), ['1', '2', 'Tab', '1']);
  assert.ok(steps[1].expect(parseAskFrame(frame('c-01-q2-toggled'))));
  assert.ok(steps[2].expect(parseAskFrame(frame('c-02-q2-tab'))), 'last multiSelect Tab reaches review');
});

test('review frame must show exactly the answers being submitted', () => {
  const { questions } = project(frame('ask-00-initial'));
  const steps = answerSteps(questions, [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1', '3'] }, { index: 2, text: 'Gamma zeta' }]);
  const review = parseAskFrame(frame('ask-07-after-q3-enter'));
  assert.ok(steps.at(-2).expect(review));
  const other = answerSteps(questions, [{ index: 0, keys: ['1'] }, { index: 1, keys: ['1', '3'] }, { index: 2, text: 'Gamma zeta' }]);
  assert.equal(other.at(-2).expect(review), false, 'Red was answered but the review says Green');
});

test('answers_rejects_incomplete_or_foreign_keys', () => {
  const { questions } = project(frame('ask-00-initial'));
  const good = [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1'] }, { index: 2, keys: ['1'] }];
  assert.ok(answerSteps(questions, good));
  for (const answers of [
    good.slice(0, 2),
    [...good.slice(0, 2), { index: 1, keys: ['1'] }],
    [{ index: 0, keys: ['4'] }, good[1], good[2]],
    [{ index: 0, keys: ['1', '2'] }, good[1], good[2]],
    [good[0], { index: 1, keys: [] }, good[2]],
    [good[0], { index: 1, keys: ['1', '1'] }, good[2]],
    [good[0], { index: 1, keys: [1] }, good[2]],
    [good[0], good[1], { index: 2, text: '' }],
    [good[0], good[1], { index: 2, text: 'two\nlines' }],
    [good[0], good[1], { index: 2, text: 'x'.repeat(2001) }],
    [good[0], good[1], { index: 2, keys: ['1'], text: 'Gamma' }],
    [good[0], good[1], { index: 7, keys: ['1'] }],
    'nope', null,
  ]) assert.equal(answerSteps(questions, answers), null, JSON.stringify(answers));
  assert.ok(answerSteps(questions, [good[0], good[1], { index: 2, keys: ['3'], text: 'Gamma' }]), 'free-text key plus text');
});

test('free text lands only when the whole text shows (wrapped, truncated, placeholder)', () => {
  const { questions } = project(frame('ask-00-initial'));
  const answers = text => [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1'] }, { index: 2, text }];
  const typed = frame('ask-06-after-q3-text');
  const typedStep = text => answerSteps(questions, answers(text)).find(step => step.send.t === 'text');
  assert.ok(typedStep('Gamma zeta').expect(parseAskFrame(typed)));
  assert.equal(typedStep('Gamma zeta and more').expect(parseAskFrame(typed)), false, 'a partly rendered paste never gets Enter');
  const wrapped = typed.replace('❯ 3. Gamma zeta', '❯ 3. Gamma\n     zeta and more');
  assert.ok(typedStep('Gamma zeta and more').expect(parseAskFrame(wrapped)), 'a wrapped display counts as the whole text');
  assert.equal(typedStep('Gamma zeta and more').expect(parseAskFrame(typed.replace('❯ 3. Gamma zeta', '❯ 3. Gamma zeta an…'))), false, 'truncated: stop');
  for (const placeholder of ['Type something.', 'Type something', ' type   something. ', 'Type some thing', 'TypeSomething.'])
    assert.equal(answerSteps(questions, answers(placeholder)), null, 'the placeholder can never prove the text landed');
});

test('dialogs whose options would need a two-digit key stay screen-only', () => {
  const big = structuredClone(tools.ask);
  big.input.questions[1].options = Array.from({ length: 8 }, (_, i) => ({ label: 'Pet ' + i, description: '' }));
  assert.equal(project(frame('ask-00-initial'), big), null, 'question 2 has 8 options: free text would be 9 and Chat about this 10');
  const seven = structuredClone(tools.ask);
  seven.input.questions[1].options = Array.from({ length: 7 }, (_, i) => ({ label: 'Pet ' + i, description: '' }));
  assert.notEqual(project(frame('ask-00-initial'), seven), null, '7 options still fit');
});

test('checkbox markers are read only on multiSelect frames, never on typed text', () => {
  const single = parseAskFrame(frame('ask-00-initial').replace('1. Red', '1. [ ] Red'));
  assert.equal(single.options[0].label, '[ ] Red', 'a single-select label that starts like a checkbox stays as written');
  assert.equal(single.options[0].checked, null);
  const typed = parseAskFrame(frame('ask-06-after-q3-text').replace('3. Gamma zeta', '3. [ ] note to self'));
  assert.equal(typed.options.at(-1).label, '[ ] note to self');
  assert.equal(parseAskFrame(frame('ask-02-after-q2-key1')).options[0].checked, true, 'multiSelect still parses');
  const { questions } = project(frame('ask-00-initial'));
  assert.ok(questions.every(q => !(q.multiSelect && q.allowsFreeText)), 'multiSelect never offers free text');
});

test('the next question counts as reached only when it is fresh (cursor on 1, no text input)', () => {
  const { questions } = project(frame('ask-00-initial'));
  const steps = answerSteps(questions, [{ index: 0, keys: ['2'] }, { index: 1, keys: ['1'] }, { index: 2, keys: ['1'] }]);
  const landed = parseAskFrame(frame('ask-01-after-q1-key2'));
  assert.ok(steps[0].expect(landed));
  assert.equal(steps[0].expect({ ...landed, cursor: '3' }), false);
  assert.equal(steps[0].expect({ ...landed, textMode: true }), false);
});

test('Next/Submit rows are navigation only outside text mode; malformed inputs fail closed', () => {
  const typed = parseAskFrame(frame('ask-06-after-q3-text').replace('❯ 3. Gamma zeta', '❯ 3. Gamma\n     Next'));
  assert.equal(typed.options.at(-1).label + typed.options.at(-1).more, 'Gamma Next', 'typed text that reads Next stays text');
  const longer = parseAskFrame(frame('ask-02-after-q2-key1').replace('❯ 1. [✔] Cat', '  1. [✔] Cat').replace('     Next', '❯    Next later'));
  assert.equal(longer, null, 'a row that only starts with Next is not the navigation row (and two cursors are refused)');
  const bad = structuredClone(tools.ask); bad.input.questions[0].options[0].label = 42;
  assert.equal(project(frame('ask-00-initial'), bad), null, 'labels must be strings');
  assert.equal(answerSteps([], []), null);
});
