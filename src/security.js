// Scoped credentials are deliberately separate from the UI token. Phase 0 accepts them only at whoami.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}
function hashSecret(secret) { return crypto.createHash('sha256').update(secret).digest('hex'); }
function hashesEqual(a, b) {
  return typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) &&
    crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
// All writers (including lastUsedAt telemetry) share this lock. A fresh read inside
// the lock prevents a server request from overwriting a concurrent CLI revocation.
function withStoreLock(file, action, { wait = true } = {}) {
  const lock = file + '.lock';
  const deadline = Date.now() + 3000;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!wait) throw e;
      // Serialize stale-owner reclamation separately. Without this guard, two
      // reclaimers can both check the old inode and the second can unlink a new
      // owner's lock. Never steal the recovery guard: an abandoned guard fails
      // closed and requires operator inspection/removal with writers stopped.
      let recoveryFd;
      const recovery = lock + '.recovery';
      try {
        recoveryFd = fs.openSync(recovery, 'wx', 0o600);
        fs.writeFileSync(recoveryFd, JSON.stringify({ pid: process.pid }));
        // Re-read ownership only AFTER taking the recovery guard.
        const stat = fs.statSync(lock);
        let owner;
        try { owner = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch (_) {}
        let abandoned = false;
        if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (err) { abandoned = err.code === 'ESRCH'; }
        } else abandoned = Date.now() - stat.mtimeMs > 60000;
        if (abandoned && fs.statSync(lock).ino === stat.ino) { fs.unlinkSync(lock); continue; }
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        if (err.code !== 'EEXIST') throw err;
      } finally {
        if (recoveryFd !== undefined) { fs.closeSync(recoveryFd); fs.unlinkSync(recovery); }
      }
      if (Date.now() >= deadline) throw new Error('token store busy; retry the command');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return action(); }
  finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
function writePrivate(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { try { fs.unlinkSync(temp); } catch (_) {} }
}
// New credentials use canonical ASCII labels; legacy labels retain their exact identity.
function isCanonicalLabel(label) {
  return typeof label === 'string' && label === label.normalize('NFC') &&
    /^[a-z0-9][a-z0-9._-]{0,62}$/.test(label);
}
function requireCanonicalLabel(label) {
  if (!isCanonicalLabel(label)) throw new Error('label must be canonical lowercase ASCII: /^[a-z0-9][a-z0-9._-]{0,62}$/');
}
class TokenStore {
  constructor(stateDir, { now = Date.now } = {}) {
    this.file = path.join(stateDir, 'tokens.json');
    this.now = now;
    this.pendingTouches = new Set();
  }
  initialize() {
    // Prime the authentication snapshot only after the primary listener binds.
    // Later atomic replacements are detected by snapshot(); every writer rereads
    // under the same lock, including deferred lastUsedAt telemetry.
    return withStoreLock(this.file, () => {
      this.snapshotVersion = undefined;
      this.snapshotRows = undefined;
      try { this.snapshot(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    });
  }
  read() {
    try {
      const rows = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('invalid token store');
      return rows;
    } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }
  mint(scope, label) {
    if (!['hermes', 'peer', 'approver', 'status'].includes(scope)) throw new Error('scope must be hermes, peer, approver or status');
    requireCanonicalLabel(label);
    const token = crypto.randomBytes(32).toString('hex');
    const entry = { id: crypto.randomUUID(), label, scope, hash: hashSecret(token),
      createdAt: new Date(this.now()).toISOString(), lastUsedAt: null, revokedAt: null };
    withStoreLock(this.file, () => { const rows = this.read(); rows.push(entry); writePrivate(this.file, rows); });
    return { token, ...this.publicEntry(entry) };
  }
  // ---- Phase 3b fix-up 5: print the replacement before revoking its predecessors ----
  rotate(scope, label, onMint) {
    if (scope !== 'peer') throw new Error('rotation scope must be peer');
    requireCanonicalLabel(label);
    if (typeof onMint !== 'function') throw new Error('rotation requires a token output callback');
    return withStoreLock(this.file, () => {
      const rows = this.read();
      const matching = rows.filter(row => row.scope === scope && row.label === label && row.revokedAt === null);
      if (!matching.length) throw new Error(`no active token matches scope ${scope} and label ${label}`);
      const token = crypto.randomBytes(32).toString('hex');
      const entry = { id: crypto.randomUUID(), label, scope, hash: hashSecret(token),
        createdAt: new Date(this.now()).toISOString(), lastUsedAt: null, revokedAt: null };
      rows.push(entry);
      writePrivate(this.file, rows);
      const minted = { token, ...this.publicEntry(entry) };
      try { onMint(minted); }
      catch (error) {
        // Revoke failed delivery best-effort without masking the output error.
        try {
          entry.revokedAt = new Date(this.now()).toISOString();
          writePrivate(this.file, rows);
        } catch (_) {}
        throw error;
      }
      for (const row of matching) row.revokedAt = new Date(this.now()).toISOString();
      writePrivate(this.file, rows);
      return { ...minted, revokedCount: matching.length };
    });
  }
  // ---- end Phase 3b fix-up 5 ----
  publicEntry({ hash, ...entry }) { return entry; }
  list() { return this.read().map(entry => this.publicEntry(entry)); }
  revoke(id) {
    return withStoreLock(this.file, () => {
    const rows = this.read();
    const entry = rows.find(row => row.id === id);
    if (!entry) throw new Error('unknown token id');
    if (!entry.revokedAt) { entry.revokedAt = new Date(this.now()).toISOString(); writePrivate(this.file, rows); }
    return this.publicEntry(entry);
    });
  }
  snapshot() {
    // Writers replace the file atomically. Request authentication never waits on their lock.
    const stat = fs.statSync(this.file);
    const version = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
    if (this.snapshotVersion !== version) {
      const rows = this.read();
      this.snapshotRows = rows;
      this.snapshotVersion = version;
    }
    return this.snapshotRows;
  }
  authenticate(secret, { readOnly = false } = {}) {
    if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) return null;
    if (readOnly) {
      try {
        const hash = hashSecret(secret);
        const entry = this.snapshot().find(row => row.revokedAt === null && ['hermes', 'peer', 'approver', 'status'].includes(row.scope) && hashesEqual(row.hash, hash));
        if (entry && entry.scope !== 'status') this.touchLater(entry);
        return entry ? this.publicEntry(entry) : null;
      } catch (_) { return null; }
    }
    try { return withStoreLock(this.file, () => {
    let rows;
    try { rows = this.read(); } catch (_) { return null; } // Invalid storage never grants access.
    const hash = hashSecret(secret);
    const entry = rows.find(row => row.revokedAt === null && ['hermes', 'peer', 'approver', 'status'].includes(row.scope) && hashesEqual(row.hash, hash));
    if (!entry) return null;
    const now = this.now();
    if (entry.scope !== 'status' && (!entry.lastUsedAt || now - Date.parse(entry.lastUsedAt) >= 60000)) {
      entry.lastUsedAt = new Date(now).toISOString(); writePrivate(this.file, rows);
    }
    return this.publicEntry(entry);
    }); } catch (_) { return null; }
  }
  touchLater(entry) {
    if (this.pendingTouches.has(entry.id) || (entry.lastUsedAt && this.now() - Date.parse(entry.lastUsedAt) < 60000)) return;
    this.pendingTouches.add(entry.id);
    setImmediate(() => {
      try {
        // Best-effort telemetry never waits for another writer. Re-read under the
        // shared lock so a queued touch cannot undo a revocation or another touch.
        withStoreLock(this.file, () => {
          const rows = this.read(), current = rows.find(row => row.id === entry.id && row.hash === entry.hash && row.revokedAt === null);
          const now = this.now();
          if (current && (!current.lastUsedAt || now - Date.parse(current.lastUsedAt) >= 60000)) {
            current.lastUsedAt = new Date(now).toISOString();
            writePrivate(this.file, rows);
          }
        }, { wait: false });
      } catch (_) { /* A later authenticated request retries telemetry. */ }
      finally { this.pendingTouches.delete(entry.id); }
    }).unref();
  }
}
// ---- Phase 3b fix-up 5: stable token principals ----
function principalOf(actor) {
  return actor && ['peer', 'hermes', 'approver', 'status'].includes(actor.scope) && typeof actor.label === 'string' && actor.label.trim().length > 0
    ? `${actor.scope}:${actor.label}` : null;
}
// ---- end Phase 3b fix-up 5 ----
function authScope(req, uiToken, tokens) {
  if (tokenEquals(req.headers['x-cockpit-token'], uiToken)) return 'ui';
  const bearer = typeof req.headers.authorization === 'string' && req.headers.authorization.match(/^Bearer ([a-f0-9]{64})$/i);
  const entry = bearer ? tokens.authenticate(bearer[1].toLowerCase(), { readOnly: true }) : null;
  const principal = principalOf(entry);
  return principal ? { scope: entry.scope, id: entry.id, label: entry.label, principal } : null;
}
// Audit I/O never blocks the request loop. The lock also serializes CLI writers
// with the server; each instance's promise queue preserves its event order.
async function withAuditLock(file, action) {
  const lock = file + '.lock';
  const deadline = Date.now() + 10000;
  let handle;
  for (;;) {
    try {
      handle = await fs.promises.open(lock, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = await fs.promises.stat(lock);
        let owner;
        try { owner = JSON.parse(await fs.promises.readFile(lock, 'utf8')); } catch (_) {}
        let abandoned = false;
        if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0); } catch (err) { abandoned = err.code === 'ESRCH'; }
        } else abandoned = Date.now() - stat.mtimeMs > 60000;
        if (abandoned && (await fs.promises.stat(lock)).ino === stat.ino) { await fs.promises.unlink(lock); continue; }
      } catch (err) { if (err.code === 'ENOENT') continue; }
      if (Date.now() >= deadline) throw new Error('audit log busy');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  try { return await action(); }
  finally { await handle.close(); await fs.promises.unlink(lock); }
}
class AuditLog {
  constructor(stateDir, { maxBytes = 5 * 1024 * 1024, now = Date.now, summaryMs = 60000 } = {}) {
    this.file = path.join(stateDir, 'audit.jsonl'); this.maxBytes = maxBytes; this.now = now;
    this.queue = Promise.resolve(); this.summaryMs = summaryMs; this.unauthCount = 0; this.unauthPaths = new Map();
  }
  append({ scope = null, actorId = null, method, path: route, chat, status, basis, kind, menuHash, key, actor }) {
    // An explicit allowlist prevents accidentally serializing request bodies or secrets.
    const validMenu = typeof menuHash === 'string' && /^[a-f0-9]{16}$/.test(menuHash) &&
      typeof key === 'string' && /^[1-9]$/.test(key);
    const menu = ['menu-key', 'menu-key-intent'].includes(kind) && validMenu ? { kind, menuHash, key } : {};
    const question = kind === 'hermes-question' && validMenu && basis === 'operator_reply' &&
      ['hermes', 'peer'].includes(scope) && actor?.scope === 'hermes' &&
      typeof actor.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(actor.id)
      ? { kind, menuHash, key, basis, actor: { scope: 'hermes', id: actor.id } } : {};
    return this.enqueue({ ts: new Date(this.now()).toISOString(), scope, actorId, method, path: route, ...(chat ? { chat } : {}), status, ...(basis === 'telegram_totp' ? { basis } : {}), ...menu, ...question });
  }
  appendTool({ actorId = null, tool, chat, host, status, ms, basis, choice, reason }) {
    // RPC fields are caller-controlled. Never let an unknown name or invalid
    // identifier smuggle prompt text, credentials, or forged lines into audit.
    const safeTool = typeof tool === 'string' && /^cockpit_[a-z_]{1,40}$/.test(tool) ? tool : 'unknown';
    const safeActor = typeof actorId === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(actorId) ? actorId : null;
    const safeChat = typeof chat === 'string' && /^(?:(?:mini|laptop):)?ck-[a-z0-9-]{1,40}$/.test(chat) ? chat : undefined;
    return this.enqueue({ ts: new Date(this.now()).toISOString(), scope: 'hermes', actorId: safeActor, tool: safeTool,
      ...(safeChat ? { chat: safeChat } : {}),
      ...(safeTool === 'cockpit_auto_restart' && typeof reason === 'string' ? { reason: reason.slice(0, 240) } : {}), ...(['mini', 'laptop'].includes(host) ? { host } : {}),
      ...(safeTool === 'cockpit_approve' && ['autonomous', 'operator_reply'].includes(basis) ? { basis } : {}),
      ...(safeTool === 'cockpit_approve' && typeof choice === 'string' && /^[1-9]$/.test(choice) ? { choice } : {}),
      status: ['ok', 'error', 'rate_limited', 'invalid', 'aborted'].includes(status) ? status : 'error',
      ms: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0 });
  }
  rateLimited() {
    this.rateLimitedCount = (this.rateLimitedCount || 0) + 1;
    if (!this.rateTimer) {
      this.rateTimer = setInterval(() => { this.flushRateLimited().catch(() => {}); }, this.summaryMs);
      this.rateTimer.unref();
    }
  }
  flushRateLimited() {
    if (!this.rateLimitedCount) return this.queue;
    const count = this.rateLimitedCount; this.rateLimitedCount = 0;
    return this.enqueue({ ts: new Date(this.now()).toISOString(), scope: 'hermes', kind: 'rate_limited', count });
  }
  unauth(route) {
    this.unauthCount++;
    // Bound memory even if an attacker sends a different path for every request.
    const key = this.unauthPaths.has(route) || this.unauthPaths.size < 100 ? route : '/:other';
    this.unauthPaths.set(key, (this.unauthPaths.get(key) || 0) + 1);
    if (!this.summaryTimer) {
      this.summaryTimer = setInterval(() => { this.flushUnauth().catch(() => {}); }, this.summaryMs);
      this.summaryTimer.unref();
    }
  }
  flushUnauth() {
    if (!this.unauthCount) return this.queue;
    const record = { ts: new Date(this.now()).toISOString(), kind: 'unauth', count: this.unauthCount,
      paths: Object.fromEntries([...this.unauthPaths].sort((a, b) => b[1] - a[1]).slice(0, 5)) };
    this.unauthCount = 0; this.unauthPaths.clear();
    return this.enqueue(record);
  }
  enqueue(record) {
    const line = JSON.stringify(record) + '\n';
    const write = this.queue.then(() => withAuditLock(this.file, async () => {
      let size = 0;
      try { size = (await fs.promises.stat(this.file)).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (size && size + Buffer.byteLength(line) > this.maxBytes) {
        for (let generation = 5; generation >= 1; generation--) {
          const source = generation === 1 ? this.file : `${this.file}.${generation - 1}`;
          try { await fs.promises.rename(source, `${this.file}.${generation}`); await fs.promises.chmod(`${this.file}.${generation}`, 0o600); }
          catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
      }
      const handle = await fs.promises.open(this.file, 'a', 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(line);
        if (record.kind === 'menu-key-intent' || record.kind === 'menu-key') await handle.sync();
      } finally { await handle.close(); }
    }));
    this.queue = write.catch(e => { console.error('Cockpit audit write failed:', e.code || e.message); });
    return write;
  }
}
module.exports = { withStoreLock, TokenStore, AuditLog, isCanonicalLabel, authScope, principalOf, hashSecret, hashesEqual, tokenEquals };
