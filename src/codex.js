// codex.js — active Codex tasks by scanning ~/.codex/sessions rollout files.
// A rollout whose mtime is within the freshness window is an actively-running task (Codex
// appends to the rollout as the task works; an idle/finished one stops updating). Read-only;
// never throws to the caller. Zero deps.
const fs = require('fs');
const path = require('path');
const os = require('os');

function sessionsRoot() {
  const base = process.env.CK_CODEX_DIR;
  // Same Codex home the launch passes to the pane (chats.js codexHome).
  if (!base) return path.join(path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')), 'sessions');
  // Existing integrations passed the sessions tree directly.
  return fs.existsSync(path.join(base, 'sessions')) ? path.join(base, 'sessions') : base;
}
function stateDir() { return process.env.COCKPIT_DIR || __dirname; }

function clientMap() {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir(), 'config.json'), 'utf8')).clientMap || {}; }
  catch (e) { return {}; }
}
function resolveClient(cwd, map) {
  if (!cwd) return '';
  for (const [needle, name] of Object.entries(map)) if (cwd.toLowerCase().includes(needle.toLowerCase())) return name;
  return path.basename(cwd) || '';
}
// numeric child dirs (YYYY / MM / DD), newest first, capped — bounds the walk to a few days
function recentDirs(p, n) {
  try { return fs.readdirSync(p).filter(x => /^\d+$/.test(x)).sort((a, b) => Number(b) - Number(a)).slice(0, n); }
  catch (e) { return []; }
}
function readMeta(file) {
  // First line of a rollout is `{"type":"session_meta","payload":{id,cwd,originator,...}}`. A REAL
  // rollout embeds the entire Codex system prompt in payload.base_instructions.text, so this line is
  // often tens of KB — far past any fixed buffer. A truncated read then fails JSON.parse and the task
  // is silently dropped (which made /api/workers permanently empty). Fast path: a small meta line
  // parses directly. Fallback: id/cwd/originator all appear BEFORE base_instructions, so pull them
  // straight out of the head when the full line is truncated.
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(32768);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    // Anchor to the FIRST physical line only — the meta is line 1; later event lines must never be mined
    // for id/cwd. If line 1 overflows 32KB there is no newline in the buffer, so the whole read IS the
    // (truncated) first line, which is exactly what we want. id/cwd/originator precede base_instructions.
    const firstLine = buf.slice(0, n).toString('utf8').split('\n')[0];
    try { const o = JSON.parse(firstLine); if (o && o.type === 'session_meta' && o.payload) return o.payload; } catch (e) {}
    if (!/"type"\s*:\s*"session_meta"/.test(firstLine)) return null;
    const pick = (k) => (firstLine.match(new RegExp('"' + k + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"')) || [])[1];
    const id = pick('id'), cwd = pick('cwd'), originator = pick('originator');
    if (!id && !cwd) return null;
    // Source precedes the large base instructions too. Preserve it in the truncated
    // fast path so spawned threads cannot masquerade as their parent's root rollout.
    let source, sourceKnown = false;
    const instructions = /,\s*"base_instructions"\s*:/.exec(firstLine);
    if (instructions) {
      try {
        const header = JSON.parse(firstLine.slice(0, instructions.index) + '}}').payload;
        source = header.source; sourceKnown = Object.hasOwn(header, 'source');
      } catch (e) {}
    }
    return { id, cwd, originator, source, sourceKnown };
  } catch (e) {}
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) {} } }
  return null;
}
function readContext(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
  const lines = raw.split('\n');
  let model = null;
  let context = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch (e) { continue; }
    const payload = o && o.payload;
    if (!model && o.type === 'turn_context' && payload && typeof payload.model === 'string') {
      model = payload.model;
      if (context) return { ...context, model };
    }
    if (context || !payload || payload.type !== 'token_count') continue;
    const info = payload.info;
    const tokens = info && info.last_token_usage && info.last_token_usage.total_tokens;
    const limit = info && info.model_context_window;
    // total_token_usage is deliberately not consulted: it is the lifetime sum, not current context.
    if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(limit) || limit <= 0) continue;
    context = { tokens, limit, pct: tokens / limit };
    model = (info && info.model) || model;
    if (model) return { ...context, model };
  }
  return context ? { ...context, model: null } : null;
}

// Return the cumulative token total carried by a valid token_count event. Unlike readContext(),
// this deliberately reads total_token_usage: here it is used as an odometer at two points in time,
// never as context occupancy.
function cumulativeTokenEvent(line) {
  let o;
  try { o = JSON.parse(line); } catch (e) { return null; }
  const p = o && o.payload;
  const total = p && p.type === 'token_count' && p.info &&
    p.info.total_token_usage && p.info.total_token_usage.total_tokens;
  const at = Date.parse(o && o.timestamp);
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(at)) return null;
  return { at, total };
}

// Rollouts are append-only and can be many MB: cache each file's readings and parse only appended
// bytes; a shrink or new inode starts over.
// shortcut: a same-inode rewrite that ends up larger is not detected; fine while rollouts stay append-only.
const odometers = new Map();
function odometerState(file, st) {
  let state = odometers.get(file);
  if (!state || state.ino !== st.ino || st.size < state.offset) state = { ino: st.ino, offset: 0, pending: Buffer.alloc(0), events: [] };
  odometers.delete(file);
  odometers.set(file, state);
  if (odometers.size > 2048) odometers.delete(odometers.keys().next().value);
  return state;
}
function ingest(state, chunk) {
  const data = state.pending.length ? Buffer.concat([state.pending, chunk]) : chunk;
  const cut = data.lastIndexOf(10);
  for (const line of data.subarray(0, cut + 1).toString('utf8').split('\n')) {
    if (!line.includes('token_count')) continue;
    const event = cumulativeTokenEvent(line);
    if (event) state.events.push(event);
  }
  state.pending = Buffer.from(data.subarray(cut + 1));
  state.offset += chunk.length;
}
// A final line without a trailing newline still counts.
function odometerEvents(state) {
  const last = state.pending.length && state.pending.includes('token_count') ? cumulativeTokenEvent(state.pending.toString('utf8')) : null;
  return last ? state.events.concat(last) : state.events;
}
// Read 1 MB per event-loop turn so a large backlog never blocks the server.
async function readOdometer(file) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
    const st = await handle.stat(), state = odometerState(file, st);
    while (st.size > state.offset) {
      const at = state.offset, chunk = Buffer.alloc(Math.min(1024 * 1024, st.size - at));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
      if (!bytesRead) break;
      // Another reader advanced this file while we waited; read on from where it stopped.
      if (state.offset === at) ingest(state, chunk.subarray(0, bytesRead));
    }
    return odometerEvents(state);
  } catch (e) { return null; } finally { if (handle) await handle.close().catch(() => {}); }
}

function windowTokens(events, startMs, endMs) {
  if (!events) return null;
  let before = 0, beforeAt = -Infinity;
  let throughEnd = null, throughEndAt = -Infinity;
  let sawInWindow = false;
  for (const event of events) {
    if (event.at > endMs) continue;
    // >= makes the later record win if two telemetry events share a timestamp.
    if (event.at >= throughEndAt) {
      throughEnd = event.total;
      throughEndAt = event.at;
    }
    if (event.at < startMs && event.at >= beforeAt) {
      before = event.total;
      beforeAt = event.at;
    } else if (event.at >= startMs) {
      sawInWindow = true;
    }
  }
  // A rollout whose telemetry all predates the window contributed nothing to this block;
  // returning null keeps a quiet block honest ("no Codex activity") instead of a zero tile.
  if (throughEnd === null || !sawInWindow) return null;
  return Math.max(0, throughEnd - before);
}

function dateDirParts(ms, utc) {
  const d = new Date(ms);
  const year = utc ? d.getUTCFullYear() : d.getFullYear();
  const month = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const day = utc ? d.getUTCDate() : d.getDate();
  return [String(year), String(month).padStart(2, '0'), String(day).padStart(2, '0')];
}

// Sum Codex's lifetime rollout odometers over one bounded interval. Session directories are named
// in local time, but include UTC date candidates too: this keeps fixtures and installations whose
// directory convention differs around midnight safe without walking the whole sessions tree.
async function blockUsage(startTime, endTime, opts) {
  const startMs = typeof startTime === 'number' ? startTime : Date.parse(startTime);
  const endMs = typeof endTime === 'number' ? endTime : Date.parse(endTime);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const root = (opts && opts.root) || sessionsRoot();
  const dirs = new Set();
  // Rollout files live in the dir of their SESSION START date, so a still-active session started
  // a day before the window would be missed by start/end dirs alone — include one extra lookback day.
  for (const ms of [startMs - 86400000, startMs, endMs]) {
    for (const utc of [false, true]) dirs.add(path.join(root, ...dateDirParts(ms, utc)));
  }
  let totalTokens = 0, telemetryCount = 0;
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch (e) { continue; }
    for (const name of files) {
      if (!/^rollout-.*\.jsonl$/.test(name)) continue;
      const tokens = windowTokens(await readOdometer(path.join(dir, name)), startMs, endMs);
      if (tokens === null) continue;
      telemetryCount++;
      totalTokens += tokens;
    }
  }
  if (!telemetryCount) return null;
  return {
    totalTokens,
    startTime,
    endTime,
    source: 'codex-rollouts',
  };
}

function userMessage(p) {
  if (p?.type === 'user_message' && typeof p.message === 'string') return p.message;
  if (p?.type !== 'item_completed' || p.item?.type !== 'UserMessage' || !Array.isArray(p.item.content)) return null;
  return p.item.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

function readInsights(file, cwd) {
  let raw;
  try {
    const size = fs.statSync(file).size;
    if (size > 8 * 1024 * 1024) return { prompts: [], touchedFiles: [] };
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) { return { prompts: [], touchedFiles: [] }; }
  const prompts = [], calls = new Map(), touched = new Set();
  for (const line of raw.split('\n')) {
    let o; try { o = JSON.parse(line); } catch (e) { continue; }
    const p = o && o.payload;
    const prompt = o.type === 'event_msg' ? userMessage(p) : null;
    if (prompt !== null) {
      const value = prompt.replace(/\s+/g, ' ').trim();
      if (value && prompts[prompts.length - 1] !== value) prompts.push(value);
    }
    if (o.type === 'response_item' && p && p.type === 'function_call' && p.call_id) calls.set(p.call_id, p);
    if (o.type !== 'response_item' || !p || p.type !== 'function_call_output' || !p.call_id || /error|failed/i.test(String(p.output || ''))) continue;
    const call = calls.get(p.call_id);
    if (!call || call.name !== 'apply_patch') continue;
    let args = {}; try { args = JSON.parse(call.arguments || '{}'); } catch (e) {}
    for (const match of String(args.patch || '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) {
      const file = match[1].trim();
      touched.add(path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd || '', file));
    }
  }
  return { prompts, touchedFiles: [...touched].slice(-100) };
}
// The correlation scan and /api/workers re-read every recent rollout every 2 s: headers are tens of
// KB, and insights and context read the whole file. Re-read one only when its size or mtime moves.
// Cached values are shared; callers must not mutate them.
const rolloutCache = new Map();
function cachedRead(kind, file, st, read) {
  const key = kind + '\0' + file, hit = rolloutCache.get(key);
  const fresh = hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs;
  const value = fresh ? hit.value : read();
  rolloutCache.delete(key);
  rolloutCache.set(key, fresh ? hit : { size: st.size, mtimeMs: st.mtimeMs, value });
  if (rolloutCache.size > 4096) rolloutCache.delete(rolloutCache.keys().next().value);
  return value;
}
let _cache = null, _cacheAt = 0;
function activeTasks(opts) {
  // The server polls /api/workers every ~2s (× open tabs); cache the no-arg result briefly so a
  // heavy ~/.codex/sessions dir isn't re-stat'd on every poll. Tests pass opts and bypass the cache.
  if (!opts && _cache && Date.now() - _cacheAt < 2500) return _cache;
  const freshMs = (opts && opts.freshMs) || 3 * 60 * 1000;
  const now = (opts && opts.now) || Date.now();
  const root = sessionsRoot();
  const map = clientMap();
  const out = [];
  try {
    for (const y of recentDirs(root, 2))
      for (const m of recentDirs(path.join(root, y), 2))
        for (const d of recentDirs(path.join(root, y, m), 2)) {
          const dd = path.join(root, y, m, d);
          let files = []; try { files = fs.readdirSync(dd); } catch (e) {}
          for (const f of files) {
            if (!f.endsWith('.jsonl')) continue;
            const fp = path.join(dd, f);
            let st; try { st = fs.statSync(fp); } catch (e) { continue; }
            const mt = st.mtimeMs;
            if (now - mt > freshMs) continue;      // not fresh -> not an active task
            const meta = cachedRead('meta', fp, st, () => readMeta(fp));
            if (!meta) continue;
            const cwd = meta.cwd || '';
            const insights = opts?.lightweight ? { prompts: [], touchedFiles: [] } : cachedRead('insights\0' + cwd, fp, st, () => readInsights(fp, cwd));
            out.push({
              id: String(meta.id || f).slice(0, 40),
              cwd,
              client: resolveClient(cwd, map),
              originator: String(meta.originator || '').slice(0, 40),
              lastActivity: Math.round(mt),
              rolloutPath: fp,
              isSubagent: !!meta.source?.subagent?.thread_spawn,
              rootSourceKnown: meta.sourceKnown !== false,
              prompts: insights.prompts,
              lastPrompt: insights.prompts[insights.prompts.length - 1] || '',
              touchedFiles: insights.touchedFiles,
              context: opts?.lightweight ? null : cachedRead('context', fp, st, () => readContext(fp)),
            });
          }
        }
  } catch (e) {}
  out.sort((a, b) => b.lastActivity - a.lastActivity);
  if (!opts) { _cache = out; _cacheAt = Date.now(); }
  return out;
}
module.exports = { readMeta, activeTasks, readInsights, userMessage, blockUsage };
