'use strict';
const crypto = require('node:crypto');
const { normalizeBody, canonicalInput } = require('./prompt-reader');
const { persistentOption } = require('./readonly-classifier');

function freeTextOption(label) {
  return /^\s*(?:Type something(?:[.\s…:]|$)|Other(?:[.\s…:(]|$)|Chat about this(?:[.\s…:]|$))/i.test(String(label || '').replace(/\s+/g, ' '));
}

// One positive identity/shape check shared by human screen menus and the
// narrower Hermes relay. Parser evidence includes the anchored navigation footer.
function questionShape(pending, tool) {
  return tool?.evidenceSource === 'hook' && tool.name === 'AskUserQuestion' &&
    pending.singleQuestionDialog === true;
}

// Screen binding is deliberately independent of promptId/agrees(): unsupported
// tools still contribute their hook identity, preventing an identical next menu
// from accepting the previous menu's hash. Only UI/peer projections expose it.
function screenMenu(pending, { state } = {}) {
  if (state !== 'needs_you' || pending?.provider !== 'claude' ||
      pending.evidenceStable === false || pending.screenMenuSafe !== true || pending.clipped ||
      !Array.isArray(pending.approvalScope) || !Number.isFinite(pending.approvalScope[1]) ||
      !Array.isArray(pending.options) || pending.options.length < 2) return null;
  const tool = pending.toolUse || pending.screenToolUse;
  // Arbitrary answer text may contain permission keywords. Exempt it only
  // when both recorded hook identity and the complete dialog shape agree.
  const question = questionShape(pending, tool);
  // Hooks retain only an input digest, so these input checks do not run on
  // that path; the complete screen shape enforces single-question/single-select.
  const questions = tool?.name === 'AskUserQuestion' ? tool.input?.questions : null;
  if (Array.isArray(questions) && (questions.length !== 1 || questions[0]?.multiSelect === true)) return null;
  const options = pending.bindingOptions || pending.options;
  const identity = tool ? [tool.id ?? null, tool.name ?? null, tool.inputHash ||
    crypto.createHash('sha256').update(JSON.stringify(canonicalInput(tool.input ?? null))).digest('hex')] : null;
  const canon = JSON.stringify([
    pending.bindingTitle ?? pending.title ?? '',
    options.map(option => [String(option.key), option.label]),
    normalizeBody(pending.body ?? ''), pending.approvalScope, identity, question,
  ]);
  return {
    menuHash: crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16),
    fallback: 'screen',
    options: options.map(option => ({ ...option,
      ...(!question && persistentOption(option.label) ? { persistent: true } : {}),
      ...(freeTextOption(option.label) ? { freeText: true } : {}),
    })),
  };
}
const screenMenuHash = (pending, options) => screenMenu(pending, options)?.menuHash || null;
function hermesQuestionPromptId(menuHash, toolUseId) {
  return crypto.createHash('sha256').update(JSON.stringify({ scope: 'hermes', kind: 'question', menuHash, toolUseId })).digest('hex').slice(0, 16);
}
function screenQuestion(pending, options) {
  const tool = pending?.toolUse || pending?.screenToolUse;
  if (!questionShape(pending, tool) || !tool.id || pending.evidenceStable !== true ||
      typeof pending.questionBody !== 'string' || !pending.questionBody.trim() || !pending.approvalScope?.[0]) return null;
  const menu = screenMenu(pending, options);
  if (!menu) return null;
  // Human questions exempt ordinary answer text from the permission matcher;
  // Hermes retains the stricter persistent-option floor, even for such text.
  const fixed = menu.options.filter(option => /^[1-9]$/.test(String(option.key)) &&
    !option.persistent && !persistentOption(option.label) && !freeTextOption(option.label));
  if (!fixed.length) return null;
  return { ...menu, options: fixed, title: pending.questionBody, tool,
    promptId: hermesQuestionPromptId(menu.menuHash, tool.id),
    approvalBinding: { tool: 'AskUserQuestion', inputHash: menu.menuHash,
      sessionId: pending.approvalScope[0], episodeAt: pending.approvalScope[1] } };
}
// --- Multi-question AskUserQuestion dialogs (test/fixtures/ask-multi/PROTOCOL.md) ---
const collapse = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const RULE = /^[─━]{8,}\s*$/;
const ASK_OPTION = /^[\t ]*([❯›][\t ]*)?([1-9])[.)]\s+(.+?)\s*$/;
const ASK_FOOTER = /^Enter to select · (Tab\/Arrow keys|↑\/↓) to navigate( · ctrl\+g to edit in Vim)? · Esc to cancel$/;
function askTabs(line) {
  const multi = /^←\s+(.*?)\s+→$/.exec(line.trim());
  if (multi) {
    const tokens = multi[1].split(/\s{2,}/);
    if (tokens.pop() !== '✔ Submit' || !tokens.length) return null;
    const tabs = tokens.map(token => /^([☐☒]) (\S.*)$/.exec(token));
    return tabs.every(Boolean) ? { multi: true, tabs: tabs.map(m => ({ header: m[2], done: m[1] === '☒' })) } : null;
  }
  const single = /^ ?([☐☒]) ([^☐☒✔]+)$/.exec(line);
  return single ? { multi: false, tabs: [{ header: single[2].trim(), done: single[1] === '☒' }] } : null;
}
function askOptions(rest) {
  const options = [];
  let cursor = null, i = 0, nav = null;
  const point = key => { if (cursor !== null) throw new Error('two cursors'); cursor = key; };
  for (; i < rest.length && !RULE.test(rest[i]); i++) {
    const option = ASK_OPTION.exec(rest[i]);
    if (option) {
      if (Number(option[2]) !== options.length + 1) return null;
      options.push({ key: option[2], label: collapse(option[3]), more: '', checked: null });
      if (option[1]) point(option[2]);
      continue;
    }
    const next = /^\s*(❯)?\s+(Next|Submit)\s*$/.exec(rest[i]);
    if (next && options.length) { nav = { word: next[2], cursor: !!next[1] }; continue; }
    if (!options.length || !/^\s+\S/.test(rest[i])) return null;
    options.at(-1).more += ' ' + rest[i].trim(); // description, or the wrapped rest of a typed answer
  }
  const chat = ASK_OPTION.exec(rest[i + 1] || '');
  if (i >= rest.length || !chat || chat[1] || Number(chat[2]) !== options.length + 1 || chat[3] !== 'Chat about this') return null;
  const tail = rest.slice(i + 2).filter(line => line.trim());
  const footer = tail.length === 1 && ASK_FOOTER.exec(tail[0].trim());
  if (!footer) return null;
  // In text mode a "Next" row is the wrapped end of the typed answer, not navigation.
  if (nav && footer[2]) options.at(-1).more += ' ' + nav.word;
  else if (nav?.cursor) point('next');
  // Checkbox markers exist only on multiSelect frames, where every row has one; typed text keeps its brackets.
  const box = /^\[( |✔)\] (.*)$/;
  if (!footer[2] && options.every(option => box.test(option.label)))
    for (const option of options) { const [, mark, label] = box.exec(option.label); Object.assign(option, { label, checked: mark === '✔' }); }
  return { options, cursor, multiFooter: footer[1] !== '↑/↓', textMode: !!footer[2] };
}
function askReview(rest) {
  const entries = [];
  let i = 0;
  for (; i < rest.length && rest[i].trim(); i++) {
    const question = /^ ● (.+)$/.exec(rest[i]), answer = /^\s+→ (.*)$/.exec(rest[i]), last = entries.at(-1);
    if (question) entries.push({ question: question[1], answer: null });
    else if (answer && last && last.answer === null) last.answer = answer[1];
    else if (last && /^\s+\S/.test(rest[i])) last[last.answer === null ? 'question' : 'answer'] += ' ' + rest[i].trim();
    else return null;
  }
  const actions = rest.slice(i).filter(line => line.trim()).map(line => line.trim());
  if (actions.join('\n') !== '❯ 1. Submit answers\n2. Cancel' || !entries.length || entries.some(entry => entry.answer === null)) return null;
  return entries.map(entry => ({ question: collapse(entry.question), answer: collapse(entry.answer) }));
}
// The last complete dialog frame in a pane capture, or null.
function parseAskFrame(text) {
  const lines = normalizeBody(String(text ?? '')).split('\n');
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  let at = -1;
  for (let i = lines.length - 1; i > 0 && at < 0; i--) if (RULE.test(lines[i - 1]) && askTabs(lines[i])) at = i;
  if (at < 0 || lines[at + 1]?.trim()) return null;
  const bar = askTabs(lines[at]);
  let i = at + 2;
  const head = [];
  while (i < lines.length && lines[i].trim()) head.push(lines[i++]);
  const question = collapse(head.join(' '));
  const rest = lines.slice(i + 1);
  if (!question || lines[i]?.trim()) return null;
  if (question === 'Review your answers') {
    const review = bar.multi && askReview(rest);
    return review ? { kind: 'review', tabs: bar.tabs, review } : null;
  }
  try {
    const body = askOptions(rest);
    return body && body.multiFooter === bar.multi ? { kind: 'question', tabs: bar.tabs, question, ...body } : null;
  } catch (_) { return null; }
}
// Tool input -> projected questions. Free text and "Chat about this" take the next two digits, so
// every question needs fixed options + 2 <= 9;
// multiSelect free text and one-question multiSelect dialogs are screen-only (PROTOCOL.md).
function askQuestions(input) {
  const list = input?.questions;
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) return null;
  const questions = list.map((q, index) => {
    const options = Array.isArray(q?.options) ? q.options.map(option => typeof option?.label === 'string' ? collapse(option.label) : '') : [];
    if (typeof q?.question !== 'string' || !collapse(q.question) || typeof q.header !== 'string' || !collapse(q.header) ||
        (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') ||
        options.length < 1 || options.length > 7 || options.some(label => !label)) return null;
    const multiSelect = q.multiSelect === true;
    return { index, header: collapse(q.header), text: collapse(q.question), multiSelect,
      options: options.map((label, i) => ({ key: String(i + 1), label })), allowsFreeText: !multiSelect };
  });
  if (questions.some(q => !q) || (questions.length === 1 && questions[0].multiSelect)) return null;
  return questions;
}
const freeKey = question => String(question.options.length + 1);
function onQuestion(frame, questions, index) {
  const q = questions[index];
  return frame?.kind === 'question' && frame.tabs.length === questions.length &&
    frame.tabs.every((tab, i) => tab.header === questions[i].header) &&
    frame.question === q.text && frame.options.length === q.options.length + 1 &&
    q.options.every((option, i) => frame.options[i].label === option.label &&
      (frame.options[i].checked === null) === !q.multiSelect);
}
// Question 1 untouched: nothing answered, cursor on option 1, no text input focused.
function freshDialog(frame, questions) {
  const free = frame?.options?.at(-1);
  return onQuestion(frame, questions, 0) && frame.cursor === '1' && !frame.textMode &&
    frame.tabs.every(tab => !tab.done) && frame.options.every(option => !option.checked) &&
    free.label === (questions[0].multiSelect ? 'Type something' : 'Type something.');
}
function screenQuestions(pending, { state } = {}) {
  const tool = pending?.askTool;
  if (state !== 'needs_you' || pending?.provider !== 'claude' || pending.evidenceStable !== true ||
      !Array.isArray(pending.approvalScope) || !Number.isFinite(pending.approvalScope[1]) ||
      tool?.name !== 'AskUserQuestion' || !tool.id) return null;
  const questions = askQuestions(tool.input);
  if (!questions || !freshDialog(pending.askFrame, questions)) return null;
  const canon = JSON.stringify([questions, pending.approvalScope, tool.id,
    crypto.createHash('sha256').update(JSON.stringify(canonicalInput(tool.input))).digest('hex')]);
  return { questionsHash: crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16), questions };
}
const PLACEHOLDER = /^typesomething\.?$/i; // matched on squash(text), the form the landing check compares
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const squash = value => String(value).replace(/\s+/g, '');
// answers -> ordered { send, expect } steps (null on any invalid answer). `expect(frame)` is the
// evidence that `send` landed; the final step is the submit and has no expectation.
function answerSteps(questions, answers) {
  if (!Array.isArray(questions) || !questions.length || !Array.isArray(answers) || answers.length !== questions.length) return null;
  const byIndex = new Map();
  for (const answer of answers) {
    if (!answer || typeof answer !== 'object' || !Number.isInteger(answer.index) || byIndex.has(answer.index)) return null;
    byIndex.set(answer.index, answer);
  }
  const steps = [], expected = [];
  const last = questions.length - 1;
  const after = i => i < last ? frame => onQuestion(frame, questions, i + 1) && frame.tabs[i].done && frame.cursor === '1' && !frame.textMode
    : last === 0 ? null : frame => frame?.kind === 'review' && frame.review.length === questions.length &&
      frame.review.every((entry, j) => entry.question === questions[j].text && squash(entry.answer) === squash(expected[j]));
  const key = v => ({ t: 'key', v });
  for (const q of questions) {
    const answer = byIndex.get(q.index);
    if (!answer) return null;
    const keys = answer.keys === undefined ? [] : answer.keys;
    if (!Array.isArray(keys) || keys.some(k => typeof k !== 'string')) return null;
    const fixed = k => q.options.some(option => option.key === k);
    if (answer.text !== undefined) {
      const text = answer.text, free = freeKey(q);
      if (!q.allowsFreeText || typeof text !== 'string' || !text.trim() || text.length > 2000 || CONTROL_RE.test(text) || PLACEHOLDER.test(squash(text)) ||
          !(keys.length === 0 || (keys.length === 1 && keys[0] === free))) return null;
      const typing = frame => onQuestion(frame, questions, q.index) && frame.cursor === free && frame.textMode;
      expected.push(text);
      steps.push({ send: key(free), expect: typing },
        // Enter only once the field shows the whole text; a partial or truncated display stops the replay.
        { send: { t: 'text', v: text }, expect: frame => typing(frame) &&
          squash(frame.options.at(-1).label + frame.options.at(-1).more) === squash(text) },
        { send: key('Enter'), expect: after(q.index) });
    } else if (q.multiSelect) {
      const sorted = [...new Set(keys)].sort();
      if (!sorted.length || sorted.length !== keys.length || !sorted.every(fixed)) return null;
      expected.push(sorted.map(k => q.options[Number(k) - 1].label).join(', '));
      sorted.forEach((k, n) => steps.push({ send: key(k), expect: frame => onQuestion(frame, questions, q.index) &&
        frame.options.every(option => option.checked === sorted.slice(0, n + 1).includes(option.key)) }));
      steps.push({ send: key('Tab'), expect: after(q.index) });
    } else {
      if (keys.length !== 1 || !fixed(keys[0])) return null;
      expected.push(q.options[Number(keys[0]) - 1].label);
      steps.push({ send: key(keys[0]), expect: after(q.index) });
    }
  }
  if (last > 0) steps.push({ send: key('1'), expect: null });
  else steps.at(-1).expect = null;
  return steps;
}
module.exports = { screenMenu, screenMenuHash, freeTextOption, screenQuestion, hermesQuestionPromptId,
  parseAskFrame, screenQuestions, answerSteps };
