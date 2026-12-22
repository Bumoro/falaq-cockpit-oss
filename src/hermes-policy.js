'use strict';

const fs = require('fs');
const path = require('path');
const usage = require('./usage');
const models = require('./models');
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const aliasPattern = /^[a-z0-9][a-z0-9:_-]{0,79}$/;

function validatePolicy(value) {
  const fail = message => { throw new Error(`invalid Hermes policy: ${message}`); };
  if (!keys(value, ['workspaces', 'defaults', 'allowModels', 'allowCodexModels', 'codex', 'caps', 'readMaxChars', 'approvals', 'privacy', 'prompting', 'notify'])) fail('unknown or missing fields');
  if (!object(value.workspaces) || !Object.keys(value.workspaces).length) fail('workspaces must be a nonempty object');
  for (const [alias, workspace] of Object.entries(value.workspaces)) {
    if (!aliasPattern.test(alias) || !object(workspace)) fail('invalid workspace alias');
    if (workspace.host === 'mini') {
      if (!keys(workspace, ['host', 'path']) || typeof workspace.path !== 'string' || !path.isAbsolute(workspace.path) || /[\0\r\n]/.test(workspace.path)) fail(`invalid local workspace ${alias}`);
    } else if (workspace.host === 'laptop') {
      if (!keys(workspace, ['host', 'alias']) || typeof workspace.alias !== 'string' || !aliasPattern.test(workspace.alias) || workspace.alias.includes(':')) fail(`invalid peer workspace ${alias}`);
    } else fail(`invalid workspace host ${alias}`);
  }
  if (!Array.isArray(value.allowModels) || !value.allowModels.length || value.allowModels.some(model => typeof model !== 'string' || !models.isSafeId(model)) || new Set(value.allowModels).size !== value.allowModels.length) fail('invalid allowModels');
  if (!keys(value.defaults, ['model', 'codexModel', 'codexEffort', 'effort', 'profile']) || !value.allowModels.includes(value.defaults.model) || !['low', 'medium', 'high', 'max', 'xhigh'].includes(value.defaults.effort) || !['nondev', 'dispatch', 'dev'].includes(value.defaults.profile)) fail('invalid defaults');
  if (value.allowCodexModels !== undefined && (!Array.isArray(value.allowCodexModels) || !value.allowCodexModels.length || value.allowCodexModels.some(id => typeof id !== 'string' || !models.isSafeId(id)) || new Set(value.allowCodexModels).size !== value.allowCodexModels.length)) fail('invalid allowCodexModels');
  if (value.defaults.codexModel !== undefined && !value.allowCodexModels?.includes(value.defaults.codexModel)) fail('invalid defaults.codexModel');
  if (value.defaults.codexEffort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(value.defaults.codexEffort)) fail('invalid defaults.codexEffort');
  // Every access value except the exact string 'full' disables Codex creates.
  // Accept explicit false/null (and omission) so reload cannot retain an old full grant.
  if (value.codex !== undefined && !keys(value.codex, ['access'])) fail('invalid codex.access');
  if (!keys(value.caps, ['createsPerDay', 'liveHermesChats', 'weeklyUsageStopPct', 'callsPerMinute']) || !integer(value.caps.createsPerDay, 0) || !integer(value.caps.liveHermesChats, 0) || !integer(value.caps.callsPerMinute, 1) || !integer(value.caps.weeklyUsageStopPct, 0, 100)) fail('invalid caps');
  if (!integer(value.readMaxChars, 256, 1000000)) fail('invalid readMaxChars');
  if (value.approvals !== undefined && (!keys(value.approvals, ['autonomous', 'operatorReply']) || (value.approvals.autonomous !== undefined && !['readonly', 'never'].includes(value.approvals.autonomous)) || (value.approvals.operatorReply !== undefined && !['off', 'single_use', 'questions'].includes(value.approvals.operatorReply)))) fail('invalid approvals');
  if (value.privacy !== undefined && (!keys(value.privacy, ['hideOperatorPrompts']) || (value.privacy.hideOperatorPrompts !== undefined && typeof value.privacy.hideOperatorPrompts !== 'boolean'))) fail('invalid privacy');
  if (value.prompting !== undefined && (!keys(value.prompting, ['operatorDevChats']) || (value.prompting.operatorDevChats !== undefined && !['refuse', 'allow'].includes(value.prompting.operatorDevChats)))) fail('invalid prompting');
  if (value.notify !== undefined && !object(value.notify)) fail('invalid notify');
  return { ...value, approvals: { autonomous: 'readonly', operatorReply: 'off', ...value.approvals }, privacy: { hideOperatorPrompts: true, ...value.privacy }, prompting: { operatorDevChats: 'refuse', ...value.prompting } };
}
function freeze(value) {
  for (const item of Object.values(value)) if (object(item) || Array.isArray(item)) freeze(item);
  return Object.freeze(value);
}

// Every request checks file identity; atomic replacement and a deleted file retain the last good
// snapshot. No timer/watch handle can keep the server alive or miss an editor's rename sequence.
function createPolicyStore({ stateDir, logger = console.error }) {
  const file = path.join(stateDir, 'hermes-policy.json');
  let policy = null, signature = null;
  function reload(force = false) {
    let nextSignature;
    try {
      const stat = fs.lstatSync(file);
      nextSignature = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join(':');
      if (!force && signature === nextSignature) return policy;
      signature = nextSignature;
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error('hermes-policy.json must be a regular file with mode 0600');
      policy = freeze(JSON.parse(JSON.stringify(validatePolicy(JSON.parse(fs.readFileSync(file, 'utf8'))))));
    } catch (error) {
      if (nextSignature !== undefined || signature !== 'missing') logger(`Hermes policy reload failed; retaining last good policy: ${error instanceof SyntaxError ? 'invalid JSON' : error.message}`);
      if (nextSignature === undefined) signature = 'missing';
    }
    return policy;
  }
  return { get: () => reload(), reload: () => reload(true), file };
}

function resolveWorkspace(policy, alias) {
  if (!policy || !Object.hasOwn(policy.workspaces, alias)) throw new Error('unknown workspace');
  return { ...policy.workspaces[alias] };
}
function checkModel(policy, model, resolves = id => models.isAllowedModel('claude', id)) {
  if (!policy || !policy.allowModels.includes(model) || !resolves(model)) return 'model not allowed';
  return null;
}
function checkCodex(policy, model, effort) {
  if (policy?.codex?.access !== 'full') return 'Hermes Codex creates require codex.access = full';
  if (!policy.allowCodexModels?.includes(model) || !models.isAllowedModel('codex', model)) return 'codex model not allowed';
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort) || !models.effortsFor('codex', model).includes(effort)) return 'invalid codex effort: use low, medium, high, or xhigh supported by the model';
  return null;
}
function weeklyUsagePct(cache, now = Date.now()) {
  const tile = usage.weekTileMode(cache, now);
  if (tile.mode === 'real') return Math.max(0, cache.planUsage.weeklyPct);
  if (tile.mode === 'est') return Math.max(0, 100 * cache.week.totalTokens / cache.weeklyTokenCap);
  return null;
}
function checkCreateCaps(policy, { todayCreates = 0, liveHermesChats = 0, usage: cache = {}, now = Date.now() } = {}) {
  if (!policy) return 'Hermes policy not configured';
  const pct = weeklyUsagePct(cache, now);
  if (pct !== null && pct >= policy.caps.weeklyUsageStopPct) return `weekly limit at ${Math.round(pct)}% — ask the operator`;
  if (todayCreates >= policy.caps.createsPerDay) return 'daily create limit reached — ask the operator';
  if (liveHermesChats >= policy.caps.liveHermesChats) return 'live Hermes chat limit reached — ask the operator';
  return null;
}
function checkRateLimit(policy, timestamps, now = Date.now()) {
  if (!policy) return 'Hermes policy not configured';
  return timestamps.filter(ts => Number.isFinite(ts) && ts > now - 60000 && ts <= now).length >= policy.caps.callsPerMinute ? 'slow down' : null;
}
function countTodayCreates(chats, now = Date.now()) {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  // Successful creations live in the registry, including archived chats. Phase 4b must preserve
  // these records (or a durable creation ledger) if it introduces permanent registry deletion.
  return chats.filter(chat => {
    if (!chat || typeof chat.name !== 'string' || !/^ck-h-[a-z0-9-]+$/.test(chat.name)) return false;
    const createdAt = typeof chat.createdAt === 'number' ? chat.createdAt : Date.parse(chat.createdAt);
    return Number.isFinite(createdAt) && createdAt >= today.getTime() && createdAt <= now;
  }).length;
}

module.exports = { validatePolicy, createPolicyStore, resolveWorkspace, checkModel, checkCodex, weeklyUsagePct, checkCreateCaps, checkRateLimit, countTodayCreates };
