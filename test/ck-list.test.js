'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ckPage } = require('./_ck-page.js');

const now = Date.now();
const chat = (name, extra = {}) => ({ name, title: name.toUpperCase(), alive: true, createdAt: now - 60000, cwd: '/w/' + name, ...extra });
const session = (name, state, extra = {}) => ({ sessionId: 'sid-' + name, chatName: name, state, cwd: '/w/' + name, provider: 'claude', lastActivityAt: now - 1000, ...extra });
const questions = n => ({ kind: 'questions', questionsHash: 'h', questions: Array.from({ length: n }, (_, i) => ({ index: i, text: 'Q' + i, options: [{ key: '1', label: 'a' }] })) });
const keys = html => [...html.matchAll(/data-key="([^"]+)"/g)].map(m => m[1]);

test('needs-you chats sort first with their count', () => {
  const page = ckPage(), el = { innerHTML: '' };
  const data = {
    chats: [chat('ck-a'), chat('ck-b'), chat('ck-c')],
    sessions: [session('ck-a', 'running', { lastActivityAt: now }), session('ck-b', 'needs_you', { pending: questions(2) }), session('ck-c', 'idle')],
  };
  const out = page.ctx.CkList.render(el, data);
  assert.equal(keys(el.innerHTML)[0], 'ck-b');
  assert.equal(out.total, 2);
  assert.match(el.innerHTML, /data-key="ck-b"[^]*?<span class="badge" aria-label="2 waiting for you">2<\/span>/);
  assert.match(el.innerHTML, /<div class="sec need">Needs you <span class="badge">2<\/span>/);
});

test('ended, view-only and closed chats go to folded sections', () => {
  const page = ckPage(), el = { innerHTML: '' };
  page.ctx.CkList.render(el, {
    chats: [chat('ck-live'), chat('ck-dead', { alive: false })],
    closed: [chat('ck-gone', { closed: Date.now() })],
    sessions: [session('ck-live', 'idle'), { sessionId: 'outside-1', state: 'idle', cwd: '/w/x', provider: 'claude', lastActivityAt: now }],
  });
  const fold = id => el.innerHTML.split(`data-fold="${id}"`)[1]?.split('</details>')[0] || '';
  assert.match(fold('ended'), /data-key="ck-dead"/);
  assert.match(fold('external'), /data-key="s-outside-1"/);
  assert.match(fold('closed'), /data-key="ck-gone"/);
  assert.match(el.innerHTML, /View only · started outside Cockpit/);
  assert.doesNotMatch(el.innerHTML.split('<details')[0], /ck-dead|outside-1|ck-gone/);
});

test('rows from another Mac carry its label and open read-only; a Mac filter shows with two Macs', () => {
  const page = ckPage(), el = { innerHTML: '' };
  const fleet = {
    hosts: [{ alias: 'laptop', local: true, status: 'online' }, { alias: 'mini', status: 'online' }],
    chats: [{ ...chat('ck-here'), host: 'laptop' }, { ...chat('ck-there'), host: 'mini' }],
    sessions: [{ ...session('ck-here', 'idle'), host: 'laptop' }, { ...session('ck-there', 'idle'), host: 'mini' }],
  };
  page.ctx.CkList.render(el, { fleet });
  assert.match(el.innerHTML, /data-key="ck-there@mini" data-readonly/);
  assert.match(el.innerHTML, /href="#\/chats\/ck-there%40mini"/);
  assert.match(el.innerHTML, /mini · read only/);
  assert.match(el.innerHTML, /data-key="ck-here"(?! data-readonly)/);
  assert.match(el.innerHTML, /<span class="rp" dir="auto">laptop<\/span>/);
  assert.match(el.innerHTML, /data-filter="mini"/);
  page.ctx.CkList.render(el, { fleet, filterMac: 'mini' });
  assert.deepEqual(keys(el.innerHTML), ['ck-there@mini']);
});

test('a Hermes start-a-chat request is a Needs you row', () => {
  const page = ckPage(), el = { innerHTML: '' };
  const out = page.ctx.CkList.render(el, { chats: [], sessions: [], approvals: { approvals: [{ id: 'a1', status: 'pending', body: { title: 'Fix the footer' } }, { id: 'a2', status: 'denied' }] } });
  assert.equal(out.total, 1);
  assert.deepEqual(keys(el.innerHTML), ['req-a1']);
});

test('route parsing', () => {
  const { CkRouter } = ckPage().ctx;
  const plain = r => JSON.parse(JSON.stringify(r));
  assert.deepEqual(plain(CkRouter.parse('#/chats/ck-abc/terminal')), { view: 'chats', chat: 'ck-abc', sub: 'terminal', section: '' });
  assert.deepEqual(plain(CkRouter.parse('#/chats/ck-abc%40mini')), { view: 'chats', chat: 'ck-abc@mini', sub: '', section: '' });
  assert.deepEqual(plain(CkRouter.parse('#/more/tasks')), { view: 'more', chat: '', sub: '', section: 'tasks' });
  assert.deepEqual(plain(CkRouter.parse('#/nowhere/x')), { view: 'chats', chat: '', sub: '', section: '' });
  assert.deepEqual(plain(CkRouter.parse('#/chats/<script>')), { view: 'chats', chat: '', sub: '', section: '' });
});

test('40 chats render in under 50 ms', () => {
  const page = ckPage(), el = { innerHTML: '' };
  const names = Array.from({ length: 40 }, (_, i) => 'ck-n' + i);
  const data = { chats: names.map(n => chat(n)), sessions: names.map((n, i) => session(n, i % 5 ? 'idle' : 'needs_you', i % 5 ? {} : { pending: questions(1) })) };
  page.ctx.CkList.render(el, data);
  const start = process.hrtime.bigint();
  page.ctx.CkList.render(el, { ...data, sessions: data.sessions.map(s => ({ ...s, lastActivityAt: s.lastActivityAt + 1 })) });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(keys(el.innerHTML).length, 40);
  assert.ok(ms < 50, `${ms} ms`);
});

test('only this Mac\'s own stopped chats can be resumed; another Mac\'s stay read-only', () => {
  const { CkList } = ckPage().ctx;
  const dead = (name, host) => ({ ...chat(name, { alive: false, transcriptPath: '/t/' + name + '.jsonl', profile: 'dev' }), host });
  const fleet = {
    hosts: [{ alias: 'laptop', local: true, status: 'online' }, { alias: 'mini', status: 'online' }],
    chats: [dead('ck-here', 'laptop'), dead('ck-there', 'mini')],
    sessions: [],
  };
  const rows = CkList.rows({ fleet });
  const by = key => rows.find(r => r.key === key);
  assert.equal(by('ck-here').canResume, true);
  assert.equal(by('ck-there@mini').canResume, false);
  assert.equal(CkList.rows({ closed: [chat('ck-gone', { closed: 1, transcriptPath: '/t/x' })] }).find(r => r.key === 'ck-gone').canResume, false);
});

test('request rows take createdAt as ms or ISO and sort oldest wait first', () => {
  const { CkList } = ckPage().ctx;
  const now = Date.now();
  const rows = CkList.rows({ approvals: { approvals: [
    { id: 'new', status: 'pending', createdAt: now - 60000, body: {} },
    { id: 'old', status: 'pending', createdAt: new Date(now - 3600000).toISOString(), body: {} },
  ] } });
  assert.deepEqual([...rows.map(r => r.at)], [now - 60000, now - 3600000]);
  const el = { innerHTML: '' };
  CkList.render(el, { approvals: { approvals: [{ id: 'x', status: 'pending', createdAt: now - 120000, body: {} }] } });
  assert.match(el.innerHTML, /<time>2m<\/time>/);
});

test('a request this page answered that failed stays listed with the server\'s reason', () => {
  const { CkList } = ckPage().ctx;
  const approvals = { approvals: [{ id: 'f', status: 'failed', error: 'Chat creation failed', createdAt: Date.now(), body: { title: 'T' } }, { id: 'g', status: 'failed', body: {} }] };
  const rows = CkList.rows({ approvals, keepRequests: new Set(['f']) });
  assert.deepEqual([...rows.map(r => r.key)], ['req-f']);
  assert.equal(rows[0].count, 0);
  assert.match(rows[0].preview, /Couldn't start/);
});

test('Codex and Antigravity chats on this Mac show their screen, as /m does', () => {
  const { CkList } = ckPage().ctx;
  const rows = CkList.rows({ chats: [chat('ck-cl'), chat('ck-cx', { provider: 'codex' }), chat('ck-ag', { provider: 'agy' }), chat('ck-ol', { provider: 'ollama', mediated: true })], sessions: [] });
  const by = key => rows.find(r => r.key === key);
  assert.equal(by('ck-cl').screenOnly, false);
  assert.equal(by('ck-cx').screenOnly, true);
  assert.equal(by('ck-ag').screenOnly, true);
  assert.equal(by('ck-ol').screenOnly, false);
});

test('before its first prompt a chat is starting, waiting or at a startup question, never working', () => {
  const { CkList } = ckPage().ctx;
  const state = (c, s = []) => Object.fromEntries(CkList.rows({ chats: c, sessions: s }).map(r => [r.key, [r.state, r.section, r.count, r.preview]]));
  const rows = state([
    chat('ck-boot', { pendingPrompt: 'Make the report' }),
    chat('ck-ask', { pendingPrompt: 'Make the report', startupQuestion: now }),
    chat('ck-empty'),
    chat('ck-busy', { firstPromptSentAt: now - 5000 }),
    chat('ck-typed'),
    chat('ck-lost', { pendingPrompt: 'Make the report', promptUndelivered: true }),
    chat('ck-past', { startupQuestion: now, firstPromptSentAt: now }),
  ], [session('ck-typed', 'running', { promptCount: 1, lastPromptAt: now - 2000 }), session('ck-past', 'running', { promptCount: 1 })]);
  assert.equal(rows['ck-past'][0], 'working', 'a started session outranks a stale startup flag');
  const codex = state([chat('ck-cx', { provider: 'codex', startupQuestion: now, pendingPrompt: 'go' })],
    [{ sessionId: 'codex-pending-ck-cx', chatName: 'ck-cx', provider: 'codex', state: 'running', cwd: '/w/ck-cx' }]);
  assert.deepEqual(codex['ck-cx'].slice(0, 2), ['needs', 'needs'], 'a placeholder Codex session is not a started one');
  const asked = state([chat('ck-q', { promptUndelivered: true, pendingPrompt: 'go' })], [session('ck-q', 'needs_you', { pending: { kind: 'permission', options: [] } })]);
  assert.equal(asked['ck-q'][3], 'Wants your OK to continue', 'a live approval outranks the lost first message');
  const quiet = now - 11 * 60 * 1000;
  const parked = state([chat('ck-park', { startupQuestion: now, createdAt: quiet - 60000 })], [session('ck-park', 'running', { lastActivityAt: quiet })]);
  assert.equal(parked['ck-park'][1], 'active', "this launch's own session (no placeholder) outranks the flag");
  // A resumed chat stuck before SessionStart: the previous run's ended session must not hide its question.
  const resumed = state([chat('ck-res', { startupQuestion: now, resumedAt: now - 5000, createdAt: now - 3600000 })],
    [session('ck-res', 'ended', { lastActivityAt: now - 600000 })]);
  assert.deepEqual(resumed['ck-res'].slice(0, 2), ['needs', 'needs']);
  const stale = state([chat('ck-st', { provider: 'agy', startupQuestion: now, createdAt: quiet, lastActivityAt: quiet })]);
  assert.deepEqual(stale['ck-st'].slice(0, 2), ['needs', 'needs'], 'a quiet (stale) live chat still shows its startup question');
  const answered = state([chat('ck-ans', { firstPromptSentAt: now })], [session('ck-ans', 'idle', { lastPrompt: 'Pick one', lastNotification: { message: 'Claude needs your permission' } })]);
  assert.equal(answered['ck-ans'][3], 'You: Pick one', 'an answered notification is not the preview any more');
  // A turn typed in the terminal after a lost first message: the session's state rules again.
  const typed = state([chat('ck-ty', { pendingPrompt: 'go', promptUndelivered: true, createdAt: now - 60000 })],
    [session('ck-ty', 'running', { lastPromptAt: now - 1000, lastPrompt: 'something else' })]);
  assert.equal(typed['ck-ty'][0], 'working');
  assert.equal(typed['ck-ty'][3], 'You: something else');
  const answeredQ = state([chat('ck-aq', { provider: 'agy', startupQuestion: now - 2000, createdAt: now - 60000 })],
    [{ sessionId: 'agy-1', chatName: 'ck-aq', provider: 'antigravity', state: 'running', lastActivityAt: now - 90000, lastPromptAt: now - 1000 }]);
  assert.notEqual(answeredQ['ck-aq'][1], 'needs', 'a prompt of this launch means the startup question was answered');
  for (const provider of ['agy', 'ollama', 'claude', 'codex']) {
    const lost = state([chat('ck-l', { provider, pendingPrompt: 'go', promptUndelivered: true })]);
    assert.notEqual(lost['ck-l'][0], 'working', provider + ': an undelivered first message is never working');
  }
  assert.deepEqual(rows['ck-lost'].slice(0, 2), ['idle', 'active']);
  assert.equal(rows['ck-lost'][3], 'First message not sent');
  assert.deepEqual(rows['ck-boot'].slice(0, 2), ['starting', 'active']);
  assert.deepEqual(rows['ck-ask'], ['needs', 'needs', 1, 'Waiting at a question in the terminal']);
  assert.deepEqual(rows['ck-empty'].slice(0, 2), ['idle', 'active']);
  assert.equal(rows['ck-busy'][0], 'working');
  // A resumed Claude chat: SessionStart marks it running but its prompt fields are the last run's.
  const back = (extra = {}) => state([chat('ck-back', { resumedAt: now - 5000, createdAt: now - 3600000, firstPromptSentAt: now - 3500000 })],
    [session('ck-back', 'running', { promptCount: 4, lastPromptAt: now - 600000, lastPrompt: 'old task', ...extra })])['ck-back'][0];
  assert.equal(back(), 'idle', 'no prompt this launch: waiting, not working');
  assert.equal(back({ lastPromptAt: now - 1000, promptCount: 5 }), 'working', 'a prompt this launch: working');
  assert.equal(rows['ck-typed'][0], 'working');
});

test('ck-list and the input policy agree about a resumed chat', () => {
  const { checkInput } = require('../input-policy');
  const { CkList } = ckPage().ctx;
  const pane = '──────\n❯ \n──────\n? for shortcuts';
  const resumed = chat('ck-r', { resumedAt: now - 5000, createdAt: now - 3600000, firstPromptSentAt: now - 3500000 });
  for (const [extra, idle] of [[{}, true], [{ lastPromptAt: now - 1000, promptCount: 5 }, false]]) {
    const s = session('ck-r', 'running', { startedAt: now - 3600000, promptCount: 4, lastPromptAt: now - 600000, lastPrompt: 'old', lastTool: 'Bash', ...extra });
    const row = CkList.rows({ chats: [resumed], sessions: [s] })[0];
    const sendable = checkInput({ actor: 'ui', pending: { kind: 'none' }, state: 'running', pane, session: s, chat: resumed }) === null;
    assert.equal(row.state === 'idle', idle, 'list state');
    assert.equal(sendable, idle, 'shown idle exactly when a direct send is accepted');
  }
});

test('a chat with working agents still shows as working; another Mac\'s row knows its own page', () => {
  const page = ckPage();
  const fleet = { hosts: [{ alias: 'mini', local: true, status: 'online' }, { alias: 'laptop', status: 'online', pageUrl: 'https://laptop.example.ts.net' }, { alias: 'old', status: 'online' }],
    chats: [{ ...chat('ck-a'), host: 'laptop' }, { ...chat('ck-b'), host: 'old' }, { ...chat('ck-c'), host: 'mini' }],
    sessions: [{ ...session('ck-a', 'idle', { liveAgents: [{ id: 'x' }] }), host: 'laptop' }] };
  const rows = Object.fromEntries(page.ctx.CkList.rows({ fleet }).map(r => [r.card.chat.name, r]));
  assert.equal(rows['ck-a'].state, 'working');
  assert.equal(rows['ck-a'].pageHref, 'https://laptop.example.ts.net/new#/chats/ck-a');
  assert.deepEqual([rows['ck-b'].pageHref, rows['ck-c'].pageHref], ['', '']);
});

test('a chat colour follows its full folder path; HOME or no folder uses the chat name; 12 colours', () => {
  const { hue } = ckPage().ctx.CkList;
  const row = (name, cwd) => ({ key: name, card: { cwd, chat: { name } } });
  assert.equal(hue(row('ck-a', '/w/site')), hue(row('ck-b', '/w/site/')), 'same folder');
  const paths = ['/w/site', '/x/site', '/w/cockpit', '/w/pixel', '/w/acme', '/w/globex', '/w/wayne', '/w/vandelay', '/w/gringotts', '/w/oscorp'];
  assert.ok(new Set(paths.map(f => hue(row('ck-1', f)))).size >= 6, 'ten folders spread over the palette');
  for (const home of ['/Users/alex', '/Users/alex/', '/home/alex', '', '/']) {
    assert.equal(hue(row('ck-solo', home)), hue({ key: 'x', chat: { name: 'ck-solo' } }), 'name for ' + JSON.stringify(home));
  }
  for (const r of [row('ck-a', '/w/site'), { key: 'req-1' }]) assert.ok(Number.isInteger(hue(r)) && hue(r) >= 0 && hue(r) < 12);
  const el = { innerHTML: '' };
  ckPage().ctx.CkList.render(el, { chats: [chat('ck-a')], sessions: [session('ck-a', 'idle')] });
  assert.match(el.innerHTML, /data-key="ck-a" style="--chat:var\(--hue-(?:[0-9]|1[01])\)">/);
});
