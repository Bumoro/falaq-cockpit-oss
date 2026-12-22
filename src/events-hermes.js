'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promptId, projectedOptions } = require('./prompt-reader');
const completions = require('./session-completions');

const TYPES = Object.freeze([
  'chat.needs_you', 'chat.cleared', 'chat.finished', 'chat.ended', 'chat.prompt_undelivered', 'local.waiting',
  'approval.pending', 'approval.decided', 'peer.offline', 'peer.online',
  'queue.delivered', 'queue.failed',
]);
const DEFAULT_NOTIFY = Object.freeze({
  chats: 'hermes', needsYou: 'all',
  quietHours: { tz: 'Asia/Kuwait', from: '00:30', to: '08:00' }, maxPerHour: 20, urgentPerHour: 20, mode: 'local',
});
const text = (value, max = 1500) => typeof value === 'string' ? value.slice(0, max) : '';
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const digestEntry = entry => typeof entry.data?.output === 'string'
  ? { ...entry, data: { ...entry.data, output: text(entry.data.output, 200) } } : entry;
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function atomicJSON(file, data) {
  atomicText(file, JSON.stringify(data));
}
function atomicText(file, serialized) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, serialized, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}
function validateNotify(notify = {}) {
  if (!notify || typeof notify !== 'object' || Array.isArray(notify)
      || Object.keys(notify).some(key => !Object.hasOwn(DEFAULT_NOTIFY, key))) throw new TypeError('invalid notification policy');
  const config = { ...DEFAULT_NOTIFY, ...notify };
  if (!['hermes', 'all', 'none'].includes(config.chats) || !['hermes', 'all', 'none'].includes(config.needsYou)
      || !['local', 'peer-source'].includes(config.mode)
      || !Number.isSafeInteger(config.maxPerHour) || config.maxPerHour < 0
      || !Number.isSafeInteger(config.urgentPerHour) || config.urgentPerHour < 1) throw new TypeError('invalid notification policy');
  const q = config.quietHours;
  if (q !== null) {
    if (!q || typeof q !== 'object' || Array.isArray(q) || Object.keys(q).some(key => !['tz', 'from', 'to'].includes(key))
        || typeof q.tz !== 'string' || !q.tz || typeof q.from !== 'string' || typeof q.to !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(q.from)
        || !/^([01]\d|2[0-3]):[0-5]\d$/.test(q.to)) throw new TypeError('invalid quiet hours');
    try { new Intl.DateTimeFormat('en', { timeZone: q.tz }); } catch (_) { throw new TypeError('invalid quiet hours'); }
  }
  return config;
}
function hermesOwned(chatEntry) {
  return Object.hasOwn(chatEntry, 'createdBy')
    ? chatEntry.createdBy?.scope === 'hermes'
    : (chatEntry.name || '').startsWith('ck-h-');
}
function shortLabel(value) {
  if (typeof value !== 'string') return '';
  let end = value.length;
  for (const delimiter of ['`', '/', '~', '\\', '\n', '"']) {
    const at = value.indexOf(delimiter);
    if (at >= 0) end = Math.min(end, at);
  }
  const label = value.slice(0, end).trim();
  return end < value.length || label.length >= 80 ? label.slice(0, 79) + '…' : label;
}
function pendingMetadata(input = {}) {
  const raw = input?.message;
  const message = typeof raw === 'string' && raw.length <= 160
    && (/^Claude (Code )?needs your (permission to use [\w.:-]+|approval for the plan)$/.test(raw)
      || /^(?:Claude (?:Code )?(?:is )?)?waiting for your input[.!]?$/i.test(raw)) ? raw : '';
  const tool = typeof input?.tool === 'string' && /^[\w.:-]{1,100}$/.test(input.tool) ? input.tool
    : message.match(/^Claude (?:Code )?needs your permission to use ([\w.:-]+)$/)?.[1];
  return { ...(message ? { message } : {}), ...(tool ? { tool } : {}) };
}
function reclipStored(type, input = {}, host) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const data = selectedData(type, input, true, host);
  if (type === 'chat.needs_you') {
    data.pending.promptId = /^[a-f0-9]{16}$/.test(input.pending?.promptId) ? input.pending.promptId : null;
    data.pending.kind = ['permission', 'plan', 'question', 'attention'].includes(input.pending?.kind) ? input.pending.kind : 'attention';
  }
  return data;
}
function selectedData(type, input = {}, stored = false, host = 'local') {
  if (!input || typeof input !== 'object') input = {};
  const title = text(input.title, 300);
  switch (type) {
    case 'chat.needs_you': return { title, pending: {
      promptId: stored ? null : promptId(input.pending, { scope: 'hermes' }),
      kind: input.pending?.toolUse?.name === 'ExitPlanMode' ? 'plan' : input.notificationType === 'permission_prompt' ? 'permission' : input.notificationType === 'elicitation_dialog' ? 'question' : 'attention',
      ...pendingMetadata({ message: stored ? input.pending?.message : input.message, tool: stored ? input.pending?.tool : input.pending?.toolUse?.name }),
      options: (input.pending?.provider === 'claude' && !stored ? projectedOptions(input.pending?.options)
        : (Array.isArray(input.pending?.options) ? input.pending.options : [])).slice(0, 30)
        .map(option => ({ key: text(option?.key, 40), label: shortLabel(option?.label), ...(option?.persistent === true ? { persistent: true } : {}) })),
    } };
    case 'chat.finished': return { title, output: text(input.output), ...(count(input.missed) ? { missed: input.missed } : {}), ...(input.gap ? { gap: true } : {}) };
    case 'chat.cleared': case 'chat.ended': case 'chat.prompt_undelivered': return { title };
    case 'local.waiting': {
      const n = count(input.count);
      return { count: n, message: `${n} Claude session${n === 1 ? '' : 's'} on ${text(host, 200)} ${n === 1 ? 'is' : 'are'} waiting at the screen` };
    }
    case 'approval.pending': return { id: text(input.id, 200), prompt: text(typeof input.prompt === 'string' ? input.prompt.split('\n', 1)[0].split('\r', 1)[0] : '', 200), ...(typeof input.url === 'string' && input.url ? { url: text(input.url, 2000) } : {}) };
    case 'approval.decided': return { id: text(input.id, 200), decision: text(input.decision, 100) };
    case 'peer.offline': case 'peer.online': return { peer: text(input.peer, 200), ...(input.gap === true ? { gap: true } : {}),
      ...(['offline', 'auth_error', 'version_mismatch', 'disabled'].includes(input.reason) ? { reason: input.reason } : {}) };
    case 'queue.delivered': case 'queue.failed': return {
      id: text(input.id, 200), title, ...(input.reason === undefined ? {} : { reason: text(input.reason) }),
    };
    default: throw new TypeError('unsupported Hermes event type');
  }
}

// Single synchronous writer per STATE_DIR. The transaction journal lets a process interrupted
// between log append and state replacement recover episode/cursor/rate state without replay.
class HermesEvents {
  constructor({ stateDir, host = 'local', now = Date.now, policy, config, hideOperatorPrompts = true, peerOrigins = {}, onSourceEvent, maxBytes = 5 * 1024 * 1024, maxBuffer = 500, flushWindowMs = 3600000 } = {}) {
    this.onSourceEvent = onSourceEvent;
    if (!stateDir || typeof host !== 'string' || !host || typeof now !== 'function') throw new TypeError('invalid event configuration');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('invalid rotation size');
    this.stateDir = stateDir;
    this.host = host;
    this.now = now;
    this.policy = policy;
    this.config = config;
    this.hideOperatorPrompts = hideOperatorPrompts;
    this.peerOrigins = peerOrigins;
    this.maxBytes = maxBytes;
    if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1 || !Number.isSafeInteger(flushWindowMs) || flushWindowMs < 1) throw new TypeError('invalid buffer settings');
    this.maxBuffer = maxBuffer;
    this.flushWindowMs = flushWindowMs;
    this.file = path.join(stateDir, 'events-hermes.jsonl');
    this.stateFile = path.join(stateDir, 'events-hermes-state.json');
    this.journalFile = path.join(stateDir, 'events-hermes-journal.json');
    fs.mkdirSync(stateDir, { recursive: true });
    this.state = readJSON(this.stateFile, { seq: 0, episodes: {}, undelivered: {}, buffer: [], sent: [] });
    this._repairTail();
    const journal = readJSON(this.journalFile, null);
    if (journal) {
      const last = this._records().at(-1)?.seq || 0;
      for (const record of journal.records) if (record.seq > last) this._append(record);
      atomicJSON(this.stateFile, journal.state);
      fs.unlinkSync(this.journalFile);
      this.state = journal.state;
    }
    this.state.epoch ||= crypto.randomUUID();
    this.state.urgentSent ||= {};
    this.state.peerCursors ||= {};
    this.state.overflow ||= 0;
    this.state.overflowEvents ||= [];
    this.state.seq = Math.max(this.state.seq, this._records().at(-1)?.seq || 0);
    this._buildIndex();
    this.serializedState = JSON.stringify(this.state);
    atomicText(this.stateFile, this.serializedState);
    for (const file of [this.file, this.stateFile, ...[1, 2, 3].map(n => this.file + '.' + n)]) {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    }
  }

  _repairTail() {
    if (!fs.existsSync(this.file)) return;
    const bytes = fs.readFileSync(this.file);
    if (bytes.length && bytes.at(-1) !== 10) fs.truncateSync(this.file, bytes.lastIndexOf(10) + 1);
  }

  _records() {
    const records = [];
    for (const file of [3, 2, 1].map(n => this.file + '.' + n).concat(this.file)) {
      let contents;
      try { contents = fs.readFileSync(file, 'utf8'); }
      catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const valid = [], corrupt = [];
      for (const line of contents.split('\n')) if (line) {
        try {
          const record = JSON.parse(line);
          if (!Number.isSafeInteger(record.seq) || record.seq < 1) throw new Error('invalid sequence');
          records.push(record); valid.push(line);
        } catch (_) { corrupt.push(line); }
      }
      if (corrupt.length) {
        fs.writeFileSync(file + '.corrupt-' + crypto.randomUUID(), corrupt.join('\n') + '\n', { mode: 0o600 });
        fs.writeFileSync(file, valid.join('\n') + (valid.length ? '\n' : ''), { mode: 0o600 });
      }
    }
    return records.sort((a, b) => a.seq - b.seq);
  }

  _buildIndex() {
    this.generations = [];
    for (const file of [3, 2, 1].map(n => this.file + '.' + n).concat(this.file)) {
      let bytes;
      try { bytes = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      const generation = { path: file, firstSeq: 0, lastSeq: 0, size: bytes.length, count: 0, offsets: [] };
      let start = 0;
      for (let end; (end = bytes.indexOf(10, start)) !== -1; start = end + 1) {
        try {
          const record = JSON.parse(bytes.subarray(start, end).toString('utf8'));
          if (!Number.isSafeInteger(record.seq) || record.seq < 1) continue;
          if (!generation.firstSeq) generation.firstSeq = record.seq;
          generation.lastSeq = record.seq;
          if (generation.count++ % 256 === 0) generation.offsets.push({ seq: record.seq, offset: start });
        } catch (_) { /* Startup repair handles corrupt lines; index only valid records. */ }
      }
      this.generations.push(generation);
    }
  }

  // Reclip at the read boundary too: older local records predate prompt minimization.
  // Visit each digest member once, preserving cursors and stored prompt identities.
  _minimizeStored(entry) {
    if (!entry || typeof entry !== 'object' || (!TYPES.includes(entry.type) && entry.type !== 'digest')) {
      this._recordReadSkip();
      return null;
    }
    if (entry.type === 'digest') {
      const data = { ...entry.data };
      for (const key of ['events', 'overflowEvents']) {
        if (Array.isArray(data[key])) data[key] = data[key].map(event => this._minimizeStored(event)).filter(Boolean);
      }
      return { ...entry, data };
    }
    const data = reclipStored(entry.type, entry.data, entry.host);
    if (entry.owner !== 'hermes' && (typeof this.hideOperatorPrompts === 'function' ? this.hideOperatorPrompts() : this.hideOperatorPrompts) !== false) {
      if (entry.type.startsWith('chat.')) data.title = entry.chat || '';
      if (entry.type === 'approval.pending') data.prompt = 'Dev approval requested';
    }
    return { ...entry, data };
  }

  _recordReadSkip() {
    this.skippedRecords = (this.skippedRecords || 0) + 1;
    if (this.skippedRecords === 1) console.error('EVENTS_STORED_RECORD_SKIPPED');
  }

  _readIndexed(since, limit) {
    const events = [], buffer = Buffer.allocUnsafe(64 * 1024);
    for (const generation of this.generations) {
      if (generation.lastSeq <= since) continue;
      let position = 0;
      for (const offset of generation.offsets) {
        if (offset.seq > since + 1) break;
        position = offset.offset;
      }
      const fd = fs.openSync(generation.path, 'r');
      let tail = Buffer.alloc(0);
      try {
        while (position < generation.size && events.length < limit) {
          const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, generation.size - position), position);
          if (!length) break;
          position += length;
          const bytes = tail.length ? Buffer.concat([tail, buffer.subarray(0, length)]) : buffer.subarray(0, length);
          let start = 0;
          for (let end; events.length < limit && (end = bytes.indexOf(10, start)) !== -1; start = end + 1) {
            try {
              const record = JSON.parse(bytes.subarray(start, end).toString('utf8'));
              if (Number.isSafeInteger(record.seq) && record.seq > since) {
                const minimized = this._minimizeStored(record);
                if (minimized) events.push(minimized);
              }
            } catch (_) { this._recordReadSkip(); }
          }
          tail = Buffer.from(bytes.subarray(start));
        }
      } finally { fs.closeSync(fd); }
      if (events.length >= limit) break;
    }
    return events;
  }

  _append(record) {
    const line = JSON.stringify(record) + '\n';
    const size = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    if (size && size + Buffer.byteLength(line) > this.maxBytes) {
      fs.rmSync(this.file + '.3', { force: true });
      for (let n = 2; n >= 1; n--) {
        if (fs.existsSync(this.file + '.' + n)) fs.renameSync(this.file + '.' + n, this.file + '.' + (n + 1));
      }
      fs.renameSync(this.file, this.file + '.1');
    }
    if (this.generations && size && size + Buffer.byteLength(line) > this.maxBytes) {
      this.generations = this.generations.filter(g => g.path !== this.file + '.3');
      for (const g of this.generations) g.path = g.path === this.file ? this.file + '.1' : this.file + '.' + (Number(g.path.slice(this.file.length + 1)) + 1);
    }
    fs.appendFileSync(this.file, line, { mode: 0o600 });
    if (this.generations) {
      let active = this.generations.find(g => g.path === this.file);
      if (!active) { active = { path: this.file, firstSeq: record.seq, lastSeq: 0, size: 0, count: 0, offsets: [] }; this.generations.push(active); }
      if (!active.firstSeq) active.firstSeq = record.seq;
      if (active.count++ % 256 === 0) active.offsets.push({ seq: record.seq, offset: active.size });
      active.lastSeq = record.seq;
      active.size += Buffer.byteLength(line);
    }
    fs.chmodSync(this.file, 0o600);
  }

  _transaction(fn) {
    const before = this.serializedState;
    const records = [];
    try {
      const result = fn(records);
      const after = JSON.stringify(this.state);
      if (records.length || after !== before) {
        atomicText(this.journalFile, '{"state":' + after + ',"records":' + JSON.stringify(records) + '}');
        for (const record of records) this._append(record);
        atomicText(this.stateFile, after);
        fs.unlinkSync(this.journalFile);
        this.serializedState = after;
      }
      return result;
    } catch (e) {
      // Preserve the journal as recovery authority. Retry its recovery with backoff
      // before allowing another transaction to overwrite it.
      this.state = JSON.parse(before);
      this.failed = true;
      this.retryAt = Number(this.now()) + (this.retryDelay = Math.min((this.retryDelay || 500) * 2, 60000));
      throw e;
    }
  }

  _config() {
    if (this.failed) {
      if (Number(this.now()) < this.retryAt) throw Object.assign(new Error('event writer retry deferred'), { code: 'EAGAIN' });
      try {
        const recovered = new HermesEvents({ stateDir: this.stateDir, host: this.host, now: this.now, policy: this.policy, config: this.config,
          hideOperatorPrompts: this.hideOperatorPrompts, peerOrigins: this.peerOrigins, maxBytes: this.maxBytes, maxBuffer: this.maxBuffer, flushWindowMs: this.flushWindowMs });
        this.generations = recovered.generations;
        this.state = recovered.state; this.serializedState = recovered.serializedState; this.failed = false;
        this.compactionCache?.clear();
      } catch (error) {
        this.retryAt = Number(this.now()) + (this.retryDelay = Math.min(this.retryDelay * 2, 60000));
        throw error;
      }
    }
    const policy = typeof this.policy === 'function' ? this.policy() : this.policy;
    const source = policy === undefined ? readJSON(path.join(this.stateDir, 'hermes-policy.json'), {}).notify : (policy?.notify || policy);
    const server = (typeof this.config === 'function' ? this.config() : this.config) ?? readJSON(path.join(this.stateDir, 'config.json'), {});
    return validateNotify({ ...validateNotify(source), ...(server.peerPolicy && server.hermesEvents?.mode !== undefined ? { mode: server.hermesEvents.mode } : {}) });
  }

  _quiet(config, at) {
    const q = config.quietHours;
    if (q === null) return false;
    if (!q || !/^([01]\d|2[0-3]):[0-5]\d$/.test(q.from) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(q.to)) throw new TypeError('invalid quiet hours');
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: q.tz || 'Asia/Kuwait', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
    const time = parts.find(p => p.type === 'hour').value + ':' + parts.find(p => p.type === 'minute').value;
    return q.from <= q.to ? time >= q.from && time < q.to : time >= q.from || time < q.to;
  }

  _allowed(entry, config) {
    if (typeof entry?.type !== 'string') return false;
    if (config.mode === 'peer-source') return true;
    const { type } = entry;
    if (!type.startsWith('chat.') && type !== 'local.waiting') return true;
    const scope = ['chat.needs_you', 'chat.cleared', 'local.waiting'].includes(type) ? config.needsYou : config.chats;
    return scope === 'all' || (scope === 'hermes' && entry.owner === 'hermes');
  }

  _write(entry, at, records) {
    if (this.state.seq >= Number.MAX_SAFE_INTEGER) throw new RangeError('Hermes sequence exhausted');
    const record = { v: 1, seq: ++this.state.seq, ...entry };
    records.push(record);
    this.state.sent.push(at);
    if (this._urgent(entry)) (this.state.urgentSent[entry.host] ||= []).push(at);
    return record;
  }

  _flush(config, at, records) {
    this.state.sent = this.state.sent.filter(time => time > at - 3600000);
    // A stricter policy applies to previously buffered text too, including after restart.
    this.state.buffer = this.state.buffer.filter(entry => this._allowed(entry, config)).map(entry => this._minimizeStored(entry)).filter(Boolean);
    this.state.overflowEvents = this.state.overflowEvents.filter(entry => this._allowed(entry, config)).map(entry => this._minimizeStored(entry)).filter(Boolean);
    if (this.state.buffer.length > this.maxBuffer) {
      this._retainOverflow(this.state.buffer.slice(0, -this.maxBuffer));
      this.state.buffer = this.state.buffer.slice(-this.maxBuffer);
    }
    let released = null;
    for (const key of ['buffer', 'overflowEvents']) {
      this.state[key] = this.state[key].filter(entry => {
        if (config.mode === 'peer-source' || (this._urgent(entry) && this._urgentRoom(entry, config, at))) {
          released = this._write(entry, at, records); return false;
        }
        return true;
      });
    }
    if (config.mode === 'peer-source') { this.state.overflow = 0; return released; }
    if ((!this.state.buffer.length && !this.state.overflowEvents.length && !this.state.overflow) || this.state.sent.length >= config.maxPerHour) return released;
    if (this.state.lastDigestAt !== undefined && at < this.state.lastDigestAt + this.flushWindowMs) return released;
    const quiet = this._quiet(config, at);
    const eligible = this.state.buffer.filter(entry => !quiet && !this._urgent(entry));
    const retained = this.state.overflowEvents.filter(entry => !quiet && !this._urgent(entry));
    if (!eligible.length && !retained.length && (quiet || !this.state.overflow)) return released;
    this.state.buffer = this.state.buffer.filter(entry => quiet || this._urgent(entry));
    this.state.overflowEvents = this.state.overflowEvents.filter(entry => quiet || this._urgent(entry));
    const events = eligible.slice(0, 50).map(digestEntry);
    const omitted = retained.concat(eligible.slice(50));
    const overflowEvents = omitted.slice(-200).map(digestEntry);
    // Unknown older drops have no urgency metadata; defer their count until morning.
    const overflow = omitted.length + (quiet ? 0 : this.state.overflow);
    if (!quiet) this.state.overflow = 0;
    this.state.lastDigestAt = at;
    const entry = { ts: new Date(at).toISOString(), host: this.host, type: 'digest', data: {
      events, count: events.length, overflow, overflowEvents,
      overflowUnavailable: overflow - overflowEvents.length,
    } };
    // Character limits alone do not bound UTF-8, JSON escapes or large pending
    // option lists. Keep the complete JSONL record within 64 KiB and account for
    // every entry omitted by this byte budget just like retention overflow.
    while (Buffer.byteLength(JSON.stringify({ v: 1, seq: this.state.seq + 1, ...entry })) + 1 > 64 * 1024
        && (overflowEvents.length || events.length)) {
      if (overflowEvents.length) overflowEvents.shift();
      else { events.pop(); entry.data.count--; entry.data.overflow++; }
      entry.data.overflowUnavailable++;
    }
    return this._write(entry, at, records);
  }

  _retainOverflow(entries) {
    this.state.overflowEvents.push(...entries.map(digestEntry));
    if (this.state.overflowEvents.length > 200) {
      this.state.overflow += this.state.overflowEvents.length - 200;
      this.state.overflowEvents = this.state.overflowEvents.slice(-200);
    }
  }

  _urgent(entry) {
    return entry.type === 'approval.pending' || entry.type === 'approval.decided'
      || (entry.type === 'chat.needs_you' && entry.owner === 'hermes');
  }

  _urgentRoom(entry, config, at) {
    const sent = (this.state.urgentSent[entry.host] || []).filter(time => time > at - 3600000);
    this.state.urgentSent[entry.host] = sent;
    return sent.length < config.urgentPerHour;
  }

  _accept(entry, config, at, records) {
    // Human approval delivery observes sources before Hermes notification policy.
    try { this.onSourceEvent?.(entry); } catch (_) {}
    if (!this._allowed(entry, config)) return null;
    if (entry.type.startsWith('chat.') && entry.owner !== 'hermes'
        && (typeof this.hideOperatorPrompts === 'function' ? this.hideOperatorPrompts() : this.hideOperatorPrompts) !== false) entry.data.title = entry.chat || '';
    this.state.sent = this.state.sent.filter(time => time > at - 3600000);
    if (config.mode !== 'peer-source' && (this._urgent(entry) ? !this._urgentRoom(entry, config, at)
        : this._quiet(config, at) || this.state.sent.length >= config.maxPerHour)) {
      this.state.buffer.push(entry);
      if (this.state.buffer.length > this.maxBuffer) this._retainOverflow([this.state.buffer.shift()]);
      return null;
    }
    return this._write(entry, at, records);
  }

  _emit(type, input, config, at, records) {
    const entry = { ts: new Date(at).toISOString(), host: this.host, type,
      ...(typeof input.chat === 'string' && input.chat ? { chat: text(input.chat, 200) } : {}),
      ...(type === 'approval.decided' && input.data?.decision === 'approved' && Number.isSafeInteger(input.chatCreatedAt) && input.chatCreatedAt > 0 ? { chatCreatedAt: input.chatCreatedAt } : {}),
      ...((type.startsWith('chat.') || type === 'approval.pending') ? { owner: input.owner === 'hermes' ? 'hermes' : 'other' } : {}),
      data: selectedData(type, input.data, false, this.host),
    };
    return this._accept(entry, config, at, records);
  }

  emit(type, input = {}) {
    if (!TYPES.includes(type)) throw new TypeError('unsupported Hermes event type');
    // Callers must supply registry-derived ownership; a name alone grants nothing.
    const config = this._config(), at = Number(this.now());
    return this._transaction(records => {
      this._flush(config, at, records);
      return this._emit(type, input, config, at, records);
    });
  }

  observe(sessions, chats = []) {
    if (!Array.isArray(sessions) || !Array.isArray(chats)) throw new TypeError('expected session and chat arrays');
    const config = this._config(), at = Number(this.now());
    const maintenance = [];
    const dir = path.join(this.stateDir, 'sessions');
    const listing = completions.listSessions(dir);
    this.compactionCache ||= new Map();
    const result = this._transaction(records => {
      this._flush(config, at, records);
      const baseline = !this.state.observerInitialized;
      const emit = (type, input) => { if (!baseline) this._emit(type, { ...input, owner: hermesOwned(registry.get(input.chat) || { name: input.chat }) ? 'hermes' : 'other' }, config, at, records); };
      const registry = new Map(chats.map(chat => [chat.name, chat]));
      const seen = new Set();
      const localWaiting = new Set();
      const waitingChats = new Set();
      const observed = [];
      for (let session of sessions) {
        const chat = session.chatName || session.name || session.sessionId;
        const identity = String(session.sessionId || session.id || chat);
        seen.add(identity);
        const registered = /^ck-[a-z0-9-]{1,40}$/.test(session.chatName || '') && registry.has(session.chatName);
        const previous = this.state.episodes[identity] || { finished: 0, pending: null };
        const title = session.purposeTitle || registry.get(chat)?.title || session.title || chat;
        const cycle = count(session.promptCount) || count(session.prompts) || (Array.isArray(session.prompts) ? session.prompts.length : 0);
        const completion = count(session.finishedPromptCount);
        const file = /^[A-Za-z0-9_-]{1,100}$/.test(identity) ? path.join(this.stateDir, 'sessions', identity + '.json') : null;
        const appendMode = file && (session.completionLog || fs.existsSync(file) || fs.existsSync(completions.logPath(file)));
        let appended;
        if (appendMode) {
          if (!previous.completionCursor?.migrated) {
            completions.migrateCompletions(file, session);
            if (session.completions?.length) completions.addToListing(listing, completions.logPath(file));
          }
          const cursor = previous.completionCursor || {};
          // Do not replay already observed legacy entries when upgrading.
          cursor.ids ||= {};
          for (const c of session.completions || []) {
            if ((c.completionSeq && c.completionSeq <= (previous.finishedSeq || 0)) || c.n <= previous.finished) cursor.ids[completions.legacyId(c)] = true;
          }
          appended = completions.readCompletions(file, cursor, listing);
          appended.cursor.migrated = true;
          appended.cursor.lastAt = Math.max(cursor.lastAt || 0, ...appended.records.map(c => c.at));
          if (session.state !== 'ended' && appended.cursor.lastAt && appended.cursor.lastAt >= (session.lastActivityAt || 0) &&
              // The Stop that finished this turn kept an agent's open prompt.
              !(session.state === 'needs_you' && session.finishedAt >= appended.cursor.lastAt)) {
            session = Object.assign(Object.create(session), { state: 'idle', needsYou: null });
          }
          const lifecycle = appended.cursor.lifecycle;
          // JSON is replaceable by unlocked activity writers. Only durable
          // lifecycle evidence can terminate an append-backed session.
          if (lifecycle?.type === 'ended') {
            session = Object.assign(Object.create(session), { state: 'ended', endedAt: lifecycle.at, needsYou: null });
          } else if (session.state === 'ended') {
            session = Object.assign(Object.create(session), { state: 'running', endedAt: undefined, needsYou: null });
          }
          maintenance.push({ file, retire: appended.retire });
        }
        const notification = session.needsYou?.notification_type;
        const parsedId = promptId(session.pending, { scope: 'hermes' });
        const waiting = session.state === 'needs_you' && notification !== 'idle_prompt';
        if (registered && waiting) waitingChats.add(chat);
        observed.push({ session, chat, identity, registered, previous, title, cycle, completion, appended, notification, parsedId, waiting });
      }
      for (const { session, chat, identity, registered, previous, title, cycle, completion, appended, notification, parsedId, waiting } of observed) {
        const pending = waiting && (parsedId || ['permission_prompt', 'elicitation_dialog'].includes(notification))
          ? (parsedId ? session.pending : { title: session.needsYou?.message || 'Needs your attention', options: [] }) : null;
        const episode = waiting ? String(session.needsYou?.at ?? 'legacy') : null;
        let announced = previous.episode === episode ? previous.pending : null;
        let notified = previous.episode === episode && previous.notified === true;
        if (pending && !registered && (session.provider || 'claude') === 'claude') localWaiting.add(identity);
        if (registered && pending && (!announced || (parsedId && parsedId !== announced))) {
          emit('chat.needs_you', { chat, data: { title, pending, notificationType: notification, message: session.needsYou?.message } });
          announced = parsedId || 'fallback';
          notified = !baseline;
        }
        if (registered && previous.notified && previous.pending && !waiting && !waitingChats.has(chat)) emit('chat.cleared', { chat, data: { title } });
        const sequenced = Number.isSafeInteger(session.completionSeq);
        const ring = Array.isArray(session.completions) ? session.completions.filter(c => count(sequenced ? c.completionSeq : c.n))
          .sort((a, b) => sequenced ? a.completionSeq - b.completionSeq : a.n - b.n) : [];
        // On upgrade, map an existing submission cursor to the new completion
        // sequence using retained entries. Never interpret submission gaps as drops.
        let finishedSeq = previous.finishedSeq ?? Math.max(0, ...ring.filter(c => c.n <= previous.finished).map(c => count(c.completionSeq)));
        const unseen = ring.filter(c => sequenced ? c.completionSeq > finishedSeq : c.n > previous.finished);
        if (appended) {
          if (appended.gap) emit('chat.finished', { chat, data: { title, gap: true } });
          for (const c of appended.records) emit('chat.finished', { chat, data: { title, output: c.lastAssistant ?? session.completionOutput?.(c.at) ?? '' } });
        } else if (unseen.length) {
          for (const c of unseen) {
            emit('chat.finished', { chat, data: { title, output: c.lastAssistant ?? session.completionOutput?.(c.at) ?? '' } });
            previous.finished = c.n;
            if (sequenced) finishedSeq = c.completionSeq;
          }
        } else if (!sequenced) {
          const finished = completion > previous.finished ? completion : (previous.state === 'running' && session.state === 'idle' ? cycle : 0);
          if (finished > previous.finished) {
            emit('chat.finished', { chat, data: { title, output: session.lastAssistant || session.lastAssistantTurn || '' } });
            previous.finished = finished;
          }
        }
        this.state.episodes[identity] = { state: session.state, chat, title, episode, pending: announced, notified, finished: previous.finished,
          ...(sequenced ? { finishedSeq } : {}), ...(appended ? { completionCursor: appended.cursor } : {}), seenAt: at };
        if (session.state === 'ended' && previous.state !== 'ended') emit('chat.ended', { chat, data: { title } });
      }
      for (const [identity, previous] of Object.entries(this.state.episodes)) {
        if (!seen.has(identity) && previous.pending && previous.notified && registry.has(previous.chat)) {
          if (!waitingChats.has(previous.chat)) emit('chat.cleared', { chat: previous.chat, data: { title: previous.title || registry.get(previous.chat)?.title || previous.chat } });
          previous.pending = null;
          previous.notified = false;
        }
      }
      if (localWaiting.size && (this.state.localWaitingAt === undefined || at >= this.state.localWaitingAt + 10 * 60000)) {
        emit('local.waiting', { data: { count: localWaiting.size } });
        this.state.localWaitingAt = at;
      }
      for (const chat of chats) {
        const key = JSON.stringify(chat.name);
        if (chat.promptUndelivered && !this.state.undelivered[key]?.value) emit('chat.prompt_undelivered', { chat: chat.name, data: { title: chat.title || chat.name } });
        this.state.undelivered[key] = { value: !!chat.promptUndelivered, seenAt: at };
      }
      for (const entries of [this.state.episodes, this.state.undelivered]) {
        for (const [key, value] of Object.entries(entries)) if (at - (value.seenAt || 0) > 48 * 3600000) delete entries[key];
      }
      this.state.observerInitialized = true;
      return records;
    });
    // Only remove drained generations AFTER event + cursor transaction commits.
    for (const { file, retire } of maintenance) {
      for (const name of retire) {
        try { fs.unlinkSync(name); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        completions.removeFromListing(listing, name);
      }
      completions.compactCompletions(file, listing, this.compactionCache);
    }
    completions.pruneCompletions(dir, at, listing);
    for (const log of this.compactionCache.keys()) if (!listing.names.has(path.basename(log))) this.compactionCache.delete(log);
    return result;
  }

  mergePeer(alias, { epoch, events = [], cursor, gap } = {}) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(alias) || alias === this.host || ['constructor', 'prototype'].includes(alias)
        || !/^[A-Za-z0-9-]{1,64}$/.test(epoch) || !Array.isArray(events) || events.length > 50
        || !Number.isSafeInteger(cursor) || cursor < 0) throw new TypeError('invalid peer batch');
    for (const event of events) {
      if (!event || !Number.isSafeInteger(event.seq) || event.seq < 1 || event.seq > cursor) throw new TypeError('invalid peer sequence');
    }
    const config = this._config(), at = Number(this.now());
    return this._transaction(records => {
      this._flush(config, at, records);
      const previous = Object.hasOwn(this.state.peerCursors, alias) ? this.state.peerCursors[alias] : null;
      const changed = previous && previous.epoch !== epoch;
      const since = previous && !changed ? previous.seq : 0;
      const gapKey = gap ? JSON.stringify([epoch, cursor, gap]) : null;
      this.state.peerGaps ||= {};
      if (changed || (gapKey && this.state.peerGaps[alias] !== gapKey)) {
        this._emit('peer.online', { data: { peer: alias, gap: true } }, config, at, records);
        if (gapKey) this.state.peerGaps[alias] = gapKey;
      }
      let remaining;
      const accept = (event, origin, depth = 0) => {
        if (--remaining < 0 || depth > 8) throw new RangeError('peer expansion limit exceeded');
        if (!event || typeof event !== 'object') return;
        if (event.type === 'digest') {
          for (const key of ['events', 'overflowEvents']) {
            if (Array.isArray(event.data?.[key])) for (const nested of event.data[key]) accept(nested, origin, depth + 1);
          }
          return;
        }
        if (!TYPES.includes(event.type)) return;
        const data = reclipStored(event.type, event.data && typeof event.data === 'object' ? event.data : {}, alias);
        const chat = typeof event.chat === 'string' && /^ck-[a-z0-9-]{1,40}$/.test(event.chat) ? event.chat : '';
        const owner = event.owner === 'hermes' ? 'hermes' : 'other';
        if (event.type.startsWith('chat.') && owner !== 'hermes') data.title = chat;
        if (event.type === 'approval.pending') {
          // A target peer principal also represents forwarded UI requests. Older
          // or differently configured targets cannot establish prompt ownership.
          if ((typeof this.hideOperatorPrompts === 'function' ? this.hideOperatorPrompts() : this.hideOperatorPrompts) !== false) data.prompt = 'Dev approval requested';
          const origins = typeof this.peerOrigins === 'function' ? this.peerOrigins() : this.peerOrigins;
          const originURL = Object.hasOwn(origins || {}, alias) ? origins[alias] : null;
          if (!originURL || data.url !== originURL + '/m#approval-' + data.id) delete data.url;
        }
        this._accept({ ts: new Date(at).toISOString(), host: alias, type: event.type,
          ...(chat ? { chat } : {}),
          ...(chat && event.type === 'approval.decided' && data.decision === 'approved' && Number.isSafeInteger(event.chatCreatedAt) && event.chatCreatedAt > 0 ? { chatCreatedAt: event.chatCreatedAt } : {}),
          ...(event.type.startsWith('chat.') ? { owner } : {}), origin, data }, config, at, records);
      };
      let acceptedSeq = since;
      for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
        if (event.seq <= acceptedSeq) continue;
        // Bound each source record independently so a valid page of legacy
        // digests cannot exhaust another record's expansion allowance.
        remaining = 500;
        accept(event, { epoch, seq: event.seq });
        acceptedSeq = event.seq;
      }
      this.state.peerCursors[alias] = { epoch, seq: gap ? cursor : Math.max(since, cursor) };
      return records;
    });
  }

  flush() {
    const config = this._config(), at = Number(this.now());
    return this._transaction(records => this._flush(config, at, records));
  }

  epoch() { return this.state.epoch; }

  latestSeq() { return this.state.seq; }

  read({ since = 0, limit = 50, epoch = this.state.epoch } = {}) {
    const reset = epoch !== this.state.epoch;
    const requested = since;
    if (reset) since = 0;
    if (!Number.isSafeInteger(since) || since < 0 || since > this.state.seq) throw new RangeError('invalid since sequence');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new RangeError('invalid event limit');
    const events = this._readIndexed(since, limit);
    const oldest = this.generations.find(g => g.firstSeq)?.firstSeq || this.state.seq + 1;
    return { events, cursor: events.at(-1)?.seq ?? since, epoch: this.state.epoch,
      ...(reset ? { gap: { reason: 'epoch_changed', after: requested, oldestAvailable: oldest } } : since < oldest - 1 ? { gap: { after: since, oldestAvailable: oldest } } : {}),
    };
  }
}

module.exports = { HermesEvents, TYPES, DEFAULT_NOTIFY, validateNotify, pendingMetadata };
