// Private permission evidence. Hooks append independently of replaceable session state.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MAX_RECORD = 128 * 1024;
const MAX_BYTES = 256 * 1024;
const KEEP = 50;
const MAX_UNMATCHED = 20;
const evidencePath = file => file.replace(/\.json$/, '.tool-evidence.jsonl');
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const digest = input => crypto.createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
const RENDER_KEYS = { Bash: ['command'], Read: ['file_path'], Edit: ['file_path'], Write: ['file_path'], Grep: ['pattern', 'path'], Glob: ['pattern', 'path'], WebFetch: ['url'] };
function rendering(name, input) {
  if (name === 'Bash') return input.command || '';
  if (['Read', 'Edit', 'Write'].includes(name)) return input.file_path || '';
  if (['Grep', 'Glob'].includes(name)) return (input.pattern || '') + (input.path ? ' ' + input.path : '');
  return '';
}
function scan(raw) {
  const records = [], uses = new Map(), seen = new Set(), matched = new Set();
  let invalid = false, present = false, retiredBefore = 0;
  const retiredIds = new Set();
  for (const line of raw.split('\n').slice(0, -1)) {
    if (!line) continue;
    let r;
    try { r = JSON.parse(line); } catch (_) { invalid = true; continue; }
    records.push(r);
    if (r.seenPre) present = true;
    retiredBefore = Math.max(retiredBefore, Number(r.retiredBefore) || 0);
    if (r.retire) {
      for (const id of uses.keys()) retiredIds.add(id);
      retiredBefore = Math.max(retiredBefore, Number(r.ts) || 0);
      uses.clear(); seen.clear(); matched.clear(); invalid = false; continue;
    }
    if (r.checkpoint) { if (r.invalid) invalid = true; continue; }
    if (typeof r.tool_use_id !== 'string' || Buffer.byteLength(line) > MAX_RECORD) { invalid = true; continue; }
    if (r.matched) { matched.add(r.tool_use_id); uses.delete(r.tool_use_id); continue; }
    present = true;
    if (seen.has(r.tool_use_id)) { invalid = true; continue; }
    seen.add(r.tool_use_id);
    if (!matched.has(r.tool_use_id) && !['Agent', 'Task'].includes(r.tool_name)) uses.set(r.tool_use_id, r);
  }
  if (raw && !raw.endsWith('\n')) invalid = true;
  return { records, uses, invalid, present, retiredBefore, retiredIds: [...retiredIds] };
}
function compact(log) {
  if (fs.statSync(log).size <= MAX_BYTES) return;
  const state = scan(fs.readFileSync(log, 'utf8'));
  const required = new Set(state.uses.values());
  let tail = state.records.slice(-KEEP);
  // Completed history may be shortened further to enforce the byte budget.
  // Unresolved evidence is never discarded, even during overflow.
  const encode = () => {
    const retainedIds = new Set(tail.map(r => r.tool_use_id));
    // A completion may precede its PreToolUse append when hooks race. Retain
    // that match too, or a retained Pre would become a false pending call.
    const keepMatch = r => r.matched && retainedIds.has(r.tool_use_id);
    return JSON.stringify({ checkpoint: true, seenPre: state.present, invalid: state.invalid, retiredBefore: state.retiredBefore }) + '\n' +
      state.records.filter(r => required.has(r) || tail.includes(r) || keepMatch(r)).map(r => JSON.stringify(r) + '\n').join('');
  };
  let data = encode();
  while (Buffer.byteLength(data) > MAX_BYTES && tail.length) { tail.shift(); data = encode(); }
  const temp = log + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, data, { mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, log);
}
function appendEvidence(file, payload, ts = Date.now(), { nonblocking = false } = {}) {
  const event = payload.hook_event_name;
  const retire = ['UserPromptSubmit', 'Stop', 'SessionStart'].includes(event);
  if (!retire && !['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(event)) return;
  const id = payload.tool_use_id;
  if (!retire && (typeof id !== 'string' || !id || id.length > 200)) return;
  let record = retire ? { retire: event, ts } : { tool_use_id: id, ts, matched: event !== 'PreToolUse' };
  if (!retire && !record.matched) {
    const input = payload.tool_input, name = payload.tool_name;
    const allowed = require('./prompt-reader').INPUT_KEYS;
    if (['Agent', 'Task'].includes(name)) record.tool_name = name;
    else if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(RENDER_KEYS, name) ||
        !allowed?.[name] || Object.keys(input).some(key => !allowed[name].includes(key))) {
      record.invalid = true;
      // Unsupported tools remain invalid for tool-bound permission approvals.
      // Retain only identity (never raw input) for screen menus and opt-in questions.
      if (typeof name === 'string' && name.length > 0 && name.length <= 200 &&
          input && typeof input === 'object' && !Array.isArray(input)) {
        record.screenIdentity = { name, inputHash: digest(input) };
      }
    }
    else {
      const minimal = {};
      for (const key of RENDER_KEYS[name]) if (typeof input[key] === 'string') minimal[key] = input[key];
      Object.assign(record, { tool_name: name, input: minimal, inputHash: digest(input) });
    }
  }
  let line = JSON.stringify(record) + '\n';
  if (Buffer.byteLength(line) > MAX_RECORD) line = JSON.stringify({ tool_use_id: id, ts, matched: false, invalid: true }) + '\n';
  const log = evidencePath(file);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  // Serialize appends with atomic replacement so compaction cannot lose a writer.
  const release = require('./session-completions').lockSession(log, nonblocking ? 0 : 2000);
  if (!release) {
    if (!nonblocking) fs.writeFileSync(log + '.uncertain', '', { mode: 0o600 });
    return false;
  }
  try {
    const fd = fs.openSync(log, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
    try { fs.fchmodSync(fd, 0o600); if (fs.writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('short tool evidence append'); }
    finally { fs.closeSync(fd); }
    if (retire) { try { fs.unlinkSync(log + '.uncertain'); } catch (_) {} }
    compact(log);
  } finally { release(); }
  return true;
}
function transcriptMatches(transcriptPath) {
  const ids = new Set();
  const transcript = require('./transcript');
  if (!transcript.isAllowed(transcriptPath)) return ids;
  try {
    const { raw } = transcript.readBounded(fs.realpathSync(transcriptPath), 4 * 1024 * 1024);
    for (const line of raw.split('\n')) {
      if (!line.includes('tool_result')) continue;
      let ev; try { ev = JSON.parse(line); } catch (_) { continue; }
      if (ev.type !== 'user' || !Array.isArray(ev.message?.content)) continue;
      for (const block of ev.message.content) if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') ids.add(block.tool_use_id);
    }
  } catch (_) {}
  return ids;
}
function readEvidence(file, transcriptPath) {
  if (!file) return { present: false, pending: null, version: 'absent' };
  const log = evidencePath(file);
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    const raw = fs.readFileSync(fd, 'utf8'), stat = fs.fstatSync(fd);
    const state = scan(raw);
    const uncertain = fs.existsSync(log + '.uncertain');
    const out = { present: state.present || state.invalid || uncertain, pending: null, retiredBefore: state.retiredBefore, retiredIds: state.retiredIds, version: `${stat.ino}:${stat.mtimeMs}:${stat.size}:${uncertain ? 'uncertain' : 'certain'}` };
    const matches = transcriptMatches(transcriptPath);
    const completed = [...state.uses.keys()].filter(id => matches.has(id));
    if (completed.length) {
      // Persist transcript-only completions before they leave the bounded tail.
      // Reads never wait for a writer or poison the turn on lock contention.
      let persisted = true;
      for (const id of completed) {
        if (!appendEvidence(file, { hook_event_name: 'PostToolUse', tool_use_id: id }, Date.now(), { nonblocking: true })) persisted = false;
        state.uses.delete(id);
      }
      // Refresh after successful persistence to include concurrent hook appends.
      // Otherwise the transcript matches still apply to this read in memory.
      // A busy-lock in-memory match can become unmatched again once the tail
      // moves; the extra outstanding candidate then fails closed.
      if (persisted) return readEvidence(file, transcriptPath);
    }
    const unmatched = [...state.uses.values()];
    if (state.invalid || uncertain || unmatched.length > MAX_UNMATCHED || unmatched.length !== 1) return out;
    const r = unmatched[0];
    if (r.invalid && typeof r.screenIdentity?.name === 'string' &&
        /^[a-f0-9]{64}$/.test(r.screenIdentity.inputHash || '')) {
      Object.defineProperty(out, 'screenPending', { value: {
        id: r.tool_use_id, name: r.screenIdentity.name, inputHash: r.screenIdentity.inputHash,
      } });
    }
    if (r.invalid || !r.input || !r.tool_name || !/^[a-f0-9]{64}$/.test(r.inputHash || '')) return out;
    out.pending = { id: r.tool_use_id, name: r.tool_name, input: r.input, inputHash: r.inputHash, command: rendering(r.tool_name, r.input) };
    return out;
  } catch (error) {
    const uncertain = fs.existsSync(log + '.uncertain');
    return { present: error.code !== 'ENOENT' || uncertain, pending: null,
      version: (error.code === 'ENOENT' ? 'absent' : 'unreadable') + (uncertain ? ':uncertain' : '') };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
module.exports = { appendEvidence, readEvidence, evidencePath };
