'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTools } = require('../mcp-tools');
const { createProjection } = require('../mcp-projection');
const decode = result => {
  assert.equal(result.isError, undefined);
  return JSON.parse(result.content[0].text);
};

function fixture({ local = [{ name: 'ck-mini', state: 'idle', at: 100 }], remote = [{ name: 'ck-laptop', state: 'idle', at: 200 }], status = 'online', missing = false, throws, rowFailure, hermesActions } = {}) {
  const policy = JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));
  const chat = row => ({ name: row.name, alive: true, ...(row.mine ? { createdBy: { scope: 'hermes', id: 'test' } } : {}), ...(row.closed ? { closed: true } : {}) });
  const session = row => ({ chatName: row.name, state: row.state, lastActivityAt: row.at });
  const forwarded = [];
  const ledger = { owns: (actor, host, name) => actor === 'test' && !!(host === 'mini' ? local : remote).find(row => row.name === name)?.mine, promptHashes: () => [] };
  const adapters = { listChats: () => local.map(chat), buildSessions: () => local.map(session), readTurns: () => [], pendingFor: () => null };
  const gateway = missing ? undefined : {
    status: () => { if (throws === 'status') throw new Error('PRIVATE status failure'); return { status }; },
    rows: () => { if (throws === 'rows') throw new Error('PRIVATE fleet failure'); return { chats: remote.map(chat), sessions: remote.map(session) }; },
    forward: async (host, method, url) => {
      const name = url.match(/\/api\/chats\/([^/]+)\/mcp/)[1];
      forwarded.push(name);
      if (throws === 'forward') throw new Error('PRIVATE timeout');
      if (throws === '5xx') return { status: 503, body: {} };
      const row = remote.find(row => row.name === name);
      const view = new URL(url, 'http://peer').searchParams.get('view');
      if (rowFailure?.name === name && rowFailure.view === view) {
        if (rowFailure.kind === 'throw') throw new Error('PRIVATE row failure');
        return { status: 503, body: { error: 'PRIVATE row failure' } };
      }
      return { status: 200, body: { state: row.state, title: name, model: '', lastActivityAt: row.at, mine: !!row.mine, ...(row.pending ? { pending: row.pending } : {}) } };
    },
  };
  return { tools: createTools({ policy, adapters, gateway, ledger, hermesActions }), forwarded, policy, adapters, ledger };
}

test('omitting host returns an envelope with mini and laptop chat IDs', async () => {
  const f = fixture();
  const result = decode(await f.tools.call('cockpit_list', {}, { actorId: 'test' }));
  assert.deepEqual(Object.keys(result).sort(), ['chats', 'hostsUnavailable']);
  assert.deepEqual(result.chats.map(row => row.id), ['laptop:ck-laptop', 'mini:ck-mini']);
  assert.deepEqual(result.hostsUnavailable, []);
  assert.match(f.tools.list().find(tool => tool.name === 'cockpit_list').description, /both hosts/i);
});

for (const [label, options, expected] of [
  ['offline', { status: 'offline' }, 'offline'],
  ['disabled', { status: 'disabled' }, 'disabled'],
  ['unconfigured', { status: 'not_configured' }, 'not_configured'],
  ['gateway missing', { missing: true }, 'not_configured'],
  ['status throws', { throws: 'status' }, 'unavailable'],
  ['fleet throws', { throws: 'rows' }, 'unavailable'],
  ['projection times out', { throws: 'forward' }, 'partial'],
  ['projection returns 5xx', { throws: '5xx' }, 'partial'],
]) {
  test(`omitting host preserves local rows and reports laptop status: ${label}`, async () => {
    const f = fixture(options);
    const result = decode(await f.tools.call('cockpit_list'));
    assert.deepEqual(result.chats.map(row => row.id), ['mini:ck-mini']);
    assert.equal(result.hostsUnavailable.length, 1);
    assert.equal(result.hostsUnavailable[0].host, 'laptop');
    assert.equal(result.hostsUnavailable[0].status, expected);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    if (!options.throws || options.throws === 'status' || options.throws === 'rows') assert.deepEqual(f.forwarded, []);
  });
}

for (const state of [undefined, 'needs_you']) {
  test(`combined list keeps every needs_you row beyond merged limit (state=${state})`, async () => {
    const f = fixture({
      local: [{ name: 'ck-mini-new', state: 'idle', at: 500 }, { name: 'ck-mini-question', state: 'needs_you', at: 10 }],
      remote: [{ name: 'ck-laptop-new', state: 'idle', at: 400 }, { name: 'ck-laptop-question', state: 'needs_you', at: 20 }],
    });
    const result = decode(await f.tools.call('cockpit_list', { limit: 1, ...(state ? { state } : {}) }));
    assert.deepEqual(result.chats.map(row => row.id), state
      ? ['laptop:ck-laptop-question', 'mini:ck-mini-question']
      : ['mini:ck-mini-new', 'laptop:ck-laptop-question', 'mini:ck-mini-question']);
    assert.deepEqual(result.hostsUnavailable, []);
  });
}

test('combined list applies mine before the merged limit and orders across hosts', async () => {
  const f = fixture({
    local: [{ name: 'ck-mini-other', state: 'idle', at: 600 }, { name: 'ck-h-mini', state: 'idle', at: 200, mine: true }],
    remote: [{ name: 'ck-laptop-other', state: 'idle', at: 500 }, { name: 'ck-h-laptop', state: 'idle', at: 300, mine: true }],
  });
  const result = decode(await f.tools.call('cockpit_list', { mine: true, limit: 1 }, { actorId: 'test' }));
  assert.deepEqual(result.chats.map(row => row.id), ['laptop:ck-h-laptop']);
  assert.deepEqual(f.forwarded, ['ck-laptop-other', 'ck-h-laptop', 'ck-h-laptop']);
});

test('explicit mini keeps the original array, sorting, closed rows, and strict limit', async () => {
  const f = fixture({ local: [
    { name: 'ck-mini-question', state: 'needs_you', at: 10 },
    { name: 'ck-mini-ended', state: 'ended', at: 300, closed: true },
    { name: 'ck-h-mini', state: 'idle', at: 200, mine: true },
  ] });
  const projection = createProjection({ getPolicy: () => f.policy, adapters: f.adapters, ledger: f.ledger });
  for (const args of [{ limit: 1 }, { mine: true }, { state: 'needs_you' }, {}]) {
    const rows = (await projection.snapshot())
      .filter(row => (!args.state || args.state === row.state) && (args.mine === undefined || projection.owns(row, 'test') === args.mine))
      .sort((a, b) => (b.session.lastActivityAt || b.chat.createdAt || 0) - (a.session.lastActivityAt || a.chat.createdAt || 0))
      .slice(0, args.limit || 20);
    const baseline = await Promise.all(rows.map(row => projection.compact(row, f.policy, undefined, 'test')));
    assert.deepEqual(decode(await f.tools.call('cockpit_list', { host: 'mini', ...args }, { actorId: 'test' })), baseline);
  }
  assert.deepEqual(f.forwarded, []);
});

for (const view of ['state', 'status']) {
  for (const kind of ['throw', 'non-200']) {
    for (const explicitHost of [false, true]) {
      test(`one ${view} projection ${kind} preserves other laptop rows (explicit host=${explicitHost})`, async () => {
        const f = fixture({
          local: [],
          remote: [
            { name: 'ck-newest', state: 'idle', at: 300 },
            { name: 'ck-failed', state: 'idle', at: 200 },
            { name: 'ck-oldest', state: 'idle', at: 100 },
          ],
          rowFailure: { name: 'ck-failed', view, kind },
        });
        const result = decode(await f.tools.call('cockpit_list', explicitHost ? { host: 'laptop' } : {}));
        const chats = explicitHost ? result : result.chats;
        assert.ok(Array.isArray(chats));
        assert.deepEqual(chats.map(row => row.id), ['laptop:ck-newest', 'laptop:ck-oldest']);
        if (!explicitHost) assert.deepEqual(result.hostsUnavailable, [{ host: 'laptop', status: 'partial' }]);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
      });
    }
  }
}

test('combined list remembers only returned pending rows after failures and merged limit', async () => {
  const remembered = [];
  const pending = { kind: 'permission', promptId: '1234567890abcdef', title: 'Inspect file', options: [] };
  const f = fixture({
    local: [{ name: 'ck-mini-newest', state: 'idle', at: 500 }, { name: 'ck-mini-second', state: 'idle', at: 450 }],
    remote: [
      { name: 'ck-failed', state: 'needs_you', at: 400, pending },
      { name: 'ck-dropped', state: 'idle', at: 300, pending },
      { name: 'ck-returned', state: 'needs_you', at: 200, pending },
    ],
    rowFailure: { name: 'ck-failed', view: 'status', kind: 'throw' },
    hermesActions: { remember: (actor, id, value) => remembered.push({ actor, id, promptId: value.promptId }) },
  });
  const result = decode(await f.tools.call('cockpit_list', { limit: 2 }, { actorId: 'test' }));
  assert.deepEqual(result.chats.map(row => row.id), ['mini:ck-mini-newest', 'mini:ck-mini-second', 'laptop:ck-returned']);
  assert.deepEqual(result.hostsUnavailable, [{ host: 'laptop', status: 'partial' }]);
  assert.ok(f.forwarded.filter(name => name === 'ck-dropped').length === 2);
  assert.deepEqual(remembered, [{ actor: 'test', id: 'laptop:ck-returned', promptId: pending.promptId }]);
});
