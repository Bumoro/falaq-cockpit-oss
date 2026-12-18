// Target-only peer policy and durable retry protection. No outbound federation here.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { TokenStore, principalOf, withStoreLock } = require('./security');
const { TARGET_RETENTION, SENDER_WINDOW } = require('./peer-replay');
const HOUR = 60 * 60 * 1000;
const keyId = (actorId, key) => crypto.createHash('sha256').update(JSON.stringify([actorId, key])).digest('hex');

function writePrivate(file, rows, beforeRename) {
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' });
    const fd = fs.openSync(temp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (beforeRename) beforeRename(temp);
    fs.renameSync(temp, file);
    // Node exposes fsync, but no portable F_FULLFSYNC binding on macOS.
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally { try { fs.unlinkSync(temp); } catch (_) {} }
}
function workspaceBody(stateDir, body) {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8')); } catch (_) {}
  const workspaces = config.peerPolicy && config.peerPolicy.workspaces;
  const alias = body && body.cwd;
  if (typeof alias !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(alias) ||
      !workspaces || !Object.hasOwn(workspaces, alias) || typeof workspaces[alias] !== 'string') {
    throw Object.assign(new Error('peer cwd must be an allowed workspace alias'), { statusCode: 403 });
  }
  const cwd = workspaces[alias].replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(cwd)) throw Object.assign(new Error('peer workspace must resolve to an absolute path'), { statusCode: 403 });
  return { ...body, cwd, namePrefix: 'ck-h-' };
}

class MutationLimit {
  constructor({ now = Date.now } = {}) { this.now = now; this.windows = new Map(); }
  take(id) {
    const now = this.now();
    for (const [key, times] of this.windows) {
      while (times.length && now - times[0] >= 60000) times.shift();
      if (!times.length) this.windows.delete(key);
    }
    let times = this.windows.get(id);
    if (!times) { times = []; this.windows.set(id, times); }
    if (times.length >= 60) return Math.max(1, Math.ceil((60000 - (now - times[0])) / 1000));
    times.push(now);
    return 0;
  }
}

class IdempotencyStore {
  constructor(stateDir, { now = Date.now, beforeMigrationRename } = {}) {
    this.file = path.join(stateDir, 'idempotency.json'); this.now = now; this.running = new Map();
    this.stateDir = stateDir; this.beforeMigrationRename = beforeMigrationRename;
  }
  // Only the primary bind winner calls initialize; constructing a contender is read-only.
  initialize() {
    return withStoreLock(this.file, () => {
      // Migrate the whole ledger atomically before accepting requests. Registry history
      // includes revoked/rotated credentials; never resolve through the active bearer.
      const rows = this.readAll();
      const tokenStore = new TokenStore(this.stateDir);
      const tokens = withStoreLock(tokenStore.file, () => tokenStore.list());
      let changed = false;
      for (const row of rows) {
        if (typeof row.actorId !== 'string' || row.actorId.startsWith('peer:')) continue;
        const token = tokens.find(token => token.id === row.actorId && token.scope === 'peer');
        if (!token || !principalOf(token)) continue;
        row.legacyId = row.actorId;
        row.actorId = principalOf(token);
        changed = true;
      }
      if (changed) writePrivate(this.file, rows, this.beforeMigrationRename);
    });
  }
  readAll() {
    let rows;
    try { rows = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    if (!Array.isArray(rows)) throw new Error('invalid idempotency store');
    return rows;
  }
  read() {
    // Capacity never overrides retention; unknown outcomes never expire.
    return this.readAll().filter(row => !row.response || this.now() - row.createdAt < TARGET_RETENTION);
  }
  // Phase 3b fix-up 5: callers pass a stable principal; the historical actorId
  // storage field now holds that principal for both reservations and the cap.
  async begin(actorId, key, method, route, body, { firstAttemptAt } = {}) {
    if (typeof key !== 'string' || !key.trim() || key.length > 200) {
      throw Object.assign(new Error('invalid Idempotency-Key'), { statusCode: 400 });
    }
    // Persist hashes, never request credentials or prompt text.
    const id = keyId(actorId, key);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([method, route, body])).digest('hex');
    const result = withStoreLock(this.file, () => {
      const rows = this.read();
      const matches = rows.filter(row => row.actorId === actorId &&
        (row.id === id || (row.legacyId && row.id === keyId(row.legacyId, key))));
      // An orphan credential cannot be attributed safely, so its retained key
      // blocks every principal. No plaintext key is needed for this comparison.
      const orphan = rows.find(row => !row.actorId?.startsWith('peer:') &&
        row.actorId !== actorId && row.id === keyId(row.actorId, key));
      if (orphan) throw Object.assign(new Error('request outcome unknown; inspect the chat before retrying'), { statusCode: 409 });
      const prior = matches.find(row => !row.response) || matches[0];
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Object.assign(new Error('Idempotency-Key already used for another request'), { statusCode: 409 });
        if (prior.response) return { replay: prior.response };
        if (this.running.has(prior.id)) return { pending: this.running.get(prior.id).promise };
        // A crash between the side effect and its recorded result must never cause a second send.
        throw Object.assign(new Error('request outcome unknown; inspect the chat before retrying'), { statusCode: 409 });
      }
      // This sender timestamp can only refuse an unknown key, never grant replay.
      if (firstAttemptAt !== undefined && (!Number.isFinite(Number(firstAttemptAt)) ||
          this.now() - Number(firstAttemptAt) > TARGET_RETENTION - HOUR)) {
        throw Object.assign(new Error('replay window expired'), { statusCode: 409 });
      }
      const capExempt = method === 'POST' && /^\/api\/chats\/[^/]+\/approve$/.test(route);
      if (capExempt && rows.filter(row => row.actorId === actorId && row.capExempt).length >= 2000) {
        throw Object.assign(new Error('peer approval capacity full'), { statusCode: 429 });
      }
      if (!capExempt && rows.filter(row => row.actorId === actorId && !row.capExempt).length >= 5000) {
        throw Object.assign(new Error('peer request capacity full'), { statusCode: 429 });
      }
      rows.push({ id, actorId, fingerprint, createdAt: this.now(), ...(capExempt ? { capExempt: true } : {}) });
      writePrivate(this.file, rows); // Reserve durably BEFORE any side effect.
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      this.running.set(id, { promise, resolve });
      return { id };
    });
    return result.pending ? { replay: await result.pending } : result;
  }
  finish(id, response) {
    withStoreLock(this.file, () => {
      const rows = this.read();
      const row = rows.find(item => item.id === id);
      if (!row) throw new Error('idempotency reservation expired');
      row.response = response;
      writePrivate(this.file, rows);
    });
    this.running.get(id)?.resolve(response);
    this.running.delete(id);
  }
  release(id, response) {
    withStoreLock(this.file, () => {
      const rows = this.read();
      if (rows.some(row => row.id === id)) writePrivate(this.file, rows.filter(row => row.id !== id));
    });
    this.running.get(id)?.resolve(response);
    this.running.delete(id);
  }
  inspect() {
    const rows = this.readAll();
    const principals = new Map();
    for (const row of rows) {
      let count = principals.get(row.actorId);
      if (!count) principals.set(row.actorId, count = { principal: row.actorId, total: 0, completed: 0, unknown: 0, oldestAt: row.createdAt });
      count.total++; count[row.response ? 'completed' : 'unknown']++;
      count.oldestAt = Math.min(count.oldestAt, row.createdAt);
    }
    return { total: rows.length, completed: rows.filter(row => row.response).length,
      unknown: rows.filter(row => !row.response).length, principals: [...principals.values()],
      oldestRows: [...rows].sort((a, b) => a.createdAt - b.createdAt).slice(0, 20)
        .map(row => ({ id: row.id, principal: row.actorId, createdAt: row.createdAt, status: row.response ? 'completed' : 'unknown' })) };
  }
  clearCompleted(principal) {
    if (typeof principal !== 'string' || !principal.trim()) throw Object.assign(new Error('principal is required'), { statusCode: 400 });
    return withStoreLock(this.file, () => {
      const rows = this.readAll();
      // Keep an extra hour for lost-response retries in flight and clock steps.
      const retained = rows.filter(row => !(row.actorId === principal && row.response && this.now() - row.createdAt > SENDER_WINDOW + HOUR));
      if (retained.length !== rows.length) writePrivate(this.file, retained);
      return { removed: rows.length - retained.length };
    });
  }
  fail(id) {
    this.running.get(id)?.resolve({ status: 503, body: JSON.stringify({ error: 'request outcome unknown; inspect the chat before retrying' }) });
    this.running.delete(id);
  }
}

function preSideEffectRefusal(pathname, status, bodyText) {
  let body;
  try { body = JSON.parse(bodyText); } catch (_) { return false; }
  if (!body || typeof body.error !== 'string' || Object.hasOwn(body, 'detail')) return false;
  if (pathname.endsWith('/input')) return status === 409 &&
    ['busy', 'approval pending', 'draft present'].includes(body.error);
  if (pathname !== '/api/chats') return false;
  // Enumerate refusals known to precede approval creation or chat launch.
  // Storage/setup/launch failures are deliberately recorded: their outcome may
  // include a side effect even when the request ultimately returns an error.
  if (status === 429) return ['too many pending approvals', 'approval storage limit reached'].includes(body.error);
  if (status === 403) return ['peer cwd must be an allowed workspace alias',
    'peer workspace must resolve to an absolute path'].includes(body.error);
  if (status !== 400) return false;
  return ['unknown permission profile', 'invalid namePrefix', 'invalid provider',
    'invalid model', 'invalid effort', 'invalid chat name',
    'cwd does not exist', 'cwd is not a directory', 'cwd must be under home',
    'codex supports only the dev permission profile', 'ollama supports only the dev permission profile',
    'agy supports only the dev permission profile', 'dispatch requires a git repo cwd and branch',
    'dispatch cwd is not a real git repo', 'dispatch profile unavailable: cockpit source root is not stamped',
    'unsafe profiles-dir path (glob/JSON metacharacter) while resolving non-dev profile',
    'unsafe sessions path (glob/JSON metacharacter) while resolving evidence profile',
    'non-dev safe mode unavailable: cockpit source root is not stamped — run ./install.sh or ./deploy.sh so the source deny floor resolves correctly',
  ].includes(body.error) || body.error.startsWith('non-dev profile template missing/invalid at ') ||
    body.error.startsWith('non-dev profile template failed security validation at ');
}
module.exports = { workspaceBody, MutationLimit, IdempotencyStore, preSideEffectRefusal };
