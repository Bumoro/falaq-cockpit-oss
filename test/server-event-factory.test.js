'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { TokenStore } = require('../security');
const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const delivery = source.split('// --- Phase 5b event delivery ---')[1].split('// --- End Phase 5b event delivery ---')[0];
const factory = source.slice(source.indexOf('function phase5bCreateSources()'), source.indexOf('// Only the primary bind winner may initialize state'));
const testInitialization = source.match(/if \(!phase5bSources && Object\.keys\(phase5bTestOptions\)\.length\) \{[\s\S]*?\n      \}/)[0];
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-event-factory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokens = new TokenStore(dir);
  const errors = [], constructed = [];
  const peers = { list: () => [], on: () => () => {}, queue: { list: () => [] } };
  const approvals = { list: () => [] }, events = { emit() {} };
  const context = vm.createContext({ STATE_DIR: dir, CONFIG: { hostId: 'mini', pairHost: 'cockpit.example' },
    scopedTokens: tokens, peers, approvals, events, phase5bTestOptions: {}, hermesPolicy: { get: () => ({}) },
    console: { error: (...args) => errors.push(args.join(' ')) },
    require: name => name === './event-sources' ? { EventSources: class {
      constructor(options) { constructed.push(options); }
      sweep() {}
    } } : name === './peer-events' ? { PeerEvents: class { tick() {} } } : require(name.replace('./', '../')) });
  vm.runInContext(delivery + '\n' + factory + '\nhermesEvents = events;', context);
  const create = () => { vm.runInContext('phase5bCreateSources()', context); return constructed.at(-1); };
  return { dir, tokens, context, create, constructed, errors, peers, approvals, events };
}

test('production sweep and gated startup share source options except explicit test knobs', t => {
  const f = fixture(t);
  vm.runInContext('phase5bSweep()', f.context);
  const production = f.constructed.at(-1);
  const now = () => 1234;
  f.context.phase5bTestOptions = { now, peerDebounceMs: 1001 };
  vm.runInContext('phase5bSources = null;\n' + testInitialization, f.context);
  const testing = f.constructed.at(-1);
  assert.equal(f.constructed.length, 2);
  const normalize = options => ({ ...options, hermesActorIds: Array.from(options.hermesActorIds()) });
  assert.deepEqual(normalize(testing), { ...normalize(production), now, peerDebounceMs: 1001 });
  assert.equal(production.peers, f.peers);
  assert.equal(production.approvals, f.approvals);
  assert.equal(production.events, f.events);
  production.log('EVENTS_QUEUE_SOURCE_FAILED'); testing.log('EVENTS_QUEUE_SOURCE_FAILED');
  assert.deepEqual(f.errors, ['Hermes event delivery failed: EVENTS_QUEUE_SOURCE_FAILED']);
  f.context.CONFIG.hostId = 'laptop';
  assert.equal(f.create().peers, undefined);
});

test('actor ids reuse the token snapshot and invalidate on atomic replacement and metadata changes', t => {
  const f = fixture(t);
  const first = f.tokens.mint('hermes', 'first');
  f.tokens.mint('peer', 'peer');
  let reads = 0;
  const read = f.tokens.read.bind(f.tokens);
  f.tokens.read = () => { reads++; return read(); };
  const actors = f.create().hermesActorIds;
  assert.deepEqual(Array.from(actors()), [first.id]);
  assert.deepEqual(Array.from(actors()), [first.id]);
  assert.equal(reads, 1, 'unchanged file must not be reparsed per sweep');
  const second = new TokenStore(f.dir).mint('hermes', 'second');
  assert.deepEqual(Array.from(actors()), [first.id, second.id]);
  assert.equal(reads, 2);
  const rows = JSON.parse(fs.readFileSync(f.tokens.file, 'utf8'));
  rows.push({ id: 'metadata-change', scope: 'hermes' });
  fs.writeFileSync(f.tokens.file, JSON.stringify(rows));
  assert.deepEqual(Array.from(actors()), [first.id, second.id, 'metadata-change']);
  assert.equal(reads, 3);
  actors(); assert.equal(reads, 3);
});

test('missing token file supplies no actor ids before creation and after cached file deletion', t => {
  const f = fixture(t), actors = f.create().hermesActorIds;
  assert.deepEqual(Array.from(actors()), []);
  const minted = f.tokens.mint('hermes', 'created');
  assert.deepEqual(Array.from(actors()), [minted.id]);
  fs.unlinkSync(f.tokens.file);
  assert.deepEqual(Array.from(actors()), []);
  const replacement = new TokenStore(f.dir).mint('hermes', 'replacement');
  assert.deepEqual(Array.from(actors()), [replacement.id]);
});

test('non-missing token failures reach the independently isolated source logger', t => {
  const f = fixture(t);
  fs.writeFileSync(f.tokens.file, '{invalid');
  const options = f.create();
  assert.throws(options.hermesActorIds, SyntaxError);
  const events = [];
  const { EventSources } = require('../event-sources');
  const sources = new EventSources({ ...options, events: { emit: type => events.push(type) } });
  sources.sweep(); sources.sweep();
  assert.deepEqual(f.errors, ['Hermes event delivery failed: EVENTS_QUEUE_SOURCE_FAILED']);
});
