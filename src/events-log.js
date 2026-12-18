'use strict';
// Incremental reader for the append-only events.jsonl. Re-reading and re-parsing the whole file on
// every /api/events poll grew into a 100+ ms event-loop stall. Never trimmed here: reduceTasks numbers
// tasks by their order of creation per session, so compaction first needs a task-state checkpoint.
const fs = require('fs');

function parseLines(events, text) {
  for (const line of text.split('\n')) {
    try { events.push(JSON.parse(line)); } catch (_) {}
  }
}

function createEventsLog(file) {
  let state = null;

  function load() {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (_) { state = null; return null; }
    try {
      const st = fs.fstatSync(fd);
      if (!state || state.dev !== st.dev || state.ino !== st.ino || st.size < state.offset ||
          (st.size === state.offset && st.mtimeMs !== state.mtimeMs)) {
        state = { dev: st.dev, ino: st.ino, offset: 0, mtimeMs: 0, events: [], pending: Buffer.alloc(0) };
      }
      if (st.size > state.offset) {
        const fresh = Buffer.alloc(st.size - state.offset);
        const n = fs.readSync(fd, fresh, 0, fresh.length, state.offset);
        state.offset += n;
        const data = Buffer.concat([state.pending, fresh.subarray(0, n)]);
        const cut = data.lastIndexOf(10);
        parseLines(state.events, data.subarray(0, cut + 1).toString('utf8'));
        state.pending = Buffer.from(data.subarray(cut + 1));
      }
      state.mtimeMs = st.mtimeMs;
      return st;
    } catch (_) { state = null; return null; } finally { fs.closeSync(fd); }
  }

  // Same result as parsing the whole file: complete lines, plus a final unterminated line if it parses.
  // Event objects are shared between calls; callers must not mutate them.
  function read(since) {
    if (!load()) return [];
    const events = since ? state.events.filter(e => e != null && e.timestamp > since) : state.events.slice();
    if (state.pending.length) {
      try {
        const last = JSON.parse(state.pending.toString('utf8'));
        if (!since || (last != null && last.timestamp > since)) events.push(last);
      } catch (_) {}
    }
    return events;
  }

  return { read };
}

module.exports = { createEventsLog };
