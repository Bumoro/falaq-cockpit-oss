'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ckPage, root } = require('./_ck-page.js');

const text = (id, value) => ({ type: 'text', id, text: value });
const tool = (id, name, label) => ({ type: 'tool', id, name, label, status: 'done' });
const count = (html, re) => (html.match(re) || []).length;

test('one bubble per assistant update, steps folded', () => {
  const { CkConversation } = ckPage().ctx;
  const turns = [
    { role: 'you', ts: '2026-12-09T10:00:00Z', blocks: [text('u1', 'Make the report')] },
    { role: 'claude', ts: '2026-12-09T10:01:00Z', blocks: [text('a1', 'Reading the files first.'), tool('t1', 'Read', '/w/a.csv'), tool('t2', 'Bash', 'node build.js'), text('a2', 'Done. The report is saved.')] },
  ];
  const view = CkConversation.html(turns, { key: 'ck-a', agent: 'Claude' });
  assert.equal(count(view.body, /class="msg me"/g), 1);
  assert.equal(count(view.body, /class="msg them"/g), 2);
  assert.equal(count(view.body, /<details class="steps">/g), 1);
  assert.match(view.body, /<summary>2 steps · Ran node build\.js<\/summary>/);
  assert.match(view.body, /<li dir="auto">Read a\.csv<\/li>/);
});

test('long command wraps and has Copy', () => {
  const { CkConversation } = ckPage().ctx;
  const long = 'node scripts/build-report.js ' + '--flag value '.repeat(40);
  const view = CkConversation.html([{ role: 'claude', blocks: [text('a', 'Run this:\n\n```bash\n' + long + '\n```')] }], { key: 'ck-b' });
  assert.match(view.body, /<div class="md-code-block"><button type="button" class="copy" data-copy>Copy<\/button>/);
  const css = fs.readFileSync(path.join(root, 'src', 'ck-ui.css'), 'utf8');
  assert.match(css, /\.md-code-block pre,\.code pre\{[^}]*white-space:pre-wrap;overflow-wrap:anywhere/);
});

test('chat that ends while open shows the Ended bar with Resume and no question card', () => {
  const { CkConversation } = ckPage().ctx;
  const turns = [{ role: 'claude', blocks: [text('a', 'Which one?')] }];
  const open = CkConversation.html(turns, { key: 'ck-c', pendingHtml: '<section class="ask">Q</section>', working: false });
  assert.match(open.body, /class="ask"/);
  assert.equal(open.endbar, '');
  const ended = CkConversation.html(turns, { key: 'ck-c', pendingHtml: '<section class="ask">Q</section>', ended: true, canResume: true, working: true });
  assert.doesNotMatch(ended.body, /class="ask"|is working/);
  assert.match(ended.endbar, /This chat has ended\.<\/span><button type="button" class="btn primary" data-ck="resume">Resume chat<\/button>/);
  assert.doesNotMatch(CkConversation.html(turns, { key: 'ck-c', ended: true, canResume: false }).endbar, /Resume/);
});

test('2,000-message transcript renders 200 and loads 200 more on scroll-top', () => {
  const { CkConversation } = ckPage().ctx;
  const turns = Array.from({ length: 2000 }, (_, i) => ({ role: i % 2 ? 'claude' : 'you', blocks: [text('m' + i, 'message ' + i)] }));
  const first = CkConversation.html(turns, { key: 'ck-long' });
  assert.equal(count(first.body, /class="msg /g), 200);
  assert.match(first.body, /message 1999/);
  assert.doesNotMatch(first.body, /message 1799</);
  assert.match(first.body, /data-older/);
  CkConversation.showOlder('ck-long');
  const second = CkConversation.html(turns, { key: 'ck-long' });
  assert.equal(count(second.body, /class="msg /g), 400);
  assert.match(second.body, /message 1600</);
  assert.equal(count(CkConversation.html(turns, { key: 'ck-other' }).body, /class="msg /g), 200);
});

test('markdown is escaped: the live-xss payloads stay inert', () => {
  const { CkConversation } = ckPage().ctx;
  const payloads = ['<img src=x onerror=alert(1)>', 'x"><img src=x onerror=alert(1)><span class="', '<script>alert(1)</script>', '[x](javascript:alert(1))'];
  for (const payload of payloads) {
    const view = CkConversation.html([{ role: 'claude', blocks: [text('a', payload)] }, { role: 'you', blocks: [text('b', payload)] }], { key: 'ck-x', agent: payload });
    assert.doesNotMatch(view.body, /<script|<img|<[^>]*\sonerror=|href="javascript:/i, payload);
  }
});

test('render keeps the reader in place and follows only from the bottom', () => {
  const { CkConversation } = ckPage().ctx;
  const parts = { scroll: { scrollTop: 0, scrollHeight: 1000, clientHeight: 400 }, col: { innerHTML: '', querySelectorAll: () => [], querySelector: () => null }, banner: {}, endbar: {} };
  const container = { querySelector: sel => parts[/data-part="(\w+)"/.exec(sel)[1]] };
  const turns = n => Array.from({ length: n }, (_, i) => ({ role: 'claude', blocks: [text('m' + i, 'm' + i)] }));
  CkConversation.render(container, turns(3), { key: 'ck-r' });
  assert.equal(parts.scroll.scrollTop, 1000);
  parts.scroll.scrollTop = 100;
  parts.scroll.scrollHeight = 1200;
  CkConversation.render(container, turns(4), { key: 'ck-r' });
  assert.equal(parts.scroll.scrollTop, 100);
});

test('a closed chat on this Mac shows the Ended bar, not the other-Mac read-only banner', () => {
  const { CkConversation } = ckPage().ctx;
  const view = CkConversation.html([], { key: 'ck-c', local: true, readOnly: true, ended: true, mac: 'laptop' });
  assert.equal(view.banner, '');
  assert.match(view.endbar, /This chat has ended/);
  assert.match(CkConversation.html([], { key: 'ck-p@mini', local: false, readOnly: true, mac: 'mini' }).banner, /Read only here/);
});

test('at the start of the server window the conversation says older messages are not available', () => {
  const { CkConversation } = ckPage().ctx;
  const turns = n => Array.from({ length: n }, (_, i) => ({ role: 'claude', blocks: [text('w' + i, 'w ' + i)] }));
  CkConversation.showOlder('ck-w');
  const full = CkConversation.html(turns(400), { key: 'ck-w' });
  assert.doesNotMatch(full.body, /data-older/);
  assert.match(full.body, /Older messages aren't available here yet/);
  assert.doesNotMatch(CkConversation.html(turns(30), { key: 'ck-short' }).body, /Older messages/);
});

test('working indicator with elapsed time; starting and startup-question states never say working', () => {
  const { CkConversation } = ckPage().ctx;
  const turns = [{ role: 'you', blocks: [text('u', 'Go')] }];
  const working = CkConversation.html(turns, { key: 'ck-w', agent: 'Codex', working: true, since: 1700000000000 }).body;
  assert.match(working, /<div class="working-now" role="status"><span class="dots" aria-hidden="true">(?:<i><\/i>){3}<\/span>Codex is working<time aria-hidden="true" data-since="1700000000000"><\/time><\/div>/);
  assert.doesNotMatch(CkConversation.html(turns, { key: 'ck-w', working: false }).body, /working-now/);
  const asking = CkConversation.html(turns, { key: 'ck-q', startup: 'question', local: true }).body;
  assert.match(asking, /Waiting at a question in the terminal/);
  assert.match(asking, /href="#\/chats\/ck-q\/terminal">Open the terminal to answer/);
  assert.doesNotMatch(asking, /is working/);
  assert.match(CkConversation.html(turns, { key: 'ck-s', startup: 'starting', agent: 'Claude' }).body, /<p class="note starting" role="status">Starting Claude…<\/p>/);
  const css = fs.readFileSync(path.join(root, 'src', 'ck-ui.css'), 'utf8');
  assert.match(css, /\.dots i\{[^}]*animation:pulse/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'ck-theme.css'), 'utf8'), /prefers-reduced-motion:reduce\)\{\*\{animation:none!important/);
});

test('a first message that never reached the chat is shown with its reason and text', () => {
  const { CkConversation } = ckPage().ctx;
  const dead = CkConversation.html([], { key: 'ck-d', agent: 'Codex', mac: 'laptop', ended: true, undelivered: 'Fix <the> report' }).body;
  assert.match(dead, /<section class="ask" role="alert" aria-label="First message not sent">/);
  assert.match(dead, /Codex closed right after it started, so your first message was not sent\. Run it in Terminal on laptop to see why\./);
  assert.match(dead, /<pre>Fix &lt;the&gt; report<\/pre>/);
  assert.match(CkConversation.html([], { key: 'ck-a', agent: 'Claude', undelivered: 'x', local: true }).body, /did not get ready in time/);
  assert.doesNotMatch(CkConversation.html([], { key: 'ck-n' }).body, /First message not sent/);
  const inBox = CkConversation.html([], { key: 'ck-b', agent: 'Codex', undelivered: 'x', inBox: true, local: true }).body;
  assert.match(inBox, /left in its input box\. Check the draft in the terminal and press Enter\./);
  assert.match(inBox, /href="#\/chats\/ck-b\/terminal">Open the terminal</);
  assert.doesNotMatch(inBox, /Send it again below/);
  assert.match(inBox, /<pre>x<\/pre>/, 'the first message stays copyable while it sits in the input box');
  const closed = CkConversation.html([], { key: 'ck-b', agent: 'Codex', mac: 'laptop', undelivered: 'Fix it', inBox: true, ended: true, local: true }).body;
  assert.match(closed, /Codex closed right after it started/);
  assert.match(closed, /<pre>Fix it<\/pre>/, 'an ended chat gives the message back to copy');
  assert.doesNotMatch(closed, /Open the terminal</);
  const remote = CkConversation.html([], { key: 'ck-r', agent: 'Claude', mac: 'mini', undelivered: 'Do the thing', inBox: true, local: false }).body;
  assert.match(remote, /Open this chat on mini to send it\./);
  assert.match(remote, /<pre>Do the thing<\/pre>/, 'a resend is the fix, so the text stays copyable');
  assert.doesNotMatch(remote, /Send it again below|Open the terminal</);
  const both = CkConversation.html([], { key: 'ck-g', startup: 'question', undelivered: 'x', local: true }).body;
  assert.match(both, /Waiting at a question in the terminal/);
  assert.doesNotMatch(both, /First message not sent/, 'the startup question card stands alone');
});

test('another Mac\'s chat offers its own page, with the asleep note when it is offline', () => {
  const { CkConversation } = ckPage().ctx, state = { key: 'ck-p@laptop', local: false, readOnly: true, mac: 'laptop', pageHref: 'https://l.example/new#/chats/ck-p' };
  assert.match(CkConversation.html([], state).banner, /<a class="btn" href="https:\/\/l\.example\/new#\/chats\/ck-p" rel="noopener">Open on laptop<\/a>/);
  assert.match(CkConversation.html([], { ...state, offline: true }).banner, /laptop is offline\. It may be asleep\..*Open on laptop/);
  assert.match(CkConversation.html([], { ...state, ended: true }).banner, /Open on laptop<\/a>/, 'an ended chat keeps its link');
  assert.match(CkConversation.html([], { ...state, startup: 'question' }).body, /Answer on laptop<\/a>/);
  assert.match(CkConversation.html([], { ...state, pageHref: '', offline: true }).banner, /<b>laptop is offline\.<\/b>/);
});
