'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sameEpisode, statusAccess, dialogPresence, classifyNeedsYou, localSummary, remoteSummary, combine, loadStatusIdKey, safeSummary } = require('../status-summary');
const { segment } = require('../pane-segments');
const { TokenStore } = require('../security');

test('status ID key is a strict startup-only 32-byte file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'status-id.key');
  assert.equal(loadStatusIdKey(dir), null);
  fs.writeFileSync(file, Buffer.alloc(32, 7), { mode: 0o600 });
  assert.deepEqual(loadStatusIdKey(dir), Buffer.alloc(32, 7));
  fs.chmodSync(file, 0o644);
  assert.equal(loadStatusIdKey(dir), null);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, Buffer.alloc(31));
  assert.equal(loadStatusIdKey(dir), null);
  fs.rmSync(file);
  fs.symlinkSync(path.join(dir, 'target'), file);
  fs.writeFileSync(path.join(dir, 'target'), Buffer.alloc(32, 7), { mode: 0o600 });
  assert.equal(loadStatusIdKey(dir), null);
});

test('verified launch and prompt IDs are deterministic, separated, and content-free', () => {
  const now = 1763300000000, key = Buffer.alloc(32, 4);
  const base = { host: 'mini', now, idKey: key, approvals: [{ id: 'ledger-id', status: 'pending', createdAt: now - 1000 }],
    chats: [{ name: 'ck-secret-name', provider: 'claude', createdAt: now - 2000 }],
    sessions: [{ chatName: 'ck-secret-name', sessionId: 'episode', state: 'needs_you', needsYou: { at: now - 2000 } }],
    resolvePending: () => ({ captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission', promptId: 'abcdef0123456789',
      options: [{ key: '1', label: 'Allow SECRET_COMMAND' }, { key: '2', label: 'Deny' }] }) };
  const first = localSummary(base), again = localSummary(base);
  assert.deepEqual(first.approvals.items, again.approvals.items);
  assert.equal(first.approvals.items.length, first.approvals.pending);
  assert.deepEqual(first.approvals.items.map(item => item.kind), ['prompt', 'launch']);
  for (const item of first.approvals.items) {
    assert.deepEqual(Object.keys(item).sort(), ['expiresAt', 'host', 'id', 'kind']);
    assert.match(item.id, /^[a-f0-9]{32}$/);
    assert.equal(item.host, 'mini');
    assert.ok(Date.parse(item.expiresAt) > now);
  }
  assert.doesNotMatch(JSON.stringify(first), /SECRET_|ck-secret-name|ledger-id|abcdef0123456789/);
  assert.notEqual(localSummary({ ...base, host: 'laptop' }).approvals.items[0].id, first.approvals.items[0].id);
  assert.notEqual(localSummary({ ...base, idKey: Buffer.alloc(32, 5) }).approvals.items[0].id, first.approvals.items[0].id);
  assert.notEqual(localSummary({ ...base, approvals: [{ ...base.approvals[0], id: 'other' }] }).approvals.items[1].id, first.approvals.items[1].id);
  assert.equal(localSummary({ ...base, idKey: null }).approvals.items, null);
  assert.equal(localSummary({ ...base, approvals: Array.from({ length: 51 }, (_, i) => ({ id: String(i), status: 'pending', createdAt: now })) }).approvals.items, null);
  assert.equal(localSummary({ ...base, sessions: [{ ...base.sessions[0], needsYou: { at: now - 86400001 } }] }).approvals.items, null);
});

test('prompt item identity and expiry follow each needs-you episode', () => {
  const now = 1763300000000;
  const base = { host: 'mini', now, idKey: Buffer.alloc(32, 4), approvals: [],
    chats: [{ name: 'ck-prompt', provider: 'claude' }],
    sessions: [{ chatName: 'ck-prompt', sessionId: 'same-session', state: 'needs_you',
      lastActivityAt: now - 1000, needsYou: { at: now - 20000 } }],
    resolvePending: () => ({ captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission',
      promptId: 'abcdef0123456789', menuHash: 'abcdef0123456789',
      options: [{ key: '1', label: 'Allow same action' }, { key: '2', label: 'Deny' }] }) };
  const first = localSummary(base);
  const second = localSummary({ ...base, sessions: [{ ...base.sessions[0], needsYou: { at: now - 10000 } }] });
  assert.equal(first.approvals.prompt, 1);
  assert.equal(second.approvals.prompt, 1);
  assert.notEqual(first.approvals.items[0].id, second.approvals.items[0].id);
  assert.equal(first.approvals.items[0].expiresAt, new Date(now - 20000 + 86400000).toISOString());
  assert.equal(second.approvals.items[0].expiresAt, new Date(now - 10000 + 86400000).toISOString());
  for (const at of [undefined, null, 0, 'bad', now + 1]) {
    const result = localSummary({ ...base, sessions: [{ ...base.sessions[0], needsYou: { at } }] });
    assert.equal(result.partial, false);
    assert.equal(result.approvals.pending, 1);
    assert.equal(result.approvals.prompt, 1);
    assert.equal(result.approvals.items, null);
  }
});

test('remote items accept only bounded, current, matching allowlisted rows', () => {
  const now = 1763300000000, at = new Date(now).toISOString();
  const item = { id: 'a'.repeat(32), kind: 'launch', host: 'laptop', expiresAt: new Date(now + 60000).toISOString(), title: 'SECRET_TITLE' };
  const payload = { v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: false,
    agents: [], approvals: { pending: 1, launch: 1, prompt: 0, oldestAgeSec: 5, items: [item] } };
  const clean = safeSummary(payload, 'laptop', now);
  assert.deepEqual(clean.approvals.items, [{ id: item.id, kind: item.kind, host: item.host, expiresAt: item.expiresAt }]);
  assert.equal(safeSummary({ ...payload, approvals: { ...payload.approvals, items: undefined } }, 'laptop', now).approvals.items, null);
  const skewed = { ...item, expiresAt: new Date(now + 86400000 + 15000).toISOString() };
  assert.deepEqual(safeSummary({ ...payload, approvals: { ...payload.approvals, items: [skewed] } }, 'laptop', now).approvals.items,
    [{ id: skewed.id, kind: skewed.kind, host: skewed.host, expiresAt: skewed.expiresAt }]);
  assert.throws(() => safeSummary({ ...payload, approvals: { ...payload.approvals,
    items: [{ ...skewed, expiresAt: new Date(now + 86400000 + 15001).toISOString() }] } }, 'laptop', now));
  for (const bad of [
    { ...item, id: 'A'.repeat(32) }, { ...item, host: 'mini' },
    { ...item, expiresAt: new Date(now - 15001).toISOString() },
    { ...item, expiresAt: new Date(now + 86400000 + 15001).toISOString() },
  ]) assert.throws(() => safeSummary({ ...payload, approvals: { ...payload.approvals, items: [bad] } }, 'laptop', now));
  assert.throws(() => safeSummary({ ...payload, approvals: { ...payload.approvals, items: Array(51).fill(item) } }, 'laptop', now));
  assert.throws(() => safeSummary({ ...payload, approvals: { ...payload.approvals, prompt: 1 } }, 'laptop', now));
  assert.throws(() => safeSummary({ ...payload, approvals: { ...payload.approvals, items: [] } }, 'laptop', now));
});

test('status token has a separate scope and revokes through the existing store', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-token-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new TokenStore(dir);
  const minted = store.mint('status', 'phone-test');
  assert.equal(store.authenticate(minted.token)?.scope, 'status');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'tokens.json'), 'utf8'), new RegExp(minted.token));
  new TokenStore(dir).revoke(minted.id);
  assert.equal(store.authenticate(minted.token), null);
});

test('status guard permits one method and route, without paired or UI credentials', () => {
  const actor = { scope: 'status' };
  const req = (method = 'GET', headers = {}) => ({ method, headers });
  assert.equal(statusAccess(req(), actor, '/api/status/summary'), 200);
  for (const scope of [null, 'hermes', 'peer', 'approver', 'ui']) assert.equal(statusAccess(req(), scope && { scope }, '/api/status/summary'), 403);
  for (const route of ['/api/chats', '/api/whoami', '/api/hermes/activity', '/mcp', '/api/status/summary/']) assert.equal(statusAccess(req(), actor, route), 403);
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) assert.equal(statusAccess(req(method), actor, '/api/status/summary'), 405);
  for (const headers of [{ cookie: 'ck_device=paired' }, { 'x-cockpit-token': 'ui' }, { origin: 'https://example.test' }])
    assert.equal(statusAccess(req('GET', headers), actor, '/api/status/summary'), 403);
  assert.equal(statusAccess(req(), actor, '/api/status/summary', '?extra=1'), 403);
});

test('summary uses pending launch ledger and fresh session state without leaking labels or mutating entries', () => {
  const now = 1763300000000;
  const approvals = [{ id: 'SECRET_ID', body: { prompt: 'SECRET_PROMPT', title: 'SECRET_TITLE', cwd: '/SECRET_PATH' }, status: 'pending', createdAt: now - 120000 },
    { status: 'approved', createdAt: now - 300000 }];
  const before = JSON.stringify(approvals);
  const local = localSummary({ host: 'mini', now, approvals, chats: [{ name: 'ck-secret-name', provider: 'claude', alive: true, createdAt: now - 200000 }],
    sessions: [{ chatName: 'ck-secret-name', state: 'needs_you', provider: 'claude', lastActivityAt: now - 30000, needsYou: { at: now - 90000 } }],
    resolvePending: () => ({ captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission', promptId: 'abcdef0123456789', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }] }) });
  assert.deepEqual(local.approvals, { pending: 2, launch: 1, prompt: 1, oldestAgeSec: 120, items: null });
  assert.deepEqual(Object.keys(local.agents[0]).sort(), ['host', 'lastActivityAt', 'provider', 'state']);
  assert.doesNotMatch(JSON.stringify(local), /SECRET_|ck-secret-name/);
  assert.equal(JSON.stringify(approvals), before);
});

test('active chats without a supported session state leave counts unverified and omit their agent row', () => {
  const now = 1763300000000;
  const active = { name: 'ck-active', provider: 'claude', alive: true, createdAt: now - 1000 };
  const known = { chatName: active.name, provider: 'claude', state: 'idle', lastActivityAt: now - 500 };
  const summarize = (chats, sessions) => localSummary({ host: 'mini', now, chats, sessions, approvals: [] });
  for (const sessions of [[], [{ ...known, state: 'unsupported' }], [{ ...known, state: null }]]) {
    const result = summarize([active], sessions);
    assert.equal(result.partial, true);
    assert.deepEqual(result.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
    assert.deepEqual(result.agents, []);
  }
  for (const inactive of [{ ...active, closed: true }, { ...active, alive: false }]) {
    const result = summarize([{ ...active, name: 'ck-verified' }, inactive],
      [{ ...known, chatName: 'ck-verified' }, { ...known, state: 'unsupported' }]);
    assert.equal(result.partial, false);
    assert.deepEqual(result.approvals, { pending: 0, launch: 0, prompt: 0, oldestAgeSec: null, items: null });
    assert.deepEqual(result.agents.map(agent => agent.state), ['idle']);
  }
});

test('only current actionable permission evidence contributes to prompt count', () => {
  const now = 1763300000000;
  const chat = { name: 'ck-test', provider: 'claude', alive: true };
  const session = { chatName: chat.name, state: 'needs_you', needsYou: { at: now - 90000 } };
  const actionable = { captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission', promptId: 'abcdef0123456789', options: [{ key: '1', label: 'Allow' }, { key: '2', label: 'Deny' }] };
  const summarize = (s, resolvePending) => localSummary({ host: 'mini', now, chats: [chat], sessions: [s], approvals: [], resolvePending });
  assert.equal(summarize(session, () => actionable).approvals.prompt, 1);
  for (const pending of [
    { ...actionable, dialogPresent: false, kind: 'none', promptId: null, options: [] },
  ]) assert.equal(summarize(session, () => pending).approvals.prompt, 0);
  assert.equal(summarize(session, () => ({ ...actionable, kind: 'question',
    options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] })).approvals.prompt, 0);
  for (const pending of [
    { ...actionable, kind: 'question' },
    { ...actionable, toolUse: { name: 'AskUserQuestion' } },
    { ...actionable, singleQuestionDialog: true },
    { ...actionable, kind: 'choice' },
    { ...actionable, options: [] },
    { ...actionable, options: [{ key: '1', label: 'Allow' }, { key: '3', label: 'Deny' }] },
    { ...actionable, promptId: null, menuHash: null },
    { ...actionable, kind: 'none', promptId: null, options: [] },
    { ...actionable, kind: 'none', dialogPresent: null, promptId: null, options: [] },
  ]) { const result = summarize(session, () => pending); assert.equal(result.partial, true); assert.equal(result.approvals.prompt, null); }
  const bashChoice = summarize({ ...session, needsYou: { at: now - 90000, notification_type: 'permission_prompt' } }, () => ({
    captured: true, evidenceStable: true, dialogPresent: true, kind: 'choice',
    toolUse: { name: 'Bash' }, promptId: 'abcdef0123456789',
    options: [{ key: '1', label: 'Run this command' }, { key: '2', label: 'No' }],
  }));
  assert.equal(bashChoice.partial, true);
  assert.deepEqual(bashChoice.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  assert.equal(summarize(session, () => ({ ...actionable, promptId: null, menuHash: 'abcdef0123456789' })).approvals.prompt, 1);
  assert.equal(summarize(session, () => ({ ...actionable, answered: true, kind: 'none', promptId: null, options: [] })).approvals.prompt, null);
  assert.equal(summarize({ ...session, sessionId: 'episode', needsYou: { at: now - 90000 } }, () => ({ ...actionable,
    answered: true })).approvals.prompt, 1);
  const answeredChat = { ...chat, permissionAnswer: { sessionId: 'episode', episodeAt: now - 90000,
    promptId: 'abcdef0123456789', answeredAt: now - 80000, kind: 'accept' } };
  const durable = localSummary({ host: 'mini', now, chats: [answeredChat],
    sessions: [{ ...session, sessionId: 'episode' }], approvals: [], resolvePending: () => { throw Error('capture failed'); } });
  assert.equal(durable.approvals.prompt, null);
  assert.equal(durable.partial, true);
  assert.equal(durable.agents.length, 1);
  for (const resolvePending of [undefined, () => null]) {
    const result = localSummary({ host: 'mini', now, chats: [answeredChat],
      sessions: [{ ...session, sessionId: 'episode' }], approvals: [], resolvePending });
    assert.equal(result.partial, true);
    assert.deepEqual(result.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  }
  for (const pending of [{ ...actionable, captured: false }, { ...actionable, evidenceStable: false }])
    assert.equal(summarize(session, () => pending).approvals.prompt, null);
  for (const notification_type of ['idle_prompt', 'elicitation_dialog']) {
    assert.equal(summarize({ ...session, needsYou: { notification_type } }, () => { throw Error('capture failed'); }).approvals.prompt, null);
    assert.equal(summarize({ ...session, needsYou: { notification_type } }, () => actionable).approvals.prompt, 1);
  }
  assert.equal(summarize(session, () => { throw Error('source failed'); }).partial, true);
  assert.deepEqual(summarize(session, () => { throw Error('source failed'); }).approvals,
    { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
});

test('needs-you classification requires positive evidence for every zero branch', () => {
  const session = { sessionId: 'episode', needsYou: { at: 100, notification_type: 'permission_prompt' } };
  const chat = { permissionAnswer: { sessionId: 'episode', episodeAt: 100, promptId: 'abcdef0123456789', kind: 'deny', answeredAt: 101 } };
  const permission = { captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission',
    promptId: 'abcdef0123456789', options: [{ key: '1', label: 'Allow' }, { key: '2', label: 'No' }] };
  const cases = [
    ['durable answer without capture', chat, session, undefined, 'unknown'],
    ['idle without capture', {}, { ...session, needsYou: { notification_type: 'idle_prompt' } }, undefined, 'unknown'],
    ['elicitation without capture', {}, { ...session, needsYou: { notification_type: 'elicitation_dialog' } }, undefined, 'unknown'],
    ['idle with permission', {}, { ...session, needsYou: { notification_type: 'idle_prompt' } }, permission, 'prompt'],
    ['elicitation with permission', {}, { ...session, needsYou: { notification_type: 'elicitation_dialog' } }, permission, 'prompt'],
    ['conflicting no dialog', {}, session, { ...permission, dialogPresent: false }, 'unknown'],
    ['verified no dialog', {}, session, { ...permission, dialogPresent: false, kind: 'none', promptId: null, options: [] }, 'none'],
    ['question kind with permission marker', {}, session, { ...permission, kind: 'question' }, 'unknown'],
    ['identified question kind', {}, session, { ...permission, kind: 'question', options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] }, 'none'],
    ['permission kind with question labels', {}, session, { ...permission, options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] }, 'unknown'],
    ['permission plus question shape', {}, session, { ...permission, singleQuestionDialog: true }, 'unknown'],
    ['permission plus question tool', {}, session, { ...permission, toolUse: { name: 'AskUserQuestion' } }, 'unknown'],
    ['permission plus screen question tool', {}, session, { ...permission, screenToolUse: { name: 'AskUserQuestion' } }, 'unknown'],
    ['choice question shape alone', {}, session, { ...permission, kind: 'choice', singleQuestionDialog: true }, 'unknown'],
    ['choice question tool alone', {}, session, { ...permission, kind: 'choice', toolUse: { name: 'AskUserQuestion' } }, 'unknown'],
    ['choice screen question tool alone', {}, session, { ...permission, kind: 'choice', screenToolUse: { name: 'AskUserQuestion' } }, 'unknown'],
    ['identified question', {}, session, { ...permission, kind: 'choice', singleQuestionDialog: true, toolUse: { name: 'AskUserQuestion' },
      options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] }, 'none'],
    ['permission', {}, session, permission, 'prompt'],
    ['bare Bash choice', {}, session, { ...permission, kind: 'choice', toolUse: { name: 'Bash' }, options: [{ key: '1', label: 'Run this command' }, { key: '2', label: 'No' }] }, 'unknown'],
    ['parser miss', {}, session, { ...permission, kind: 'none' }, 'unknown'],
    ['unverified capture', {}, session, { ...permission, evidenceStable: false }, 'unknown'],
    ['unbound answer marker', {}, session, { ...permission, answered: true, kind: 'none' }, 'unknown'],
  ];
  for (const [name, testChat, testSession, pending, expected] of cases)
    assert.equal(classifyNeedsYou(testChat, testSession, pending), expected, name);
  assert.equal(classifyNeedsYou(chat, session, { ...permission, promptId: 'bbbbbbbbbbbbbbbb' }), 'prompt',
    'a different identified visible permission remains actionable');
  assert.equal(classifyNeedsYou(chat, session, permission), 'none', 'exact answer matches visible prompt');
  assert.equal(classifyNeedsYou(chat, session, { ...permission, dialogPresent: false, kind: 'none', promptId: null, options: [] }), 'none',
    'verified no dialog after answer');
  const conflict = localSummary({ host: 'mini', now: 1000, chats: [{ name: 'ck-conflict', provider: 'claude', ...chat }],
    sessions: [{ ...session, chatName: 'ck-conflict', state: 'needs_you' }], approvals: [],
    resolvePending: () => ({ ...permission, promptId: 'bbbbbbbbbbbbbbbb' }) });
  assert.equal(conflict.partial, false);
  assert.deepEqual(conflict.approvals, { pending: 1, launch: 0, prompt: 1, oldestAgeSec: 0, items: null });
});

test('a second identified permission in the same needs-you episode counts after answering the first', () => {
  const now = 1000;
  const chat = { name: 'ck-parallel', provider: 'claude', permissionAnswer: {
    sessionId: 'episode', episodeAt: 100, promptId: 'aaaaaaaaaaaaaaaa', kind: 'accept', answeredAt: 101,
  } };
  const session = { chatName: chat.name, sessionId: 'episode', state: 'needs_you', needsYou: { at: 100 } };
  const permissionB = { captured: true, evidenceStable: true, dialogPresent: true, kind: 'permission',
    promptId: 'bbbbbbbbbbbbbbbb', options: [{ key: '1', label: 'Allow' }, { key: '2', label: 'Deny' }] };
  const summarize = resolvePending => localSummary({ host: 'mini', now, chats: [chat], sessions: [session], approvals: [], resolvePending });
  const visible = summarize(() => permissionB);
  assert.equal(visible.partial, false);
  assert.equal(visible.approvals.prompt, 1);
  const ambiguous = summarize(() => ({ ...permissionB, kind: 'none' }));
  assert.equal(ambiguous.partial, true);
  assert.equal(ambiguous.approvals.prompt, null);
  for (const resolvePending of [() => { throw Error('capture failed'); }, () => null]) {
    const missing = summarize(resolvePending);
    assert.equal(missing.partial, true);
    assert.equal(missing.approvals.prompt, null);
  }
});

test('needs-you evidence lattice matrix never reports a conflicting or ambiguous zero', () => {
  const session = { needsYou: { at: 100, notification_type: 'permission_prompt' } };
  const valid = { captured: true, evidenceStable: true, promptId: 'abcdef0123456789',
    options: [{ key: '1', label: 'Allow' }, { key: '2', label: 'Deny' }] };
  const variants = [
    ['valid', valid],
    ['invalid identity', { ...valid, promptId: 'bad', menuHash: null }],
    ['conflicting identities', { ...valid, promptId: 'bad', menuHash: 'abcdef0123456789' }],
    ['different valid identities', { ...valid, menuHash: 'bbbbbbbbbbbbbbbb' }],
    ['invalid options', { ...valid, options: [{ key: '1', label: 'Allow' }, { key: '3', label: 'Deny' }] }],
    ['mismatched labels', { ...valid, options: [{ key: '1', label: 'Mango' }, { key: '2', label: 'Dates' }] }],
  ];
  for (const kind of ['permission', 'choice', 'question', 'none'])
    for (const dialogPresent of [true, false, null])
      for (const flag of [false, true])
        for (const tool of [null, 'AskUserQuestion', 'Bash'])
          for (const [validity, fields] of variants) {
            const options = ['choice', 'question'].includes(kind) ? fields.options.map(option => ({ ...option,
              label: option.key === '1' ? validity === 'mismatched labels' ? 'Allow' : 'Mango' : 'Dates' })) : fields.options;
            const pending = { ...fields, options, kind, dialogPresent, singleQuestionDialog: flag,
              ...(tool && { toolUse: { name: tool } }) };
            const identifiedQuestion = kind === 'question' && tool !== 'Bash' ||
              kind === 'choice' && flag && tool === 'AskUserQuestion';
            const expected = dialogPresent === true && validity === 'valid'
              ? kind === 'permission' && !flag && tool !== 'AskUserQuestion' ? 'prompt'
                : identifiedQuestion ? 'none' : 'unknown'
              : 'unknown';
            const name = `${kind}/${dialogPresent}/${flag}/${tool}/${validity}`;
            assert.equal(classifyNeedsYou({}, session, pending), expected, name);
            const summary = localSummary({ host: 'mini', now: 1000, chats: [{ name: 'ck-matrix', provider: 'claude' }],
              sessions: [{ ...session, chatName: 'ck-matrix', state: 'needs_you' }], approvals: [], resolvePending: () => pending });
            assert.equal(summary.partial, expected === 'unknown', name);
            assert.equal(summary.approvals.prompt, expected === 'unknown' ? null : expected === 'prompt' ? 1 : 0, name);
          }
  for (const pending of [
    { ...valid, kind: 'none', dialogPresent: false, promptId: null, options: [] },
  ]) assert.equal(classifyNeedsYou({}, session, pending), 'none', 'verified absence');
});

test('pane evidence distinguishes a parsed dialog, parser miss, and verified absence', () => {
  const permission = fs.readFileSync(path.join(__dirname, 'fixtures/labelled-composer/dialog.txt'), 'utf8');
  const completePermission = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/bash-v2.1.288.txt'), 'utf8');
  const idle = fs.readFileSync(path.join(__dirname, 'fixtures/dialogs/real-prose-ghost-before.txt'), 'utf8');
  assert.equal(dialogPresence(segment(permission), 'claude'), true);
  assert.equal(dialogPresence(segment(permission.replace('❯ 1. Yes', '❯ A. Yes')), 'claude'), null);
  assert.equal(dialogPresence(segment(idle), 'claude'), false);
  const { parsePrompt } = require('../prompt-reader');
  const { screenMenu } = require('../screen-menu');
  const parsed = pane => {
    const parts = segment(pane, 'claude');
    const pending = parsePrompt(parts.dialog?.rows.join('\n') || '', { continuations: true });
    Object.defineProperties(pending, { captured: { value: true }, evidenceStable: { value: true },
      dialogPresent: { value: dialogPresence(parts, 'claude') }, provider: { value: 'claude' },
      approvalScope: { value: ['fixture-session', 42] } });
    pending.promptId = null;
    Object.assign(pending, screenMenu(pending, { state: 'needs_you' }) || {});
    return pending;
  };
  assert.equal(classifyNeedsYou({}, { needsYou: { at: 42 } }, parsed(permission)), 'unknown');
  const identified = parsed(completePermission);
  assert.equal(identified.kind, 'permission');
  assert.match(identified.menuHash, /^[a-f0-9]{16}$/);
  assert.equal(classifyNeedsYou({}, { needsYou: { at: 42 } }, identified), 'prompt');
});

test('unavailable laptop is partial and leaves fleet counts unknown', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'laptop.status'), 'a'.repeat(64), { mode: 0o600 });
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:9999/' }], statusSummary: { laptopTokenFile: 'laptop.status' } };
  const remote = await remoteSummary({ host: 'mini', config, stateDir: dir, fetchImpl: async () => { throw new Error('offline'); } });
  const local = localSummary({ host: 'mini', chats: [], sessions: [], approvals: [] });
  const result = combine(local, remote);
  assert.equal(result.partial, true);
  assert.deepEqual(result.hosts[1], { host: 'laptop', reachable: false, observedAt: null });
  assert.deepEqual(result.approvals, { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null });
  assert.deepEqual(result.agents, []);
});

test('remote payload is reconstructed from allowlisted fields', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'laptop.status'), 'a'.repeat(64), { mode: 0o600 });
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:9999/' }], statusSummary: { laptopTokenFile: 'laptop.status' } };
  const at = new Date().toISOString();
  const remote = await remoteSummary({ host: 'mini', config, stateDir: dir, fetchImpl: async () => new Response(JSON.stringify({
    v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at, secret: 'SECRET_HOST' }], partial: false,
    approvals: { pending: 1, launch: 1, prompt: 0, oldestAgeSec: 5, promptText: 'SECRET_PROMPT' },
    agents: [{ provider: 'claude', host: 'laptop', state: 'idle', lastActivityAt: at, title: 'SECRET_TITLE', id: 'SECRET_ID' }],
  }), { headers: { 'Content-Type': 'application/json' } }) });
  assert.equal(remote.partial, false);
  assert.doesNotMatch(JSON.stringify(remote), /SECRET_/);
});

test('remote stream is capped despite absent or misleading content length', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'laptop.status'), 'a'.repeat(64), { mode: 0o600 });
  const config = { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:9999/' }], statusSummary: { laptopTokenFile: 'laptop.status' } };
  for (const length of [null, '10']) {
    let cancelled = false;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(60000)); },
      cancel() { cancelled = true; },
    });
    const result = await remoteSummary({ host: 'mini', config, stateDir: dir, fetchImpl: async () => ({ ok: true, headers: { get: () => length }, body }) });
    assert.equal(result.partial, true);
    assert.equal(cancelled, true);
  }
});

const remoteFixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'laptop.status'), 'a'.repeat(64), { mode: 0o600 });
  return { dir, config: { hostId: 'mini', peers: [{ alias: 'laptop', url: 'http://127.0.0.1:9999/' }], statusSummary: { laptopTokenFile: 'laptop.status' } } };
};
const unknownCounts = { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null };

test('a reachable laptop with a partial summary stays reachable with its agents', async t => {
  const { dir, config } = remoteFixture(t);
  const at = new Date().toISOString();
  const payload = { v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: true,
    approvals: unknownCounts, agents: [{ provider: 'codex', host: 'laptop', state: 'needs_you', lastActivityAt: at }] };
  const remote = await remoteSummary({ host: 'mini', config, stateDir: dir, fetchImpl: async () => new Response(JSON.stringify(payload)) });
  assert.deepEqual(remote, { hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: true, approvals: unknownCounts, agents: payload.agents });
  const result = combine(localSummary({ host: 'mini', chats: [], sessions: [], approvals: [] }), remote);
  assert.equal(result.partial, true);
  assert.deepEqual(result.hosts.map(row => [row.host, row.reachable]), [['mini', true], ['laptop', true]]);
  assert.deepEqual(result.agents, payload.agents);
  assert.deepEqual(result.approvals, unknownCounts);
  for (const approvals of [{ ...unknownCounts, pending: 0 }, { ...unknownCounts, items: [] }, undefined]) {
    assert.throws(() => safeSummary({ ...payload, approvals }, 'laptop'), /invalid status counts/, 'partial counts must be unknown');
  }
  assert.throws(() => safeSummary({ ...payload, agents: [{ provider: 'other', host: 'laptop', state: 'idle', lastActivityAt: at }] }, 'laptop'), /invalid agent/);
  assert.throws(() => safeSummary({ ...payload, partial: 'yes' }, 'laptop'), /invalid status response/);
});

test('remote counts must add up even without items', () => {
  const at = new Date().toISOString();
  const value = { v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: false, agents: [],
    approvals: { pending: 3, launch: 1, prompt: 1, oldestAgeSec: null, items: null } };
  assert.throws(() => safeSummary(value, 'laptop'), /invalid status counts/);
  assert.equal(safeSummary({ ...value, approvals: { ...value.approvals, pending: 2 } }, 'laptop').approvals.pending, 2);
});

test('laptop status credential refuses symlinks, oversized files and loose modes', async t => {
  const { dir, config } = remoteFixture(t);
  let fetched = 0;
  const fetchImpl = async () => { fetched++; throw new Error('offline'); };
  const unreachable = { hosts: [{ host: 'laptop', reachable: false, observedAt: null }], partial: true };
  fs.writeFileSync(path.join(dir, 'real.status'), 'a'.repeat(64), { mode: 0o600 });
  fs.symlinkSync(path.join(dir, 'real.status'), path.join(dir, 'link.status'));
  fs.writeFileSync(path.join(dir, 'big.status'), 'a'.repeat(64) + ' '.repeat(4096), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'loose.status'), 'a'.repeat(64), { mode: 0o644 });
  fs.chmodSync(path.join(dir, 'loose.status'), 0o644);
  for (const file of ['link.status', 'big.status', 'loose.status']) {
    const result = await remoteSummary({ host: 'mini', config: { ...config, statusSummary: { laptopTokenFile: file } }, stateDir: dir, fetchImpl });
    assert.deepEqual(result, unreachable, file);
  }
  assert.equal(fetched, 0, 'no refused credential reaches the network');
  await remoteSummary({ host: 'mini', config: { ...config, statusSummary: { laptopTokenFile: 'real.status' } }, stateDir: dir, fetchImpl });
  assert.equal(fetched, 1, 'a private regular token file is used');
});

test('only the resolved mini host asks the laptop', async t => {
  const { dir, config } = remoteFixture(t);
  const fetchImpl = async () => { throw new Error('offline'); };
  assert.equal(await remoteSummary({ host: 'laptop', config: { ...config, hostId: 'mini' }, stateDir: dir, fetchImpl }), null);
  assert.equal((await remoteSummary({ host: 'mini', config: { ...config, hostId: undefined }, stateDir: dir, fetchImpl })).hosts[0].host, 'laptop');
});

test('pending resolution receives the session it will be classified against', () => {
  const session = { sessionId: 's1', chatName: 'ck-a', state: 'needs_you', needsYou: { at: Date.now() }, lastActivityAt: Date.now() };
  const seen = [];
  localSummary({ host: 'mini', chats: [{ name: 'ck-a', provider: 'claude' }], sessions: [session], approvals: [],
    resolvePending: (name, current) => { seen.push([name, current]); } });
  assert.deepEqual(seen, [['ck-a', session]]);
});

test('an unreadable chat registry leaves the summary unverified', () => {
  const result = localSummary({ host: 'mini', chats: null, sessions: [], approvals: [] });
  assert.equal(result.partial, true);
  assert.deepEqual(result.approvals, unknownCounts);
});

test('remote freshness needs canonical timestamps and tolerates small expiry lag', () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const value = { v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: false, agents: [],
    approvals: { pending: 0, launch: 0, prompt: 0, oldestAgeSec: null, items: null } };
  assert.ok(safeSummary(value, 'laptop', now));
  const stale = now - 60000;
  for (const bad of [{ generatedAt: stale }, { generatedAt: now }, { generatedAt: new Date(stale).toISOString() },
    { hosts: [{ host: 'laptop', reachable: true, observedAt: now }] }, { hosts: [{ host: 'laptop', reachable: true, observedAt: new Date(stale).toISOString() }] }]) {
    assert.throws(() => safeSummary({ ...value, ...bad }, 'laptop', now), /stale observation/, JSON.stringify(bad));
  }
  const item = expiresAt => ({ ...value, approvals: { pending: 1, launch: 1, prompt: 0, oldestAgeSec: 0,
    items: [{ id: 'a'.repeat(32), kind: 'launch', host: 'laptop', expiresAt: new Date(expiresAt).toISOString() }] } });
  assert.equal(safeSummary(item(now - 1000), 'laptop', now).approvals.items.length, 1, 'a second of clock lag is tolerated');
  assert.throws(() => safeSummary(item(now - 60000), 'laptop', now), /invalid status item/);
});

test('status access refuses any cookie, UI token or origin header, even empty', () => {
  const actor = { scope: 'status' };
  assert.equal(statusAccess({ method: 'GET', headers: {} }, actor, '/api/status/summary'), 200);
  for (const name of ['cookie', 'x-cockpit-token', 'origin']) {
    assert.equal(statusAccess({ method: 'GET', headers: { [name]: '' } }, actor, '/api/status/summary'), 403, name);
  }
});

test('every remote timestamp must be a canonical ISO string', () => {
  const now = Date.now(), at = new Date(now).toISOString(), expires = new Date(now + 60000).toISOString();
  const base = () => ({ v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: false,
    agents: [{ provider: 'claude', host: 'laptop', state: 'idle', lastActivityAt: at }],
    approvals: { pending: 1, launch: 1, prompt: 0, oldestAgeSec: 0, items: [{ id: 'a'.repeat(32), kind: 'launch', host: 'laptop', expiresAt: expires }] } });
  const fields = {
    generatedAt: (value, v) => { v.generatedAt = value; },
    observedAt: (value, v) => { v.hosts[0].observedAt = value; },
    expiresAt: (value, v) => { v.approvals.items[0].expiresAt = value; },
    lastActivityAt: (value, v) => { v.agents[0].lastActivityAt = value; },
  };
  assert.ok(safeSummary(base(), 'laptop', now));
  for (const [field, set] of Object.entries(fields)) {
    const canonical = field === 'expiresAt' ? expires : at;
    for (const bad of [undefined, null, now, Date.parse(canonical), '', canonical.replace('Z', '+00:00'), canonical.replace('T', ' '), 'not a time', {}, [canonical]]) {
      if (field === 'lastActivityAt' && bad === null) continue; // An agent may have no activity yet.
      const value = base();
      set(bad, value);
      assert.throws(() => safeSummary(value, 'laptop', now), undefined, `${field}=${JSON.stringify(bad)}`);
    }
  }
  const idle = base();
  idle.agents[0].lastActivityAt = null;
  assert.equal(safeSummary(idle, 'laptop', now).agents[0].lastActivityAt, null);
});

test('remote shape and counts reject loose types', () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const base = () => ({ v: 1, generatedAt: at, hosts: [{ host: 'laptop', reachable: true, observedAt: at }], partial: false, agents: [],
    approvals: { pending: 1, launch: 1, prompt: 0, oldestAgeSec: 0, items: [{ id: 'a'.repeat(32), kind: 'launch', host: 'laptop', expiresAt: new Date(now + 60000).toISOString() }] } });
  const cases = [
    v => { v.v = '1'; }, v => { v.hosts = {}; }, v => { v.hosts = []; }, v => { v.hosts = [null]; }, v => { v.hosts[0].reachable = 'true'; },
    v => { v.partial = 0; }, v => { v.partial = undefined; }, v => { v.agents = null; }, v => { v.agents = [null]; },
    v => { v.approvals = null; }, v => { v.approvals.pending = '1'; }, v => { v.approvals.launch = null; }, v => { v.approvals.prompt = undefined; },
    v => { v.approvals.prompt = -0.5; }, v => { v.approvals.oldestAgeSec = undefined; }, v => { v.approvals.oldestAgeSec = '0'; },
    v => { v.approvals.items = {}; }, v => { v.approvals.items[0] = null; }, v => { v.approvals.items[0].id = ['a'.repeat(32)]; },
    v => { v.approvals.items[0].kind = null; }, v => { v.approvals.items[0].host = undefined; },
  ];
  for (const [index, change] of cases.entries()) {
    const value = base();
    change(value);
    assert.throws(() => safeSummary(value, 'laptop', now), undefined, `case ${index}`);
  }
});

test('status ID key refuses a FIFO without blocking and reports a misconfigured key without its contents', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-status-fifo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings = [];
  assert.equal(loadStatusIdKey(dir, message => warnings.push(message)), null);
  assert.deepEqual(warnings, [], 'a missing key is not a misconfiguration');
  require('node:child_process').execFileSync('mkfifo', [path.join(dir, 'status-id.key')]);
  assert.equal(loadStatusIdKey(dir, message => warnings.push(message)), null);
  fs.rmSync(path.join(dir, 'status-id.key'));
  fs.writeFileSync(path.join(dir, 'status-id.key'), Buffer.alloc(32, 7), { mode: 0o644 });
  fs.chmodSync(path.join(dir, 'status-id.key'), 0o644);
  assert.equal(loadStatusIdKey(dir, message => warnings.push(message)), null);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every(message => /status-id\.key ignored/.test(message) && !message.includes('0707')));
});

test('a capture binds only to a session with a real id and episode time', () => {
  const pending = { approvalScope: ['s1', 42] };
  assert.equal(sameEpisode(pending, { sessionId: 's1', needsYou: { at: 42 } }), true);
  for (const [scope, session] of [
    [['s1', 42], { sessionId: 's2', needsYou: { at: 42 } }], [['s1', 42], { sessionId: 's1', needsYou: { at: 43 } }],
    [[undefined, null], {}], [[undefined, null], { needsYou: {} }], [[null, null], { sessionId: null, needsYou: { at: null } }],
    [['', 42], { sessionId: '', needsYou: { at: 42 } }], [['s1', NaN], { sessionId: 's1', needsYou: { at: NaN } }], [undefined, { sessionId: 's1', needsYou: { at: 42 } }],
  ]) assert.equal(sameEpisode({ approvalScope: scope }, session), false, JSON.stringify([scope, session]));
  assert.equal(sameEpisode(undefined, { sessionId: 's1', needsYou: { at: 42 } }), false);
});

test('a bearer-only request authenticates the bearer once; a UI header still uses authScope', () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = source.indexOf('  const bearerActor = req.headers.authorization ?');
  const block = source.slice(start, source.indexOf("  if (parsed.pathname === '/api/status/summary'", start));
  const run = headers => {
    const calls = { bearer: 0, wrapped: 0 };
    const context = vm.createContext({ req: { headers }, TOKEN: 'ui', scopedTokens: {},
      securityMod: { authScope: () => { calls.bearer++; return { scope: 'peer', id: 'p' }; } },
      authScope: () => { calls.wrapped++; return 'ui'; } });
    const actor = vm.runInContext(`${block}; scopedActor`, context);
    return { actor, calls };
  };
  const bearerOnly = run({ authorization: 'Bearer ' + 'a'.repeat(64) });
  assert.deepEqual({ ...bearerOnly.actor }, { scope: 'peer', id: 'p' });
  assert.deepEqual(bearerOnly.calls, { bearer: 1, wrapped: 0 });
  const both = run({ authorization: 'Bearer ' + 'a'.repeat(64), 'x-cockpit-token': 'ui' });
  assert.equal(both.actor, 'ui', 'a UI header keeps the wrapped resolution');
  assert.deepEqual(both.calls, { bearer: 1, wrapped: 1 });
  assert.deepEqual(run({}).calls, { bearer: 0, wrapped: 1 });
});
