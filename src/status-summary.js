'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');
const { TTL_MS } = require('./approvals');

const STATES = new Set(['running', 'idle', 'needs_you', 'ended']);
const PROVIDERS = new Set(['claude', 'codex', 'ollama', 'agy', 'antigravity']);
const HOSTS = new Set(['mini', 'laptop']);
const ITEM_LIMIT = 50;
const ITEM_TTL_MS = TTL_MS;
const HOST_SKEW_MS = 15000;
const UNKNOWN_APPROVALS = { pending: null, launch: null, prompt: null, oldestAgeSec: null, items: null };
// O_NONBLOCK: a FIFO planted at the path must not hang open() before the isFile check.
const PRIVATE_READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
// Called once at startup, so a misconfigured key is reported once.
function loadStatusIdKey(stateDir, warn = console.warn) {
  let fd;
  try {
    fd = fs.openSync(path.join(stateDir, 'status-id.key'), PRIVATE_READ);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size !== 32 ||
        stat.uid !== process.getuid()) {
      warn('status-id.key ignored: it must be a 32-byte regular file, mode 0600, owned by this user; status items are disabled');
      return null;
    }
    const key = Buffer.alloc(32);
    if (fs.readSync(fd, key, 0, 32, 0) !== 32) return null;
    return key;
  } catch (_) { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function itemId(key, host, kind, identity) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(['status-id:v1', host, kind, identity])).digest('hex').slice(0, 32);
}
const timestamp = value => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};
// Remote timestamps must already be canonical ISO strings; anything else (null, a
// number, '', another format) could make a later freshness comparison run against NaN.
const isoTime = value => typeof value === 'string' && timestamp(value) === value;
function dialogPresence(parts, provider) {
  if (parts.dialog) return true;
  // A parser miss in the footer can hide a visible dialog. Only the recognized
  // Claude composer with ordinary footer chrome proves that no dialog is there.
  if (provider !== 'claude' || !parts.composer || !parts.replLive) return null;
  const footer = (parts.footer || []).map(row => stripVTControlCharacters(row).trim()).filter(Boolean);
  return footer.every(row => /^(?:⏸|⏵⏵|▸▸)?\s*(?:manual|auto|plan|accept edits|bypass permissions) mode on(?:\s*·.*)?$/.test(row)) ? false : null;
}
function statusAccess(req, actor, pathname, search = '') {
  if (actor?.scope !== 'status' || pathname !== '/api/status/summary' ||
      ['cookie', 'x-cockpit-token', 'origin'].some(name => req.headers[name] !== undefined) || search) return 403;
  return req.method === 'GET' ? 200 : 405;
}
const validIdentity = pending => {
  const identities = [pending.promptId, pending.menuHash].filter(value => value !== null && value !== undefined);
  return identities.length > 0 && identities.every(value => typeof value === 'string' && /^[a-f0-9]{16}$/.test(value) && value === identities[0]);
};
const validOptions = options => Array.isArray(options) && options.length >= 2 && options.length <= 9 &&
  options.every((option, index) => String(option?.key) === String(index + 1) &&
    typeof option.label === 'string' && !!option.label.trim());
function exactAnswer(chat, session) {
  const answer = chat.permissionAnswer;
  return answer?.sessionId && answer.sessionId === session?.sessionId &&
    Number.isFinite(answer.episodeAt) && answer.episodeAt === session?.needsYou?.at &&
    typeof answer.promptId === 'string' && /^[a-f0-9]{16}$/.test(answer.promptId) &&
    ['accept', 'deny'].includes(answer.kind) && Number.isFinite(answer.answeredAt) && answer.answeredAt >= answer.episodeAt;
}
// Classify one needs-you episode from evidence about that same episode.
// Every outcome is grounded in a current, stable pane capture. Hook types and
// durable answers can identify an episode, but cannot prove the pane is clear.
function classifyNeedsYou(chat, session, pending) {
  if (!pending || pending.captured !== true || pending.evidenceStable !== true) return 'unknown';
  const answered = exactAnswer(chat, session);
  const tools = [pending.toolUse?.name, pending.screenToolUse?.name].filter(Boolean);
  const questionTool = tools.includes('AskUserQuestion');
  const otherTool = tools.some(name => name !== 'AskUserQuestion');
  const questionShape = pending.singleQuestionDialog === true;
  const menu = validIdentity(pending) && validOptions(pending.options);
  const permissionLabel = /^(?:yes|allow|proceed|approve)/i.test(pending.options?.[0]?.label || '');
  const verifiedAbsence = pending.dialogPresent === false && pending.kind === 'none' &&
    !pending.promptId && !pending.menuHash && Array.isArray(pending.options) && !pending.options.length &&
    !questionShape && !questionTool;
  const identifiedPermission = pending.dialogPresent === true && pending.kind === 'permission' && menu &&
    permissionLabel && !questionShape && !questionTool;
  const identifiedQuestion = pending.dialogPresent === true && menu && !otherTool &&
    !permissionLabel && (pending.kind === 'question' || pending.kind === 'choice' && questionShape && questionTool);
  if (verifiedAbsence) return 'none';
  if (answered && identifiedPermission && pending.promptId === chat.permissionAnswer.promptId) return 'none';
  if (identifiedPermission) return 'prompt';
  if (identifiedQuestion) return 'none';
  return 'unknown';
}
function latestByChat(sessions) {
  const byChat = new Map();
  for (const session of sessions) {
    if (typeof session.chatName !== 'string') continue;
    const prior = byChat.get(session.chatName);
    if (!prior || (Number(session.lastActivityAt) || 0) > (Number(prior.lastActivityAt) || 0)) byChat.set(session.chatName, session);
  }
  return byChat;
}
// Chats the summary reports on: registered, open and not known dead.
const summaryChat = chat => /^ck-[a-z0-9-]{1,40}$/.test(chat.name || '') && !chat.closed && chat.alive !== false;
// A capture counts only for the episode its own fresh binding read.
function sameEpisode(pending, session) {
  const scope = pending?.approvalScope, at = session?.needsYou?.at;
  return typeof session?.sessionId === 'string' && !!session.sessionId && Number.isFinite(at) &&
    Array.isArray(scope) && scope[0] === session.sessionId && scope[1] === at;
}
function localSummary({ host, chats, sessions, approvals, resolvePending, idKey, now = Date.now() }) {
  if (!HOSTS.has(host)) throw new Error('unknown status host');
  const byChat = latestByChat(sessions);
  const agents = [];
  // A null registry means it could not be read: nothing about the fleet is verified.
  let prompt = 0, oldest = null, unknown = chats === null;
  const items = [];
  let itemsValid = Buffer.isBuffer(idKey) && idKey.length === 32;
  for (const chat of chats || []) {
    if (!summaryChat(chat)) continue;
    const session = byChat.get(chat.name);
    if (!STATES.has(session?.state)) { unknown = true; continue; }
    const state = session.state;
    if (state === 'needs_you') {
      let pending;
      try { pending = resolvePending?.(chat.name, session); } catch (_) { /* Unknown until verified. */ }
      const classification = classifyNeedsYou(chat, session, pending);
      if (classification === 'unknown') unknown = true;
      if (classification === 'prompt') {
        prompt++;
        const at = session?.needsYou?.at;
        if (Number.isFinite(at) && at > 0) oldest = oldest === null ? at : Math.min(oldest, at);
        const identity = pending?.promptId || pending?.menuHash;
        const expires = at + ITEM_TTL_MS;
        if (!Number.isFinite(at) || at <= 0 || expires <= now || expires > now + ITEM_TTL_MS ||
            !identity || !session?.sessionId) itemsValid = false;
        else if (itemsValid) items.push({ id: itemId(idKey, host, 'prompt', [chat.name, session.sessionId, at, identity]),
          kind: 'prompt', host, expiresAt: new Date(expires).toISOString() });
      }
    }
    if (PROVIDERS.has(chat.provider || session?.provider)) agents.push({ provider: chat.provider || session.provider, host, state,
      lastActivityAt: timestamp(session?.lastActivityAt || chat.createdAt) });
  }
  const pending = approvals.filter(row => row.status === 'pending' && Number.isFinite(row.createdAt) && now - row.createdAt < ITEM_TTL_MS);
  for (const row of pending) {
    oldest = oldest === null ? row.createdAt : Math.min(oldest, row.createdAt);
    if (typeof row.id !== 'string' || !row.id || row.createdAt + ITEM_TTL_MS <= now ||
        row.createdAt + ITEM_TTL_MS > now + ITEM_TTL_MS) itemsValid = false;
    else if (itemsValid) items.push({ id: itemId(idKey, host, 'launch', row.id), kind: 'launch', host,
      expiresAt: new Date(row.createdAt + ITEM_TTL_MS).toISOString() });
  }
  const itemList = !unknown && itemsValid && pending.length + prompt <= ITEM_LIMIT && items.length === pending.length + prompt ? items : null;
  return { v: 1, generatedAt: new Date(now).toISOString(), hosts: [{ host, reachable: true, observedAt: new Date(now).toISOString() }], partial: unknown,
    approvals: unknown ? { ...UNKNOWN_APPROVALS } :
      { pending: pending.length + prompt, launch: pending.length, prompt,
        oldestAgeSec: oldest === null ? null : Math.max(0, Math.floor((now - oldest) / 1000)), items: itemList }, agents };
}
function safeSummary(value, host, now = Date.now()) {
  if (!value || value.v !== 1 || !Array.isArray(value.hosts) || value.hosts.length !== 1 || value.hosts[0]?.host !== host || value.hosts[0]?.reachable !== true || typeof value.partial !== 'boolean' || !Array.isArray(value.agents)) throw new Error('invalid status response');
  const a = value.approvals;
  let approvals;
  if (value.partial) {
    // A partial host is reachable; its counts are unknown and must be exactly that.
    if (!a || Object.keys(UNKNOWN_APPROVALS).some(key => a[key] !== null)) throw new Error('invalid status counts');
    approvals = { ...UNKNOWN_APPROVALS };
  } else {
    if (!a || !['pending', 'launch', 'prompt'].every(key => Number.isSafeInteger(a[key]) && a[key] >= 0) || a.pending !== a.launch + a.prompt ||
        !(a.oldestAgeSec === null || Number.isSafeInteger(a.oldestAgeSec) && a.oldestAgeSec >= 0)) throw new Error('invalid status counts');
    let items = null;
    if (a.items !== undefined && a.items !== null) {
      if (!Array.isArray(a.items) || a.items.length > ITEM_LIMIT || a.items.length !== a.pending) throw new Error('invalid status items');
      items = a.items.map(row => {
        if (!row || typeof row.id !== 'string' || !/^[a-f0-9]{32}$/.test(row.id) || !['launch', 'prompt'].includes(row.kind) || row.host !== host ||
            !isoTime(row.expiresAt) || Date.parse(row.expiresAt) <= now - HOST_SKEW_MS || Date.parse(row.expiresAt) > now + ITEM_TTL_MS + HOST_SKEW_MS)
          throw new Error('invalid status item');
        return { id: row.id, kind: row.kind, host, expiresAt: row.expiresAt };
      });
      if (items.filter(row => row.kind === 'launch').length !== a.launch || new Set(items.map(row => row.id)).size !== items.length) throw new Error('invalid status items');
    }
    approvals = { pending: a.pending, launch: a.launch, prompt: a.prompt, oldestAgeSec: a.oldestAgeSec, items };
  }
  if (value.agents.length > 1000) throw new Error('too many agents');
  const agents = value.agents.map(row => {
    if (!PROVIDERS.has(row?.provider) || row.host !== host || !STATES.has(row.state) || !(row.lastActivityAt === null || isoTime(row.lastActivityAt))) throw new Error('invalid agent');
    return { provider: row.provider, host, state: row.state, lastActivityAt: row.lastActivityAt };
  });
  const observedAt = value.hosts[0].observedAt, generatedAt = value.generatedAt;
  if (!isoTime(observedAt) || !isoTime(generatedAt) || Math.abs(now - Date.parse(generatedAt)) > HOST_SKEW_MS ||
      Math.abs(now - Date.parse(observedAt)) > HOST_SKEW_MS) throw new Error('stale observation');
  return { hosts: [{ host, reachable: true, observedAt }], partial: value.partial, approvals, agents };
}
function statusCredential(stateDir, file) {
  if (typeof file !== 'string' || !/^[a-zA-Z0-9._-]{1,80}$/.test(file)) return null;
  let fd;
  try {
    fd = fs.openSync(path.join(stateDir, file), PRIVATE_READ);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.size > 256) return null;
    const buffer = Buffer.alloc(stat.size);
    const token = buffer.subarray(0, fs.readSync(fd, buffer, 0, stat.size, 0)).toString('utf8').trim();
    return /^[a-f0-9]{64}$/.test(token) ? token : null;
  } catch (_) { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
async function remoteSummary({ host, config, stateDir, fetchImpl = fetch }) {
  if (host !== 'mini') return null;
  const unavailable = { hosts: [{ host: 'laptop', reachable: false, observedAt: null }], partial: true };
  const peer = (config.peers || []).find(row => row.alias === 'laptop');
  if (!peer) return unavailable;
  const token = statusCredential(stateDir, config.statusSummary?.laptopTokenFile);
  if (!token) return unavailable;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  timeout.unref?.();
  try {
    const url = new URL(peer.url);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) return unavailable;
    const response = await fetchImpl(new URL('/api/status/summary', url), { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: controller.signal });
    if (!response.ok || Number(response.headers.get('content-length')) > 100000 || !response.body?.getReader) {
      controller.abort();
      return unavailable;
    }
    const reader = response.body.getReader(), chunks = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 100000) { controller.abort(); await reader.cancel().catch(() => {}); return unavailable; }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return safeSummary(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')), 'laptop');
  } catch (_) { return unavailable; }
  finally { clearTimeout(timeout); }
}
function combine(local, remote) {
  if (!remote) return local;
  if (local.partial || remote.partial) return { ...local, hosts: [...local.hosts, ...remote.hosts], partial: true,
    agents: [...local.agents, ...(remote.agents || [])],
    approvals: { ...UNKNOWN_APPROVALS } };
  const oldestAgeSec = [local.approvals.oldestAgeSec, remote.approvals.oldestAgeSec].filter(value => value !== null);
  return { ...local, hosts: [...local.hosts, ...remote.hosts], agents: [...local.agents, ...remote.agents],
    approvals: { pending: local.approvals.pending + remote.approvals.pending, launch: local.approvals.launch + remote.approvals.launch,
      prompt: local.approvals.prompt + remote.approvals.prompt, oldestAgeSec: oldestAgeSec.length ? Math.max(...oldestAgeSec) : null,
      items: local.approvals.items && remote.approvals.items && local.approvals.pending + remote.approvals.pending <= ITEM_LIMIT
        ? [...local.approvals.items, ...remote.approvals.items] : null } };
}
module.exports = { sameEpisode, latestByChat, summaryChat, statusAccess, dialogPresence, classifyNeedsYou, localSummary, remoteSummary, combine, safeSummary, loadStatusIdKey };
