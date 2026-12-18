'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTools } = require('../mcp-tools');
const policy = () => JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
function fixture(rows, { owned = [], fresh = {} } = {}) {
  const projected = [];
  const stateReads = [];
  const chats = rows.map(row => ({ alive: true, ...row }));
  const sessions = rows.map(row => ({ chatName: row.name, state: row.state || 'idle', lastActivityAt: row.lastActivityAt || 1 }));
  const tools = createTools({ policy: policy(), adapters: {}, ledger: { promptHashes: () => [], owns: (actor, host, name) => owned.includes(name) },
    gateway: { status: () => ({ status: 'online' }), rows: () => ({ chats, sessions }),
      forward: (host, method, route) => {
        const name = /\/chats\/([^/]+)\//.exec(route)[1];
        const view = new URLSearchParams(route.split('?')[1]).get('view');
        (view === 'state' ? stateReads : projected).push(name);
        return { status: 200, body: { state: sessions.find(row => row.chatName === name).state, ...fresh[name] } };
      } } });
  return { projected, stateReads, sessions, tools, list: async args => {
    const response = await tools.call('cockpit_list', { host: 'laptop', ...args }, { actorId: 'test' });
    assert.equal(response.isError, undefined, response.content[0].text);
    return JSON.parse(response.content[0].text);
  } };
}
test('remote needs_you after 25 closed and three idle chats survives filtering before limit', async () => {
  const f = fixture([
    ...Array.from({ length: 25 }, (_, index) => ({ name: `ck-closed-${index}`, closed: true, state: 'needs_you' })),
    ...Array.from({ length: 3 }, (_, index) => ({ name: `ck-idle-${index}` })),
    { name: 'ck-question', state: 'needs_you' },
  ]);
  assert.deepEqual((await f.list({ state: 'needs_you' })).map(row => row.id), ['laptop:ck-question']);
  assert.deepEqual(f.projected, ['ck-question']);
});
test('remote list retains needs_you beyond limit and sorts by last activity', async () => {
  const f = fixture([
    ...Array.from({ length: 8 }, (_, index) => ({ name: `ck-idle-${index}`, lastActivityAt: 100 + index })),
    { name: 'ck-question', state: 'needs_you', lastActivityAt: 1 },
    { name: 'ck-dead', alive: false, state: 'needs_you', lastActivityAt: 1000 },
  ]);
  const rows = await f.list({ limit: 5 });
  assert.deepEqual(rows.map(row => row.id), ['laptop:ck-idle-7', 'laptop:ck-idle-6', 'laptop:ck-idle-5', 'laptop:ck-idle-4', 'laptop:ck-idle-3', 'laptop:ck-question']);
  assert.equal(f.projected.includes('ck-dead'), false);
});
test('remote mine filtering happens before limiting or full status projection', async () => {
  const f = fixture([{ name: 'ck-other', lastActivityAt: 100 }, { name: 'ck-owned', lastActivityAt: 1 }], { owned: ['ck-owned'] });
  const rows = await f.list({ mine: true, limit: 1 });
  assert.equal(rows[0].id, 'laptop:ck-owned');
  assert.equal(rows[0].mine, true);
  assert.deepEqual(f.projected, ['ck-owned']);
});
test('remote state uses newest live session and rechecks authoritative projection', async () => {
  const f = fixture([{ name: 'ck-question', state: 'needs_you' }, { name: 'ck-finished', state: 'needs_you' }], { fresh: { 'ck-finished': { state: 'idle' } } });
  f.sessions.push({ chatName: 'ck-question', state: 'ended', lastActivityAt: 100 });
  assert.deepEqual((await f.list({ state: 'needs_you' })).map(row => row.id), ['laptop:ck-question']);
});
test('remote attention rows use a 50-row projection cap independent of requested limit', async () => {
  const f = fixture(Array.from({ length: 60 }, (_, index) => ({ name: `ck-question-${index}`, state: 'needs_you', lastActivityAt: index + 1 })));
  const rows = await f.list({ state: 'needs_you', limit: 1 });
  assert.equal(rows.length, 50);
  assert.equal(f.projected.length, 50);
  assert.equal(rows[0].id, 'laptop:ck-question-59');
});

test('remote attention that became idle does not exceed the ordinary limit', async () => {
  const f = fixture([{ name: 'ck-recent', lastActivityAt: 100 }, { name: 'ck-question', state: 'needs_you', lastActivityAt: 1 }], { fresh: { 'ck-question': { state: 'idle' } } });
  assert.deepEqual((await f.list({ limit: 1 })).map(row => row.id), ['laptop:ck-recent']);
  assert.deepEqual(f.stateReads, ['ck-recent', 'ck-question']);
  assert.deepEqual(f.projected, ['ck-recent']);
});

for (const args of [{ state: 'needs_you' }, { limit: 1 }]) {
  test(`fresh needs_you survives cached running and filtering ${JSON.stringify(args)}`, async () => {
    const f = fixture([
      { name: 'ck-recent', state: 'idle', lastActivityAt: 100 },
      { name: 'ck-stale', state: 'running', lastActivityAt: 1 },
    ], { fresh: { 'ck-stale': { state: 'needs_you' } } });
    const rows = await f.list(args);
    assert.equal(rows.some(row => row.id === 'laptop:ck-stale' && row.state === 'needs_you'), true);
    assert.deepEqual(f.stateReads, ['ck-recent', 'ck-stale']);
    assert.deepEqual(f.projected, args.state ? ['ck-stale'] : ['ck-recent', 'ck-stale']);
  });
}

test('remote open candidates are capped at the newest 50 before live state reads', async () => {
  const f = fixture(Array.from({ length: 60 }, (_, index) => ({ name: `ck-open-${index}`, state: 'running', lastActivityAt: index + 1 })),
    { fresh: { 'ck-open-10': { state: 'needs_you' }, 'ck-open-0': { state: 'needs_you' } } });
  const rows = await f.list({ state: 'needs_you', limit: 1 });
  assert.deepEqual(rows.map(row => row.id), ['laptop:ck-open-10']);
  assert.equal(f.stateReads.length, 50);
  assert.deepEqual(f.stateReads, Array.from({ length: 50 }, (_, index) => `ck-open-${59 - index}`));
  assert.deepEqual(f.projected, ['ck-open-10']);
});

test('remote list excludes live ended state even if cached chat is open', async () => {
  const f = fixture([{ name: 'ck-ended', state: 'running' }], { fresh: { 'ck-ended': { state: 'ended' } } });
  assert.deepEqual(await f.list({ state: 'ended' }), []);
  assert.deepEqual(await f.list({}), []);
  assert.deepEqual(f.projected, []);
});

test('remote state and status projections use six workers and retain activity order', async () => {
  const chats = Array.from({ length: 18 }, (_, index) => ({ name: `ck-open-${index}`, alive: true, createdAt: index + 1 }));
  const active = { state: 0, status: 0 };
  const maximum = { state: 0, status: 0 };
  const finished = { state: [], status: [] };
  const tools = createTools({ policy: policy(), adapters: {}, gateway: {
    status: () => ({ status: 'online' }), rows: () => ({ chats, sessions: [] }),
    forward: async (host, method, route) => {
      const name = /\/chats\/([^/]+)\//.exec(route)[1];
      const view = new URLSearchParams(route.split('?')[1]).get('view');
      active[view]++;
      maximum[view] = Math.max(maximum[view], active[view]);
      // The first row deliberately finishes later than other workers.
      await new Promise(resolve => setTimeout(resolve, name === 'ck-open-17' ? 30 : 1));
      active[view]--;
      finished[view].push(name);
      return { status: 200, body: { state: 'idle' } };
    },
  } });
  const response = await tools.call('cockpit_list', { host: 'laptop', limit: 18 }, { actorId: 'test' });
  assert.equal(response.isError, undefined, response.content[0].text);
  assert.deepEqual(maximum, { state: 6, status: 6 });
  assert.notEqual(finished.state[0], 'ck-open-17');
  assert.notEqual(finished.status[0], 'ck-open-17');
  assert.deepEqual(JSON.parse(response.content[0].text).map(row => row.id),
    Array.from({ length: 18 }, (_, index) => `laptop:ck-open-${17 - index}`));
});
