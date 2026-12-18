// Durable completion transport. Hooks only append; the observer owns rotation.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const MAX_LINE = 3500;
const MAX_LINES = 200;
const LOCK_EXPIRY = 30000;
const EXPIRY = 48 * 3600000;
const logPath = file => file.replace(/\.json$/, '.completions.jsonl');
const promptsPath = file => file.replace(/\.json$/, '.prompts.jsonl');

function lockSession(file, waitMs = 2000) {
  const lock = file + '.lock';
  const deadline = performance.now() + waitMs;
  let retryUnlinked = false;
  let retriedUnlinked = false;
  do {
    retryUnlinked = false;
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      const identity = fs.fstatSync(fd);
      try { fs.writeFileSync(fd, String(process.pid)); }
      catch (error) { fs.closeSync(fd); fs.unlinkSync(lock); throw error; }
      fs.closeSync(fd);
      return () => {
        try {
          const current = fs.statSync(lock);
          if (current.ino === identity.ino && current.dev === identity.dev) fs.unlinkSync(lock);
        } catch (_) {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 5000) {
          const pid = Number(fs.readFileSync(lock, 'utf8'));
          let alive = Number.isSafeInteger(pid) && pid > 0;
          if (alive) {
            try { process.kill(pid, 0); } catch (e) { alive = e.code !== 'ESRCH'; }
          }
          const current = fs.statSync(lock);
          if ((!alive || Date.now() - stat.mtimeMs > LOCK_EXPIRY) && current.ino === stat.ino && current.dev === stat.dev) {
            fs.unlinkSync(lock);
            retryUnlinked = true;
          }
        }
      } catch (_) {}
      // Even a zero-wait caller gets one immediate attempt after stale removal.
      if (retryUnlinked && !retriedUnlinked) { retriedUnlinked = true; continue; }
      retryUnlinked = false;
      if (performance.now() >= deadline) break;
      Atomics.wait(sleeper, 0, 0, 10);
    }
  } while (retryUnlinked || performance.now() < deadline);
  return null;
}


function encode(record) {
  if (typeof record.id !== 'string' || record.id.length > 200 || !Number.isFinite(record.at)) throw new TypeError('invalid completion');
  const lifecycle = record.type === 'started' || record.type === 'ended';
  const value = { id: record.id, at: record.at, ...(lifecycle
    ? { type: record.type, ...(record.checkpoint ? { checkpoint: true } : {}) }
    : { ...(record.checkpoint ? { checkpoint: true } : {}), lastAssistant: record.lastAssistant == null ? null : String(record.lastAssistant).slice(0, 1500) }) };
  let line = JSON.stringify(value) + '\n';
  while (Buffer.byteLength(line) > MAX_LINE) {
    value.lastAssistant = value.lastAssistant.slice(0, -1);
    line = JSON.stringify(value) + '\n';
  }
  return line;
}

function appendCompletion(file, record) {
  appendRecord(logPath(file), record);
}

function appendPrompt(file, record) {
  appendRecord(promptsPath(file), record);
}

function appendRecord(log, record) {
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const lease = log + '.writer-' + process.pid + '-' + process.hrtime.bigint();
  fs.writeFileSync(lease, '', { flag: 'wx', mode: 0o600 });
  let fd;
  try {
    fd = fs.openSync(log, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
    const line = encode(record);
    // One syscall, including newline. Never retry a short write as a second fragment.
    if (fs.writeSync(fd, line) !== Buffer.byteLength(line)) throw new Error('short completion append');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.unlinkSync(lease);
  }
}

function lastPrompt(file) {
  const log = promptsPath(file);
  const current = lastRecord(log, true);
  if (current && !current.checkpoint) return current;
  // Expiry can retire a writer that arrived after the age check. A completed
  // marker on that inode remains turn evidence even if its state write failed.
  for (const retired of filesFor(log).reverse()) {
    if (retired === log) continue;
    const record = lastRecord(retired, true);
    if (record) return record;
  }
  return current;
}

function lastRecord(log, preferLive = false) {
  // Bounded tail read, independent of session JSON and submission counters.
  // Two maximum-size records leave room for a complete line after a torn append.
  let fd;
  try {
    fd = fs.openSync(log, 'r');
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, MAX_LINE * 2));
    fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    const lines = bytes.toString('utf8').split('\n').slice(0, -1);
    let checkpoint;
    for (const raw of lines.reverse()) {
      try {
        const record = JSON.parse(raw.slice(Math.max(0, raw.lastIndexOf('{"id":'))));
        if (typeof record?.id === 'string' && Number.isFinite(record.at)) {
          if (!preferLive || !record.checkpoint) return record;
          checkpoint ||= record;
        }
      } catch (_) {}
    }
    return checkpoint || null;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return null;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

function cleanupOld(dir, now = Date.now(), activeFile) {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs <= EXPIRY || file === activeFile) continue;
      if (name.endsWith('.lock') || name.endsWith('.tmp')) {
        const pid = name.endsWith('.lock') ? Number(fs.readFileSync(file, 'utf8')) : Number(name.match(/\.(\d+)\.tmp$/)?.[1]);
        // Unknown temp owners are left alone; our temp names always contain a PID.
        if (!Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) continue;
        const current = fs.statSync(file);
        if (current.ino === stat.ino && current.dev === stat.dev) fs.unlinkSync(file);
      } else if (/^[A-Za-z0-9_-]+\.json$/.test(name)) {
        if (pidAlive(Number(readLock(file)))) continue;
        const logs = [logPath(file), promptsPath(file)];
        const evidence = require('./hook-evidence').evidencePath(file);
        if (fs.existsSync(evidence + '.lock') || (fs.existsSync(evidence) && now - fs.statSync(evidence).mtimeMs <= EXPIRY)) continue;
        if (logs.some(log => writersActive(log) || filesFor(log).some(p => now - fs.statSync(p).mtimeMs <= EXPIRY))) continue;
        fs.unlinkSync(file);
        for (const item of [evidence, evidence + '.uncertain']) { try { fs.unlinkSync(item); } catch (_) {} }
      }
    } catch (_) {}
  }
  for (const name of names.filter(n => /^[A-Za-z0-9_-]+\.tool-evidence\.jsonl$/.test(n))) {
    const log = path.join(dir, name), file = log.replace(/\.tool-evidence\.jsonl$/, '.json');
    try {
      if (file !== activeFile && !fs.existsSync(file) && !fs.existsSync(log + '.lock') && now - fs.statSync(log).mtimeMs > EXPIRY) {
        fs.unlinkSync(log);
        try { fs.unlinkSync(log + '.uncertain'); } catch (_) {}
      }
    } catch (_) {}
  }
  // Orphan logs are included, even if the session JSON was pruned on an earlier
  // start. Rename first; then check leases so an open pre-rename writer survives.
  const logs = new Set(names.filter(n => /^[A-Za-z0-9_-]+\.(completions|prompts)\.jsonl(?:\.retired-.*)?$/.test(n))
    .map(n => path.join(dir, n.split('.retired-')[0])));
  for (const log of logs) {
    const file = log.replace(/\.(completions|prompts)\.jsonl$/, '.json');
    try {
      if (fs.existsSync(file) || writersActive(log)) continue;
      const files = filesFor(log);
      if (files.some(p => now - fs.statSync(p).mtimeMs <= EXPIRY)) continue;
      if (fs.existsSync(log)) fs.renameSync(log, log + '.retired-expired-' + crypto.randomUUID());
      if (!writersActive(log)) for (const retired of filesFor(log)) {
        // A writer may have finished between the age check and rename, leaving
        // no lease. Its fresh mtime is still evidence that this inode must live.
        if (retired !== log && now - fs.statSync(retired).mtimeMs > EXPIRY) fs.unlinkSync(retired);
      }
    } catch (_) {}
  }
}

function readLock(file) {
  try { return fs.readFileSync(file + '.lock', 'utf8'); } catch (_) { return null; }
}

function migrateCompletions(file, session) {
  // Stable IDs make a retry after a crash (or a stale JSON write) idempotent.
  if (session.completionLog) return;
  for (const c of session.completions || []) {
    appendCompletion(file, { id: legacyId(c), at: c.at, lastAssistant: c.lastAssistant });
  }
}
const legacyId = c => 'legacy-' + (c.completionSeq ?? c.n) + '-' + c.at;

// One snapshot per observer sweep. New writers cannot open an already-retired
// pathname; generations renamed AFTER this snapshot must wait for the next sweep.
function listSessions(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') names = []; else throw e; }
  const listing = { names: new Set(names), logs: new Map(), stats: new Map() };
  for (const name of names) addToListing(listing, path.join(dir, name));
  return listing;
}

function addToListing(listing, file) {
  if (!listing) return;
  const name = path.basename(file);
  listing.names.add(name);
  const match = name.match(/^(.*\.(?:completions|prompts)\.jsonl)(.*)$/);
  if (!match) return;
  const log = path.join(path.dirname(file), match[1]);
  if (!listing.logs.has(log)) listing.logs.set(log, { files: new Set(), writers: new Set() });
  const group = listing.logs.get(log);
  if (!match[2] || match[2].startsWith('.retired-')) group.files.add(file);
  else if (match[2].startsWith('.writer-')) group.writers.add(file);
}

function removeFromListing(listing, file) {
  if (!listing) return;
  listing.names.delete(path.basename(file));
  listing.stats.delete(file);
  const log = path.join(path.dirname(file), path.basename(file).split('.retired-')[0]);
  listing.logs.get(log)?.files.delete(file);
}

function logStat(file, listing) {
  if (listing?.stats.has(file)) return listing.stats.get(file);
  const stat = fs.statSync(file);
  listing?.stats.set(file, stat);
  return stat;
}
const signature = stat => [stat.dev, stat.ino, stat.birthtimeMs, stat.size, stat.mtimeMs].join(':');

function writersActive(log, listing) {
  let names;
  const dir = path.dirname(log), prefix = path.basename(log) + '.writer-';
  try { names = listing ? [...(listing.logs.get(log)?.writers || [])].map(p => path.basename(p)) : fs.readdirSync(dir).filter(n => n.startsWith(prefix)); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  let active = false;
  for (const name of names) {
    const pid = Number(name.slice(prefix.length).split('-')[0]);
    try { process.kill(pid, 0); active = true; }
    catch (e) {
      if (e.code !== 'ESRCH') active = true;
      else { try { fs.unlinkSync(path.join(dir, name)); } catch (_) {} }
    }
  }
  return active;
}

function filesFor(log, listing) {
  if (listing) return [...(listing.logs.get(log)?.files || [])].filter(p => p !== log).sort().concat(listing.names.has(path.basename(log)) ? [log] : []);
  const dir = path.dirname(log), base = path.basename(log);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter(n => n.startsWith(base + '.retired-')).sort().map(n => path.join(dir, n))
    .concat(names.includes(base) ? [log] : []);
}

function readCompletions(file, cursor = {}, listing) {
  const log = logPath(file), files = filesFor(log, listing);
  const next = { ...cursor, offsets: { ...cursor.offsets }, sizes: { ...cursor.sizes },
    mtimes: { ...cursor.mtimes }, ids: { ...cursor.ids } };
  next.idSeq ||= 0;
  next.seq ||= 0;
  const records = [], retire = [];
  let tailFloor = Infinity;
  // Check BEFORE reading retired inodes: no pre-rename writer can appear after
  // this check. A new writer registers before opening the current pathname.
  const safeToRetire = !writersActive(log, listing);
  const present = new Set();
  let gap = false;
  for (const name of files) {
    const fd = fs.openSync(name, 'r');
    try {
      // Birth time distinguishes a newly allocated file if the filesystem reuses an inode.
      const stat = fs.fstatSync(fd), inode = stat.dev + ':' + stat.ino + ':' + stat.birthtimeMs;
      listing?.stats.set(name, stat);
      present.add(inode);
      // Upgrade boolean ID maps by rereading retained logs once. IDs are ordered
      // by observation, so a late retired append stays newer than the copied tail.
      let offset = cursor.idSeq !== undefined ? (next.offsets[inode] || 0) : 0;
      if (stat.size < (next.sizes[inode] ?? offset)) { offset = 0; gap = true; }
      const unchanged = cursor.idSeq !== undefined && next.sizes[inode] === stat.size && next.mtimes[inode] === stat.mtimeMs;
      next.sizes[inode] = stat.size;
      next.mtimes[inode] = stat.mtimeMs;
      const bytes = Buffer.alloc(unchanged ? 0 : stat.size - offset);
      if (bytes.length) fs.readSync(fd, bytes, 0, bytes.length, offset);
      let start = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
        let line = bytes.subarray(start, end).toString('utf8');
        start = end + 1;
        // A crashed short write may be followed by the next atomic append.
        // Our encoder always starts with {"id":; escaped assistant text cannot
        // contain that literal delimiter. Salvage the complete trailing record.
        line = line.slice(Math.max(0, line.lastIndexOf('{"id":')));
        let c;
        try { c = JSON.parse(line); } catch (_) { continue; }
        if (!c || typeof c.id !== 'string' || !Number.isFinite(c.at)) continue;
        const seen = Object.hasOwn(next.ids, c.id);
        if (!seen || next.ids[c.id] === true) next.ids[c.id] = ++next.idSeq;
        if (name === log && cursor.current !== inode && c.type !== 'started' && c.type !== 'ended') {
          tailFloor = Math.min(tailFloor, next.ids[c.id]);
        }
        if (seen) continue;
        if (c.type === 'started' || c.type === 'ended') {
          // Tail copies seed a fresh cursor but cannot override a newer append
          // that created the current pathname while compaction was copying.
          if (!c.checkpoint || !next.lifecycle) next.lifecycle = c;
          continue;
        }
        records.push({ ...c, seq: ++next.seq });
      }
      // Leave an incomplete trailing line for a later append, without throwing.
      next.offsets[inode] = offset + start;
      if (name !== log && safeToRetire) retire.push(name);
      if (name === log) {
        if (cursor.current && cursor.current !== inode && !present.has(cursor.current)) gap = true;
        next.current = inode;
      }
    } finally { fs.closeSync(fd); }
  }
  if (!files.length && cursor.current) gap = true;
  // Inode offsets only live as long as their files.
  for (const inode of Object.keys(next.offsets)) if (!present.has(inode)) {
    delete next.offsets[inode];
    delete next.sizes[inode];
    delete next.mtimes[inode];
  }
  if (!files.includes(log)) delete next.current;
  // Advance the ID retention floor only after rotation, keeping the copied tail
  // AND every newer observation (including late writes to a retired inode).
  // A rename-only crash has no tail to copy: retain the latest 100 observed IDs.
  if ((cursor.current && cursor.current !== next.current) || (!cursor.current && files.some(name => name !== log))) {
    if (!Number.isFinite(tailFloor)) {
      const orders = Object.values(next.ids).filter(n => typeof n === 'number').sort((a, b) => a - b);
      tailFloor = orders[Math.max(0, orders.length - 100)] ?? 0;
    }
    next.idFloor = Math.max(next.idFloor || 0, tailFloor);
  }
  if (safeToRetire && (next.idFloor || cursor.idSeq === undefined)) {
    for (const [id, order] of Object.entries(next.ids)) {
      if (id !== next.lifecycle?.id && (order === true || order < (next.idFloor || 0))) delete next.ids[id];
    }
  }
  return { cursor: next, records, gap, retire };
}

function compactPrompts(file, listing, cache) {
  const log = promptsPath(file);
  const files = filesFor(log, listing);
  // A writer on a retired inode must close before we preserve its last prompt.
  // Current non-checkpoint prompts always supersede copies from older inodes.
  if (files.some(p => p !== log) && !writersActive(log, listing)) {
    for (const retired of files.filter(p => p !== log)) {
      const last = lastRecord(retired, true);
      const current = lastRecord(log, true);
      if (last && (!current || (current.checkpoint && current.id !== last.id))) {
        appendPrompt(file, { ...last, checkpoint: true });
        addToListing(listing, log);
        listing?.stats.delete(log);
        cache?.delete(log);
      }
      fs.unlinkSync(retired);
      removeFromListing(listing, retired);
    }
  }
  let stat;
  try { stat = logStat(log, listing); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const key = signature(stat);
  if (cache?.get(log) === key) return;
  const bytes = fs.readFileSync(log, 'utf8');
  if (bytes.split('\n').length - 1 <= MAX_LINES) { cache?.set(log, key); return; }
  if (filesFor(log, listing).length > 1) return;
  const release = lockSession(file, 0);
  if (!release) return;
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    const retired = log + '.retired-' + Date.now() + '-' + crypto.randomUUID();
    fs.renameSync(log, retired);
    removeFromListing(listing, log);
    addToListing(listing, retired);
    // Keep the latest prompt plus nine preceding records. Publish the entire
    // checkpoint tail atomically, without overwriting a concurrent submission.
    const entries = fs.readFileSync(retired, 'utf8').split('\n').slice(0, -1).flatMap(line => {
      try {
        const c = JSON.parse(line);
        return typeof c?.id === 'string' && c.id.length <= 200 && Number.isFinite(c.at) ? [c] : [];
      } catch (_) { return []; }
    });
    const live = entries.filter(c => !c.checkpoint);
    const tail = (live.length ? live : entries).slice(-10);
    fs.writeFileSync(tmp, tail.map(c => encode({ ...c, checkpoint: true })).join(''), { mode: 0o600 });
    try { fs.linkSync(tmp, log); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    addToListing(listing, log);
    // Retired prompts remain available to Stop until the next sweep. lastPrompt
    // consults them when the current file contains only checkpoint copies.
  } finally {
    try { fs.rmSync(tmp, { force: true }); } finally { release(); }
  }
}

function compactCompletions(file, listing, cache) {
  compactPrompts(file, listing, cache);
  const log = logPath(file);
  let stat;
  try { stat = logStat(log, listing); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const key = signature(stat);
  if (cache?.get(log) === key) return;
  let bytes;
  try { bytes = fs.readFileSync(log, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (bytes.split('\n').length - 1 <= MAX_LINES) { cache?.set(log, key); return; }
  if (filesFor(log, listing).length > 1) return;
  const release = lockSession(file, 0);
  if (!release) return;
  try {
    const retired = log + '.retired-' + Date.now() + '-' + crypto.randomUUID();
    fs.renameSync(log, retired);
    removeFromListing(listing, log);
    addToListing(listing, retired);
    // Never rename OVER the new pathname: a timed-out hook may already have
    // created it. Tail copies use O_APPEND and stable IDs just like hooks.
    const entries = fs.readFileSync(retired, 'utf8').split('\n').slice(0, -1).flatMap(line => {
      try {
        const c = JSON.parse(line);
        return typeof c?.id === 'string' && c.id.length <= 200 && Number.isFinite(c.at) ? [c] : [];
      } catch (_) { return []; }
    });
    const tail = entries.slice(-100).filter(c => c.type !== 'started' && c.type !== 'ended');
    // Retain the last lifecycle even after hundreds of completions. Mark its
    // copy as a checkpoint, preserving its ID for normal observer deduplication.
    const isLifecycle = c => c.type === 'started' || c.type === 'ended';
    const lifecycle = entries.findLast(c => isLifecycle(c) && !c.checkpoint) || entries.findLast(isLifecycle);
    if (lifecycle) tail.unshift(lifecycle);
    const fd = fs.openSync(log, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY, 0o600);
    try {
      for (const c of tail) {
        fs.writeSync(fd, encode(c.type === 'started' || c.type === 'ended' ? { ...c, checkpoint: true } : c));
      }
    } finally { fs.closeSync(fd); }
    addToListing(listing, log);
    // The next committed observer sweep drains and unlinks the retired inode.
    // A hook paused with that inode open can still append safely meanwhile.
  } finally { release(); }
}

function pruneCompletions(dir, now = Date.now(), listing = listSessions(dir)) {
  const names = [...listing.names];
  const ids = new Set(names.map(n => n.match(/^([A-Za-z0-9_-]+)\.completions\.jsonl/)).filter(Boolean).map(m => m[1]));
  for (const id of ids) {
    const file = path.join(dir, id + '.json'), log = logPath(file);
    const files = filesFor(log, listing);
    let latest = 0;
    for (const name of [file, ...files]) { try { latest = Math.max(latest, logStat(name, listing).mtimeMs); } catch (_) {} }
    if (now - latest <= EXPIRY || writersActive(log, listing)) continue;
    const release = lockSession(file, 0);
    if (!release) continue;
    try {
      // Expiry uses the same retirement rule as compaction. A writer can
      // register after our age/lease check, so never unlink the current inode.
      // The next committed sweep drains it after any late writers have closed.
      if (fs.existsSync(log)) fs.renameSync(log, log + '.retired-expired-' + crypto.randomUUID());
    } finally { release(); }
  }
}
// The server saw the chat's screen without the prompt raised at `askedAt`; `screen` is its screenState. An idle
// screen wins over the counts: after a No, Claude ends the turn without a Stop. A running screen after a finished
// turn is a Stop still being drawn or a turn not counted yet, so the next look decides. `promptCount` was read
// before the look: a turn started since makes it an old screen.
function endPrompt(file, askedAt, screen, promptCount) {
  const release = lockSession(file, 0);
  if (!release) return;
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s.state !== 'needs_you' || s.needsYou?.at !== askedAt || s.promptCount !== promptCount) return;
    const finished = s.promptCount > 0 && s.finishedPromptCount >= s.promptCount;
    if (finished && screen === 'running') return;
    s.state = finished || screen === 'idle' ? 'idle' : 'running';
    s.needsYou = null;
    fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { release(); }
}

module.exports = { endPrompt, listSessions, addToListing, removeFromListing, lockSession, appendCompletion, appendPrompt, lastPrompt, cleanupOld, promptsPath, migrateCompletions, readCompletions, compactCompletions, pruneCompletions, logPath, legacyId };
