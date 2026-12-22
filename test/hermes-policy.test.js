'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validatePolicy, createPolicyStore, resolveWorkspace, checkModel, checkCodex, checkCreateCaps, checkRateLimit, weeklyUsagePct, countTodayCreates } = require('../hermes-policy');
const fixture = () => JSON.parse(fs.readFileSync(path.join(process.env.CK_REPO_ROOT, 'hermes-policy.json.template')));

test('final policy template has four mini workspaces and four laptop aliases', () => {
  const policy = validatePolicy(fixture());
  assert.equal(Object.keys(policy.workspaces).length, 8);
  assert.deepEqual(resolveWorkspace(policy, 'automation'), { host: 'mini', path: '/Volumes/Work/example-automation' });
  assert.deepEqual(resolveWorkspace(policy, 'laptop:example-app'), { host: 'laptop', alias: 'example-app' });
  assert.throws(() => resolveWorkspace(policy, 'unknown'), /unknown workspace/);
  assert.throws(() => resolveWorkspace(policy, '__proto__'), /unknown workspace/);
});
test('policy validates nested schemas, model defaults, bounds and peer aliases', () => {
  const mutations = [p => p.extra = true, p => p.caps.callsPerMinute = 0, p => p.caps.liveHermesChats = -1, p => p.caps.createsPerDay = 1.2, p => p.caps.weeklyUsageStopPct = 101, p => p.defaults.model = 'other', p => p.defaults.profile = 'root', p => p.allowModels = ['sonnet', 'sonnet'], p => p.readMaxChars = 255, p => p.workspaces.cockpit.path = 'relative', p => p.workspaces['laptop:cockpit'].path = '/raw/peer/path', p => p.workspaces['laptop:cockpit'].alias = 'laptop:nested', p => delete p.defaults, p => p.workspaces = []];
  for (const mutate of mutations) { const p = fixture(); mutate(p); assert.throws(() => validatePolicy(p), /invalid Hermes policy/); }
});
test('operator reply policy accepts only off, single_use and questions, and defaults to off', () => {
  assert.equal(validatePolicy(fixture()).approvals.operatorReply, 'off');
  for (const value of ['off', 'single_use', 'questions']) {
    const policy = fixture(); policy.approvals.operatorReply = value;
    assert.equal(validatePolicy(policy).approvals.operatorReply, value);
    assert.equal(validatePolicy(policy).prompting.operatorDevChats, 'refuse');
  }
  for (const value of ['all', 'question', 'QUESTIONS', '', null, true, 1]) {
    const policy = fixture(); policy.approvals.operatorReply = value;
    assert.throws(() => validatePolicy(policy), /invalid Hermes policy: invalid approvals/);
  }
  for (const remove of [policy => delete policy.approvals.operatorReply, policy => delete policy.approvals]) {
    const policy = fixture(); remove(policy);
    assert.equal(validatePolicy(policy).approvals.operatorReply, 'off');
  }
});
test('hot reload handles atomic replacement, invalid JSON/schema/mode/deletion, keeping last good policy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-hermes-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const errors = [], store = createPolicyStore({ stateDir: dir, logger: error => errors.push(error) });
  assert.equal(store.get(), null);
  fs.writeFileSync(store.file, JSON.stringify(fixture()), { mode: 0o600 });
  const first = store.get();
  assert.equal(first.caps.createsPerDay, 10);
  assert.ok(Object.isFrozen(first.caps));
  const updated = fixture(); updated.caps.createsPerDay = 12;
  fs.writeFileSync(store.file + '.tmp', JSON.stringify(updated), { mode: 0o600 });
  fs.renameSync(store.file + '.tmp', store.file);
  const second = store.get(); assert.equal(second.caps.createsPerDay, 12);
  for (const bad of ['{', '{"caps":{}}']) { fs.writeFileSync(store.file, bad); assert.equal(store.get(), second); }
  fs.writeFileSync(store.file, JSON.stringify(fixture())); fs.chmodSync(store.file, 0o644);
  assert.equal(store.get(), second);
  fs.unlinkSync(store.file); assert.equal(store.get(), second);
  assert.ok(errors.length >= 5);
});
test('model must be both policy-allowed and resolvable on the target host', () => {
  const p = fixture();
  assert.equal(checkModel(p, 'sonnet', model => model === 'sonnet'), null);
  assert.equal(checkModel(p, 'sonnet', () => false), 'model not allowed');
  assert.equal(checkModel(p, 'not-allowed', () => true), 'model not allowed');
});
test('pure create caps reject 11th daily create, fifth live chat, and weekly threshold inclusive', () => {
  const p = fixture(), now = Date.now();
  assert.equal(checkCreateCaps(p, { todayCreates: 9, liveHermesChats: 3 }), null);
  assert.match(checkCreateCaps(p, { todayCreates: 10 }), /daily/);
  assert.match(checkCreateCaps(p, { liveHermesChats: 4 }), /live/);
  assert.equal(checkCreateCaps(p, { usage: { planUsage: { weeklyPct: 85, asOf: now } }, now }), 'weekly limit at 85% — ask the operator');
  assert.equal(checkCreateCaps(p, { usage: { planUsage: { weeklyPct: 84.9, asOf: now } }, now }), null);
  assert.equal(checkCreateCaps(p, { usage: { weeklyTokenCap: 100, week: { totalTokens: 86 } } }), 'weekly limit at 86% — ask the operator');
  assert.equal(weeklyUsagePct({}, now), null);
  assert.equal(weeklyUsagePct({ planUsage: { weeklyPct: 90, asOf: now - 25 * 3600000 } }, now), null);
});
test('rolling rate cap expires precisely and registry daily counts include archived Hermes chats', () => {
  const p = fixture(), now = new Date(2026, 9, 3, 12).getTime();
  assert.equal(checkRateLimit(p, Array(59).fill(now), now), null);
  assert.equal(checkRateLimit(p, Array(60).fill(now), now), 'slow down');
  assert.equal(checkRateLimit(p, Array(60).fill(now - 60000), now), null);
  const base = { name: 'ck-h-work', createdAt: now };
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  assert.equal(countTodayCreates([base, { ...base, name: 'ck-h-archived', closed: true, createdAt: new Date(now).toISOString() }, { ...base, name: 'ck-h-midnight', createdAt: midnight.getTime() }, { ...base, createdAt: now - 86400000 }, { ...base, createdAt: now + 1 }, { ...base, name: 'ck-alex' }, { ...base, createdAt: 'invalid' }, { ...base, createdAt: null }, { scope: 'hermes', tool: 'cockpit_create', status: 'started', ts: new Date(now).toISOString() }], now), 3);
});

test('Codex access reload accepts every non-full value as an explicit refusal', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ck-codex-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const errors = [], store = createPolicyStore({ stateDir: dir, logger: message => errors.push(message) });
  for (const access of [false, null, 0, [], {}, 'off', undefined]) {
    const enabled = fixture(); enabled.codex = { access: 'full' };
    fs.writeFileSync(store.file, JSON.stringify(enabled), { mode: 0o600 });
    assert.equal(store.reload().codex.access, 'full');
    const disabled = fixture(); disabled.codex = access === undefined ? {} : { access };
    fs.writeFileSync(store.file, JSON.stringify(disabled), { mode: 0o600 });
    const reloaded = store.reload();
    assert.deepEqual(reloaded.codex, disabled.codex);
    assert.match(checkCodex(reloaded, 'gpt-6-astra', 'medium'), /codex.access = full/);
  }
  assert.deepEqual(errors, []);
});


test('Codex effort default validates independently of Claude effort', () => {
 const p = fixture(); assert.equal(validatePolicy(p).defaults.codexEffort, 'medium');
 for (const effort of ['low', 'medium', 'high', 'xhigh']) {
  p.defaults.codexEffort = effort; assert.equal(validatePolicy(p).defaults.codexEffort, effort);
 }
 for (const effort of ['max', 'minimal', '', null]) {
  p.defaults.codexEffort = effort; assert.throws(() => validatePolicy(p), /defaults.codexEffort/);
 }
 delete p.defaults.codexEffort; assert.doesNotThrow(() => validatePolicy(p));
});
