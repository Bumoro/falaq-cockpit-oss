// Phase 3b: durable, single-writer offline queue. Construction performs no I/O.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const DAY = 86400000;
const { withStoreLock } = require('./security');
const { SENDER_WINDOW: REPLAY_WINDOW, TARGET_RETENTION } = require('./peer-replay');
const TOMBSTONE_TTL = 30 * DAY, MAX_TOMBSTONES = 50000;
const keyHash = key => crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
const TERMINAL = new Set(['delivered', 'failed', 'expired', 'cancelled']);
function actor(value) {
  if (!value || (value.scope !== 'ui' && value.scope !== 'hermes') ||
      (value.scope === 'hermes' && (typeof value.id !== 'string' || !value.id))) throw new TypeError('requestedBy is required');
  return value.scope === 'ui' ? { scope: 'ui' } : { scope: 'hermes', id: value.id };
}
function unavailableError(cause) { return Object.assign(new Error('queue unavailable', { cause }), { code: 'QUEUE_UNAVAILABLE' }); }
function safeText(value) { return String(value || '').replace(/[a-f0-9]{64}/gi, '[redacted]').slice(0, 200); }
function lane(item) { return item.kind === 'create' ? `create:${item.alias}` : `input:${item.alias}:${item.route}`; }
function queueKind(method, route) {
  return method === 'POST' && route === '/api/chats' ? 'create' :
    method === 'POST' && /^\/api\/chats\/ck-[a-z0-9-]{1,40}\/input$/.test(route) ? 'input' : null;
}
function createQueue({ stateDir, now = Date.now, checkPeerBody, send, emit = () => {}, touch = () => {}, log = console.warn }) {
  const file = path.join(stateDir, 'queue.jsonl'), items = new Map(), firstAttempts = new Map(), tombstones = new Map(), attemptAliases = new Map(), principals = new Map(), running = new Set();
  let attemptWrites = 0, started = false, corrupt = 0, tailBytes = null, unavailable = false;
  // Node exposes fsync but not macOS F_FULLFSYNC; directory fsync persists renames.
  // The outbound key survives alias/configuration changes. Aliases are audit
  // metadata only and must never create a fresh replay window.
  const attemptKey = (_alias, key) => key;
  const attemptAt = key => tombstones.has(keyHash(key)) ? -Infinity : firstAttempts.get(key);
  function remember(alias, key, firstAttemptAt) {
    const id = attemptKey(alias, key);
    if (tombstones.has(keyHash(id))) return;
    // Keep the earliest evidence when upgrading an older journal.
    const previous = firstAttempts.get(id);
    if (!firstAttempts.has(id) || firstAttemptAt < previous) { firstAttempts.set(id, firstAttemptAt); attemptAliases.set(id, alias); }
  }
  // Fold holds at the failure record, so a crash cannot expose a pending successor.
  // Later explicit release records still win during replay.
  function applyStatus(row) {
    const item = items.get(row.id);
    for (const key of ['status', 'at', 'lastError', 'result', 'heldBy', 'nextAttemptAt']) {
      if (Object.hasOwn(row, key)) item[key] = row[key];
    }
    let held = 0, after = false;
    if (item.kind === 'input' && ['failed', 'expired'].includes(row.status)) {
      for (const other of items.values()) {
        if (other.id === item.id) { after = true; continue; }
        if (after && lane(other) === lane(item) && other.status === 'pending') {
          Object.assign(other, { status: 'held', heldBy: item.id, at: row.at }); held++;
        }
      }
    }
    return held;
  }
  // Only the primary bind winner loads this single-writer snapshot.
  let locked = false;
  function withQueueLock(action) {
    if (locked) return action();
    return withStoreLock(file, () => {
      locked = true;
      try { return action(); } finally { locked = false; }
    });
  }
  function load() {
    try {
      const data = fs.readFileSync(file);
      const end = data.lastIndexOf(10) + 1;
      if (end !== data.length) { tailBytes = end; corrupt++; }
      for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line);
          if (row.op === 'enqueue' && row.item && typeof row.item.id === 'string' && ['create', 'input'].includes(row.item.kind) && Number.isFinite(row.item.createdAt) && typeof row.item.alias === 'string' && typeof row.item.route === 'string' && typeof row.item.idempotencyKey === 'string' && ['pending', 'delivering', 'held', ...TERMINAL].includes(row.item.status)) {
            // Restored journals obey the same allowlist as new enqueues. A
            // screen-bound answer must never become a delayed replay.
            if (queueKind(row.item.method, row.item.route) !== row.item.kind) throw new Error('not queueable');
            actor(row.item.requestedBy);
            if (!TERMINAL.has(row.item.status) && (!row.item.body || typeof row.item.body !== 'object')) throw new Error('invalid queue body');
            items.set(row.item.id, row.item);
            remember(row.item.alias, row.item.idempotencyKey, Number.isFinite(row.item.firstAttemptAt) ? row.item.firstAttemptAt : -Infinity);
          }
          else if (row.op === 'firstAttempt' && typeof row.alias === 'string' && typeof row.key === 'string' && (Number.isFinite(row.at) || row.at === null)) remember(row.alias, row.key, row.at === null ? -Infinity : row.at);
          else if (row.op === 'tombstone' && /^[a-f0-9]{32}$/.test(row.hash) && Number.isFinite(row.at)) tombstones.set(row.hash, row.at);
          else if (row.op === 'principal' && typeof row.key === 'string' && typeof row.principal === 'string') principals.set(row.key, row.principal);
          else if (row.op === 'attempt' && items.has(row.id)) Object.assign(items.get(row.id), { status: 'delivering', attempts: (items.get(row.id).attempts || 0) + 1, lastAttemptAt: row.at });
          else if (row.op === 'status' && items.has(row.id) && ['pending', 'delivering', 'held', ...TERMINAL].includes(row.status)) applyStatus(row);
          else corrupt++;
        } catch (_) { corrupt++; }
      }
    } catch (error) { if (error.code !== 'ENOENT') { unavailable = true; log('peer queue journal could not be read'); } }
    if (corrupt) log(`peer queue skipped ${corrupt} corrupt journal lines`);
    for (const item of items.values()) {
      if (item.status === 'delivering') item.status = 'pending';
      item.firstAttemptAt = attemptAt(attemptKey(item.alias, item.idempotencyKey));
      item.replayDeadline = item.firstAttemptAt + REPLAY_WINDOW;
    }
  }
  function append(row) {
    if (!started) throw new Error('peer queue is not started');
    try { return withQueueLock(() => appendLocked(row)); }
    catch (error) { unavailable = true; throw unavailableError(error); }
  }
  function appendLocked(row) {
    if (!started) throw new Error('peer queue is not started');
    if (unavailable || tailBytes !== null) throw unavailableError();
    try {
      const fd = fs.openSync(file, 'a', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(row) + '\n'); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
    } catch (error) { unavailable = true; throw unavailableError(error); }
  }
  function firstAttempt(alias, key, at = now()) {
    if (unavailable) throw unavailableError();
    if (++attemptWrites % 256 === 0) maintain();
    const id = attemptKey(alias, key);
    if (tombstones.has(keyHash(id)) || firstAttempts.has(id)) return attemptAt(id);
    const firstAttemptAt = Number.isFinite(at) ? Math.min(at, now()) : now();
    append({ op: 'firstAttempt', alias, key, at: firstAttemptAt });
    remember(alias, key, firstAttemptAt);
    return firstAttemptAt;
  }
  function status(item, next, extra = {}) {
    const row = { op: 'status', id: item.id, status: next, at: now(), ...extra };
    append(row); return applyStatus(row);
  }
  function finish(item, next, error, result) {
    const held = status(item, next, { lastError: error || '', ...(result ? { result } : {}) });
    emit('queue', { id: item.id, alias: item.alias, kind: item.kind, status: next, ...(error ? { reason: error } : {}), ...(held ? { held } : {}), at: now() });
  }
  function expire() {
    if (!started || unavailable) return;
    for (const item of items.values()) if (['pending', 'held'].includes(item.status)) expireItem(item);
  }
  function expireItem(item) {
    // Older journals cannot prove when the first remote attempt began. Refuse
    // their automatic replay rather than derive an unsafe deadline from enqueue.
    if (!Number.isFinite(item.replayDeadline) || now() >= item.replayDeadline) {
      finish(item, 'failed', 'outcome unknown'); return true;
    }
    return false;
  }
  function active(alias) { return [...items.values()].filter(i => !TERMINAL.has(i.status) && (!alias || i.alias === alias)); }
  function permission(id, requestedBy) {
    const who = actor(requestedBy); touch(); expire();
    const item = items.get(id);
    if (!item) return { error: { ok: false, status: 404 } };
    if (who.scope === 'hermes' && (item.requestedBy.scope !== 'hermes' || item.requestedBy.id !== who.id)) return { error: { ok: false, status: 403, error: 'not your queue item' } };
    return { item };
  }
  function resultOf(response) {
    const body = response.body || {}, small = {};
    for (const key of ['name', 'title', 'profile', 'status', 'pendingApproval', 'error']) if (typeof body[key] === 'string') small[key] = safeText(body[key]);
    return { status: response.status, body: small };
  }
  function maintain() {
    if (!started || unavailable) return;
    try { return withQueueLock(maintainLocked); }
    catch (error) { unavailable = true; throw unavailableError(error); }
  }
  function maintainLocked() {
    try {
      const originalSize = fs.statSync(file).size;
      if (tailBytes !== null) {
        const fd = fs.openSync(file, 'r+');
        try { fs.ftruncateSync(fd, tailBytes); fs.fsyncSync(fd); tailBytes = null; }
        finally { fs.closeSync(fd); }
      }
      const activeKeys = new Set(active().map(item => item.idempotencyKey));
      const stale = [...firstAttempts].filter(([key, at]) => now() - at > TARGET_RETENTION && !activeKeys.has(key));
      const staleKeys = new Set(stale.map(([key]) => key));
      const retainedTombstones = new Map(tombstones);
      for (const [key, at] of stale) {
        const hash = keyHash(key);
        if (!retainedTombstones.has(hash)) retainedTombstones.set(hash, Number.isFinite(at) ? at : now());
      }
      // Old at:null journals have no age; give their hashes one bounded migration window.
      for (const [hash, at] of retainedTombstones) if (now() - at > TOMBSTONE_TTL) retainedTombstones.delete(hash);
      const oldest = [...retainedTombstones].sort((a, b) => a[1] - b[1]);
      for (const [hash] of oldest.slice(0, Math.max(0, oldest.length - MAX_TOMBSTONES))) retainedTombstones.delete(hash);
      if (originalSize > 1024 * 1024 || stale.length || retainedTombstones.size !== tombstones.size) {
        const terminal = [...items.values()].filter(i => TERMINAL.has(i.status) && now() - (i.at || i.createdAt) <= 7 * DAY).slice(-200);
        const keep = new Set(terminal.map(i => i.id));
        const compacted = new Map();
        for (const [id, original] of items) {
          const item = { ...original };
          if (TERMINAL.has(item.status)) {
            if (!keep.has(id)) continue;
            item.textBytes = item.textBytes || Buffer.byteLength(JSON.stringify(item.body || {})); delete item.body;
          }
          compacted.set(id, item);
        }
        const temp = `${file}.${crypto.randomUUID()}.tmp`;
        try {
          fs.writeFileSync(temp, [
            ...[...firstAttempts].filter(([key]) => !staleKeys.has(key)).map(([key, at]) => JSON.stringify({ op: 'firstAttempt', alias: attemptAliases.get(key), key, at })),
            ...[...retainedTombstones].map(([hash, at]) => JSON.stringify({ op: 'tombstone', hash, at })),
            ...[...principals].filter(([key]) => !staleKeys.has(key)).map(([key, principal]) => JSON.stringify({ op: 'principal', key, principal })),
            ...[...compacted.values()].map(item => JSON.stringify({ op: 'enqueue', item })),
          ].join('\n') + '\n', { mode: 0o600, flag: 'wx' });
          const fd = fs.openSync(temp, 'r+');
          try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.renameSync(temp, file);
          const directory = fs.openSync(stateDir, 'r');
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
          tombstones.clear();
          for (const [hash, at] of retainedTombstones) tombstones.set(hash, at);
          for (const [key] of stale) { firstAttempts.delete(key); attemptAliases.delete(key); principals.delete(key); }
          // A drain can await transport while maintenance runs. Preserve the live
          // Map iterator and item identities, so its response updates the same row
          // and successors are neither skipped nor delivered twice.
          for (const [id, item] of items) {
            if (!compacted.has(id)) items.delete(id);
            else if (TERMINAL.has(item.status)) {
              item.textBytes = compacted.get(id).textBytes; delete item.body;
            }
          }
        } finally { try { fs.unlinkSync(temp); } catch (_) {} }
      }
    } catch (error) { if (tailBytes !== null) unavailable = true; if (error.code !== 'ENOENT') log('peer queue journal maintenance failed; continuing without compaction'); }
  }
  const queue = {
    firstAttempt,
    bindPrincipal(key, principal) {
      if (unavailable) throw unavailableError();
      const previous = principals.get(key);
      if (previous !== undefined) return previous === principal;
      append({ op: 'principal', key, principal }); principals.set(key, principal);
      return true;
    },
    get lastError() { return unavailable ? unavailableError().message : null; },
    start() {
      if (started) return;
      withQueueLock(() => {
        load();
        started = true;
        maintain();
        expire();
      });
    },
    enqueue(input, reason = `${input.alias} offline`) {
      const requestedBy = actor(input.requestedBy); touch();
      if (unavailable) return { status: 503, body: { error: unavailableError().message } };
      expire();
      const kind = queueKind(input.method, input.route);
      if (!kind) return { status: 400, body: { error: 'not queueable' } };
      const checked = checkPeerBody(input.route, input.body);
      if (checked) return checked;
      const bytes = Buffer.byteLength(JSON.stringify(input.body));
      const existing = active(input.alias).find(i => i.idempotencyKey === input.idempotencyKey && i.requestedBy.scope === requestedBy.scope && i.requestedBy.id === requestedBy.id);
      if (existing) {
        if (existing.route !== input.route || JSON.stringify(existing.body) !== JSON.stringify(input.body)) return { status: 409, body: { error: 'Idempotency-Key already used for another request' } };
        return { status: 202, body: { queued: existing.id, host: input.alias, reason }, queued: existing.id };
      }
      if (active(input.alias).length >= 100 || active().reduce((n, i) => n + (i.textBytes || 0), 0) + bytes > 2 * 1024 * 1024) return { status: 429, body: { error: 'queue full' } };
      const idempotencyKey = input.idempotencyKey || crypto.randomUUID();
      const key = attemptKey(input.alias, idempotencyKey);
      const firstAttemptAt = (tombstones.has(keyHash(key)) || firstAttempts.has(key)) ? attemptAt(key) : Number.isFinite(input.firstAttemptAt) ? Math.min(input.firstAttemptAt, now()) : now();
      if (!Number.isFinite(firstAttemptAt)) return { status: 409, body: { error: 'outcome unknown' } };
      const item = { firstAttemptAt, replayDeadline: firstAttemptAt + REPLAY_WINDOW, id: crypto.randomUUID(), alias: input.alias, kind, method: input.method, route: input.route, body: JSON.parse(JSON.stringify(input.body)), idempotencyKey, requestedBy, createdAt: now(), status: 'pending', attempts: 0, lastError: '', textBytes: bytes };
      // New inputs behind an unresolved held lane require the same explicit release.
      const blocker = active(input.alias).find(i => lane(i) === lane(item) && i.status === 'held');
      if (blocker) { item.status = 'held'; item.heldBy = blocker.heldBy; }
      append({ op: 'enqueue', item }); items.set(item.id, item); remember(item.alias, item.idempotencyKey, firstAttemptAt);
      return { status: 202, body: { queued: item.id, host: item.alias, reason }, queued: item.id };
    },
    list({ alias, requestedBy } = {}) {
      const who = actor(requestedBy); touch(); expire();
      return [...items.values()].filter(i => (!alias || i.alias === alias) && (who.scope === 'ui' || (i.requestedBy.scope === 'hermes' && i.requestedBy.id === who.id))).map(i => ({
        id: i.id, host: i.alias, kind: i.kind, ...(i.kind === 'input' ? { chat: i.route.split('/')[3] } : {}),
        ...(who.scope === 'ui' ? { ...(i.body?.title ? { title: i.body.title } : {}), preview: String(i.body?.prompt || i.body?.text || '').slice(0, 120) } : {}),
        status: i.status, attempts: i.attempts, lastError: i.lastError, createdAt: i.createdAt, ageMs: Math.max(0, now() - i.createdAt), ...(i.result ? { result: i.result } : {}), ...(i.heldBy ? { heldBy: i.heldBy } : {}),
      }));
    },
    cancel(id, requestedBy) {
      const found = permission(id, requestedBy); if (found.error) return found.error;
      if (!['pending', 'held'].includes(found.item.status)) return { ok: false, status: 409, error: 'queue item is not pending' };
      finish(found.item, 'cancelled'); return { ok: true, status: 'cancelled' };
    },
    release(id, requestedBy) {
      const found = permission(id, requestedBy); if (found.error) return found.error;
      if (found.item.status !== 'held') return { ok: false, status: 409, error: 'queue item is not held' };
      status(found.item, 'pending', { heldBy: null, nextAttemptAt: 0 }); return { ok: true, status: 'pending' };
    },
    hasInputLane(alias, route) { expire(); return active(alias).some(item => item.kind === 'input' && item.route === route); },
    hasPending(alias) { expire(); return active(alias).length > 0; },
    pendingCount(alias) { return active(alias).length; },
    async drain(alias) {
      if (unavailable) throw unavailableError();
      if (!started || running.has(alias)) return;
      running.add(alias);
      try {
        expire();
        const visited = new Set();
        for (const item of items.values()) {
          if (item.alias !== alias || TERMINAL.has(item.status)) continue;
          // A previous lane may have spent time in flight since expire().
          if (expireItem(item)) continue;
          const key = lane(item);
          if (visited.has(key)) continue;
          if (item.status !== 'pending' || (item.nextAttemptAt || 0) > now()) { visited.add(key); continue; }
          append({ op: 'attempt', id: item.id, at: now() }); item.status = 'delivering'; item.attempts++; item.lastAttemptAt = now();
          let response;
          try { response = await send(alias, { ...item, body: JSON.parse(JSON.stringify(item.body)) }); }
          catch (_) { response = { status: 503, body: { error: 'peer transport error' } }; }
          const code = response.status, body = response.body || {};
          if (code >= 200 && code < 300) { finish(item, 'delivered', '', resultOf(response)); continue; }
          const retry = code === 429 || [502, 503, 504].includes(code) || (code === 409 && ['busy', 'approval pending'].includes(body.error) && !Object.hasOwn(body, 'detail'));
          if (retry) {
            let delay = Math.min(300000, 5000 * 2 ** Math.min(6, item.attempts - 1));
            const retryAfter = response.headers?.['retry-after'] || response.headers?.['Retry-After'];
            if (code === 429 && retryAfter) { const seconds = Number(retryAfter); const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - now(); if (Number.isFinite(ms)) delay = Math.max(delay, ms); }
            status(item, 'pending', { lastError: safeText(body.error || `peer HTTP ${code}`), nextAttemptAt: now() + delay }); visited.add(key);
          } else { finish(item, 'failed', safeText(body.error || `peer HTTP ${code}`), resultOf(response)); }
        }
      } finally { running.delete(alias); }
    },
  };
  // Preserve mutation outcomes when storage fails, including failures during expiry.
  for (const method of ['cancel', 'release']) {
    const action = queue[method];
    queue[method] = function (id, requestedBy) {
      actor(requestedBy);
      if (unavailable) return { status: 503, body: { error: unavailableError().message } };
      try { return action(id, requestedBy); }
      catch (error) {
        if (error.code !== 'QUEUE_UNAVAILABLE') throw error;
        return { status: 503, body: { error: unavailableError().message } };
      }
    };
  }
  return queue;
}
module.exports = { createQueue, actor, REPLAY_WINDOW };
