'use strict';
// Private, incremental Codex transcript reader. Paths come only from run-directory
// correlation, never from an MCP argument. Reasoning and tool output are discarded.
const fs = require('fs');
const path = require('path');
const os = require('os');
const cache = new Map();
const MAX_LINE = 1024 * 1024;
function sessionsRoot() {
  const base = process.env.CK_CODEX_DIR;
  // Same Codex home the launch passes to the pane (chats.js codexHome).
  if (!base) return path.join(path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')), 'sessions');
  // Match codex.js: the override may name a Codex home or any sessions directory.
  return fs.existsSync(path.join(base, 'sessions')) ? path.join(base, 'sessions') : base;
}
function resolveInJail(file) {
  try {
    const root = fs.realpathSync(sessionsRoot()), real = fs.realpathSync(file);
    return real.startsWith(root + path.sep) && /^rollout-.*\.jsonl$/.test(path.basename(real)) ? real : null;
  } catch (_) { return null; }
}
function initial() { return { state: 'running', turns: [], promptCount: 0, lastPromptAt: 0, lastPrompt: '', lastAssistant: '', completions: [], offset: 0, bytesRead: 0, pending: Buffer.alloc(0), skipping: false, active: null, uncertain: true, seen: new Map(), toolIds: new Set() }; }
function add(s, role, text, ts, source) {
  if (typeof text !== 'string' || !text.trim()) return;
  const key = role + '\0' + text;
  // Codex writes the same message as a response_item and an event_msg.
  const previous = s.seen.get(key);
  if (role === 'claude' && previous && previous !== source) { s.seen.delete(key); return; }
  s.seen.set(key, source);
  if (s.seen.size > 512) s.seen.delete(s.seen.keys().next().value);
  const boundedText = text.length > 65536 ? require('./mcp-output').redact(text, { edge: 'head', maxChars: 16000 }) : text;
  s.turns.push({ role, ts, blocks: [{ type: 'text', text: boundedText }] });
  if (s.turns.length > 6000) s.turns.shift();
  if (role === 'claude') s.lastAssistant = boundedText;
}
function consume(s, line) {
  let o; try { o = JSON.parse(line); } catch (_) { s.uncertain = true; s.state = 'running'; return; }
  if (!o || typeof o !== 'object') { s.uncertain = true; s.state = 'running'; return; }
  const p = o.payload || {}, t = p.type;
  const unknown = () => { s.uncertain = true; s.state = 'running'; };
  if (['session_meta', 'world_state', 'token_usage_record', 'inter_agent_communication_metadata'].includes(o.type)) return;
  if (o.type === 'turn_context') { if (typeof p.model === 'string') s.model = p.model; return; }
  if (o.type === 'event_msg') {
    if (t === 'task_started') { s.state = 'running'; s.active = p.turn_id || true; s.uncertain = false; s.lastAssistant = ''; s.seen.clear(); return; }
    if (['task_complete', 'turn_aborted', 'error'].includes(t)) {
      if (p.turn_id && s.active !== true && s.active !== p.turn_id) return;
      if (!s.active) { unknown(); return; }
      // A matching completion is authoritative for this turn even if newer
      // record types appeared inside it. Trailing unknown records still fail closed.
      if (s.uncertain && t !== 'task_complete') return;
      s.uncertain = false; s.state = 'idle'; s.active = null;
      if (t === 'task_complete') {
        const n = (s.completionSeq || 0) + 1; s.completionSeq = n;
        s.completions.push({ id: p.turn_id || String(n), n, completionSeq: n, at: Date.parse(o.timestamp) || 0, lastAssistant: s.lastAssistant });
        if (s.completions.length > 256) s.completions.shift();
      }
      return;
    }
    const prompt = require('./codex').userMessage(p);
    if (prompt !== null) {
      const key = 'you\0' + prompt;
      if (s.seen.has(key) && s.seen.get(key) !== t) { s.seen.delete(key); return; }
      s.promptCount++;
      s.lastPromptAt = Date.parse(o.timestamp) || 0;
      s.lastPrompt = prompt;
      add(s, 'you', prompt, o.timestamp, t);
      return;
    }
    if (t === 'agent_message') { add(s, 'claude', p.message, o.timestamp, 'event'); return; }
    if (t === 'token_count') {
      const tokens = p.info?.last_token_usage?.total_tokens, limit = p.info?.model_context_window;
      if (typeof p.info?.model === 'string') s.model = p.info.model;
      if (Number.isFinite(tokens) && tokens >= 0 && Number.isFinite(limit) && limit > 0) s.context = { tokens, limit, pct: tokens / limit };
      return;
    }
    if (['item_completed', 'agent_reasoning', 'agent_reasoning_raw_content', 'context_compacted', 'thread_settings_applied'].includes(t)) return;
    unknown(); return;
  }
  if (o.type === 'response_item') {
    if (t === 'message') {
      if (p.role === 'assistant' && !Array.isArray(p.content)) { unknown(); return; }
      if (p.role === 'assistant') add(s, 'claude', p.content.filter(x => x && ['text', 'output_text'].includes(x.type) && typeof x.text === 'string').map(x => x.text || '').join('\n'), o.timestamp, 'response');
      return;
    }
    if (['agent_message', 'reasoning', 'function_call_output', 'custom_tool_call_output', 'web_search_call', 'compaction'].includes(t)) return;
    if (['function_call', 'custom_tool_call'].includes(t)) {
      if (p.call_id && s.toolIds.has(p.call_id)) return;
      if (p.call_id) s.toolIds.add(p.call_id);
      if (s.toolIds.size > 6000) s.toolIds.delete(s.toolIds.values().next().value);
      let args = {}; try { args = JSON.parse(p.arguments || '{}'); } catch (_) {}
      const command = args?.cmd || args?.command || p.name || 'tool';
      s.turns.push({ role: 'claude', ts: o.timestamp, blocks: [{ type: 'text', text: 'ran: ' + require('./mcp-output').redact(String(command), { edge: 'head', maxChars: 16000 }).replace(/\s+/g, ' ').slice(0, 120) }] });
      if (s.turns.length > 6000) s.turns.shift();
      return;
    }
    unknown(); return;
  }
  unknown();
}
function readRollout(file, { alive = true } = {}) {
  const real = resolveInJail(file);
  const empty = () => ({ state: alive ? 'running' : 'ended', turns: [], promptCount: 0, lastPromptAt: 0, lastAssistant: '', completions: [], offset: 0, bytesRead: 0 });
  if (!real) return empty();
  let fd;
  try {
    fd = fs.openSync(real, 'r'); const st = fs.fstatSync(fd);
    let s = cache.get(real);
    if (!s || s.ino !== st.ino || st.size < s.offset || (st.size === s.offset && s.mtime !== st.mtimeMs)) s = initial();
    s.ino = st.ino; s.mtime = st.mtimeMs; s.bytesRead = 0;
    const buffer = Buffer.alloc(65536);
    while (s.offset < st.size) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, st.size - s.offset), s.offset);
      if (!n) break;
      s.offset += n; s.bytesRead += n;
      const data = Buffer.concat([s.pending, buffer.subarray(0, n)]); let start = 0, end;
      while ((end = data.indexOf(10, start)) >= 0) {
        if (!s.skipping && end - start <= MAX_LINE) { if (end > start) consume(s, data.subarray(start, end).toString('utf8')); }
        else { s.uncertain = true; s.state = 'running'; }
        s.skipping = false; start = end + 1;
      }
      s.pending = Buffer.from(data.subarray(start));
      if (s.pending.length > MAX_LINE) { s.pending = Buffer.alloc(0); s.skipping = true; s.uncertain = true; s.state = 'running'; }
    }
    cache.delete(real); cache.set(real, s);
    while (cache.size > 64) cache.delete(cache.keys().next().value);
    const { pending, skipping, seen, toolIds, active, uncertain, ...result } = s;
    return { ...result, state: !alive ? 'ended' : pending.length || skipping || uncertain ? 'running' : s.state, finishedPromptCount: s.completionSeq || 0, finishedAt: s.completions.at(-1)?.at || 0 };
  } catch (_) { return empty(); } finally { if (fd !== undefined) fs.closeSync(fd); }
}
const correlations = new Map();
const correlationScans = new Map();
function correlationTasks(root) {
  const now = Date.now(), previous = correlationScans.get(root);
  if (previous && now >= previous.at && now - previous.at < 2000) return previous.tasks;
  const tasks = require('./codex').activeTasks({ freshMs: Infinity, lightweight: true });
  correlationScans.set(root, { at: now, tasks });
  while (correlationScans.size > 8) correlationScans.delete(correlationScans.keys().next().value);
  return tasks;
}
function hasRun(chat) {
  const root = path.resolve(sessionsRoot());
  return correlations.has(root + '\0' + chat.cwd) || correlationTasks(root).some(s => s.cwd === chat.cwd);
}
function correlatedRollout(chat) {
  if (chat?.provider !== 'codex' || !chat.cwd) return null;
  const root = path.resolve(sessionsRoot()), key = root + '\0' + chat.cwd;
  const previous = correlations.get(key);
  // Only metadata cwd exactly matching the unique managed run dir is authoritative.
  const candidates = correlationTasks(root).filter(s => s.cwd === chat.cwd);
  if (candidates.some(s => s.rootSourceKnown === false)) return null;
  const matches = candidates.filter(s => !s.isSubagent);
  if (previous && !matches.some(s => s.rolloutPath === previous) && resolveInJail(previous)) {
    const meta = require('./codex').readMeta(previous);
    if (meta?.cwd === chat.cwd && meta.sourceKnown !== false && !meta.source?.subagent?.thread_spawn) matches.push({ rolloutPath: previous });
  }
  if (matches.length !== 1 || !resolveInJail(matches[0].rolloutPath)) return null;
  correlations.set(key, matches[0].rolloutPath);
  return matches[0].rolloutPath;
}
module.exports = { sessionsRoot, resolveInJail, readRollout, correlatedRollout, hasRun, clearCache() { cache.clear(); correlations.clear(); correlationScans.clear(); } };
