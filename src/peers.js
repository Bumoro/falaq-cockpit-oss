'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { request } = require('./client');
const { SENDER_WINDOW } = require('./peer-replay');
const { withStoreLock } = require('./security');
const FORWARD_ROUTES = [
  ['GET', '/api/sessions'], ['GET', '/api/chats'],
  ['GET', '/api/chats/:name/screen'], ['GET', '/api/chats/:name/cursor'],
  ['GET', '/api/chats/:name/messages'], ['GET', '/api/chats/:name/transcript'],
  ['GET', '/api/chats/:name/mcp'],
  ['POST', '/api/chats'], ['POST', '/api/chats/:name/input'],
  ['POST', '/api/chats/:name/approve'], ['POST', '/api/chats/:name/menu-key'],
  ['POST', '/api/chats/:name/wrap'],
  ['POST', '/api/chats/:name/resume'], ['DELETE', '/api/chats/:name'],
  ['GET', '/api/approvals/:id'], ['DELETE', '/api/approvals/:id'],
];
const SYSTEM_READ_ROUTES = [['GET', '/api/events-hermes']];
const RESERVED_ALIASES = new Set(['local', 'queue', 'fleet', 'peers']);
const ALIAS = /^[a-z][a-z0-9-]{0,15}$/;
const credentials = new WeakMap();
const refusal = (status, error) => ({ status, body: { error }, headers: {} });
function tokenFile(stateDir, file, { locked = false } = {}) {
  try {
    if (typeof file !== 'string' || !file || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return null;
    const root = fs.realpathSync(stateDir), real = fs.realpathSync(path.resolve(root, file));
    if (!real.startsWith(root + path.sep)) return null;
    if (locked) return withStoreLock(real, () => tokenFile(stateDir, file));
    const stat = fs.statSync(real);
    if (!stat.isFile() || (stat.mode & 0o077)) return null;
    const token = fs.readFileSync(real, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    return { token, ino: stat.ino, mtimeMs: stat.mtimeMs, file };
  } catch (_) { return null; }
}
// Credentials remain private; initialization reads them under their file locks.
function loadPeerConfig(config = {}, stateDir, { readCredentials = true } = {}) {
  const entries = Array.isArray(config.peers) ? config.peers : [], seen = new Set();
  const missingHost = !config.hostId;
  return entries.map((entry, index) => {
    entry = entry && typeof entry === 'object' ? entry : {};
    const row = { alias: typeof entry.alias === 'string' && ALIAS.test(entry.alias) ? entry.alias : `(invalid peer ${index + 1})`, status: 'offline', lastSeenAt: null };
    let reason;
    if (missingHost) reason = 'hostId must be set when peers are configured';
    else if (!ALIAS.test(config.hostId)) reason = 'invalid hostId';
    else if (index >= 4) reason = 'at most 4 peers may be configured';
    else if (!ALIAS.test(entry.alias || '')) reason = 'invalid peer alias';
    else if (RESERVED_ALIASES.has(entry.alias)) reason = 'reserved peer alias';
    else if (entry.alias === config.hostId) reason = 'peer alias must differ from hostId';
    else if (seen.has(entry.alias)) reason = 'duplicate peer alias';
    seen.add(entry.alias);
    if (!reason) {
      try {
        const url = new URL(entry.url);
        if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
        row.url = url.origin;
      } catch (_) { reason = 'invalid peer URL'; }
    }
    const credential = !reason && readCredentials && tokenFile(stateDir, entry.tokenFile, { locked: true });
    if (!reason && readCredentials && !credential) {
      credentials.set(row, { file: entry.tokenFile });
      reason = 'token file missing or permissions too open';
    }
    if (reason) Object.assign(row, { status: 'disabled', lastError: reason });
    else if (readCredentials) credentials.set(row, credential);
    return row;
  });
}
function checkPeerBody(route, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal(400, 'expected a JSON object');
  let encoded;
  try { encoded = JSON.stringify(body); } catch (_) { return refusal(400, 'invalid JSON body'); }
  if (Buffer.byteLength(encoded, 'utf8') > 100000) return refusal(413, 'request body too large for peer');
  if (body.queue === true) return refusal(400, "queue:true is only available on the chat's own host");
  if (body.forceAppend === true) return refusal(400, 'forceAppend is not allowed for peer');
  if (route === '/api/chats') {
    if (body.prompt !== undefined && typeof body.prompt !== 'string') return refusal(400, 'prompt must be a string');
    if (typeof body.prompt === 'string' && Buffer.byteLength(body.prompt) > 4096) return refusal(413, 'peer prompt exceeds 4 KB');
    for (const [field, limit] of Object.entries({ title: 200, model: 64, effort: 64, provider: 64 })) {
      if (body[field] !== undefined && (typeof body[field] !== 'string' || body[field].length > limit)) return refusal(400, `${field} must be a string of at most ${limit} characters`);
    }
  }
  if (route.endsWith('/input')) {
    if (body.mode !== undefined && body.mode !== 'paste') return refusal(400, 'invalid input mode');
    if (body.text !== undefined && typeof body.text !== 'string') return refusal(400, 'text must be a string');
  }
  if (route.endsWith('/input') && typeof body.text === 'string') {
    if (body.mode === 'paste' && Buffer.byteLength(body.text) > 32768) return refusal(413, 'too long');
    if (body.mode === undefined && body.text.replace(/[\r\n]+/g, ' ').length > 4000) return refusal(413, 'text exceeds 4000 characters; use paste mode');
  }
  return null;
}
function actor(value) {
  if (!value || !['ui', 'hermes'].includes(value.scope) || (value.scope !== 'ui' && (typeof value.id !== 'string' || !value.id))) throw new TypeError('requestedBy is required');
}
function matchRoute(method, route, system = false) {
  if (typeof route !== 'string') return null;
  return [...FORWARD_ROUTES, ...(system ? SYSTEM_READ_ROUTES : [])].find(([m, pattern]) => m === method && new RegExp('^' + pattern.replace(':name', 'ck-[a-z0-9-]{1,40}').replace(':id', '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}') + '$').test(route));
}
function queryString(pattern, query) {
  const params = new URLSearchParams();
  if (query === undefined) return '';
  if (!query || typeof query !== 'object' || Array.isArray(query)) return null;
  for (const [key, value] of Object.entries(query)) {
    const allowed = pattern === '/api/chats' ? ['closed'] : pattern.endsWith('/screen') ? ['lines'] : /\/(messages|transcript)$/.test(pattern) ? ['path'] : pattern === '/api/events-hermes' ? ['since', 'epoch', 'limit'] : pattern.endsWith('/mcp') ? ['view', 'last', 'owned', 'hide', 'sent', 'questions', 'chatCreatedAt'] : [];
    if (!allowed.includes(key)) continue;
    const str = String(value);
    let valid = false;
    if (pattern === '/api/chats') valid = key === 'closed' && str === '1';
    if (pattern.endsWith('/screen')) valid = key === 'lines' && /^\d+$/.test(str) && Number(str) >= 1 && Number(str) <= 500;
    if (pattern.endsWith('/messages') || pattern.endsWith('/transcript')) valid = key === 'path' && typeof value === 'string' && value.length <= 1024;
    if (pattern === '/api/events-hermes') valid = (key === 'since' && /^\d+$/.test(str) && Number.isSafeInteger(Number(str))) || (key === 'epoch' && typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value)) || (key === 'limit' && /^\d+$/.test(str) && Number(str) >= 1 && Number(str) <= 100);
    if (pattern.endsWith('/mcp')) valid = (key === 'view' && ['status', 'read', 'state'].includes(str)) ||
      (key === 'chatCreatedAt' && /^\d+$/.test(str) && Number.isSafeInteger(Number(str)) && Number(str) > 0) ||
      (key === 'last' && /^\d+$/.test(str) && Number(str) >= 1 && Number(str) <= 10) ||
      (['owned', 'hide', 'questions'].includes(key) && ['0', '1'].includes(str)) ||
      (key === 'sent' && (str === '' || (str.length <= 849 && str.split(',').every(hash => /^[a-f0-9]{16}$/.test(hash)))));
    if (!valid) return null;
    params.set(key, str);
  }
  const text = params.toString();
  return text ? '?' + text : '';
}
function header(headers, name) {
  if (headers?.get) return headers.get(name);
  const entry = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry ? entry[1] : undefined;
}
function createPeers({ stateDir, config = {}, hostId = config.hostId || 'local', now = Date.now, fetchImpl, buildLocal = () => ({ sessions: [], chats: [] }), timeouts = {}, logger = console, loadConfig } = {}) {
  const peers = new EventEmitter();
  // Construction validates only metadata; credentials and durable queues belong to
  // the primary bind winner and are loaded synchronously by start().
  let states = loadPeerConfig(config, stateDir, { readCredentials: false });
  let started = false, timer, lastConsumerAt = -Infinity;
  function initializeStates() { for (const state of states) Object.assign(state, { cache: { sessions: [], chats: [], at: null }, failures: 0, nextPollAt: 0, polling: false, checkedAt: null, credentialGeneration: 0, skews: [] }); }
  // Target clock minus ours, from the Date header of every response (median of the last 5).
  // Samples older than 10 minutes are dropped; a peer that goes offline starts over (see transition).
  const SKEW_TTL = 10 * 60 * 1000;
  const recentSkews = state => state.skews.filter(sample => now() - sample.at >= 0 && now() - sample.at < SKEW_TTL);
  function recordSkew(state, date) { const at = Date.parse(date); if (!Number.isFinite(at)) return; state.skews = [...recentSkews(state).slice(-4), { at: now(), skew: at - now() }]; }
  function peerSkew(state) { const sorted = recentSkews(state).map(sample => sample.skew).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; }
  initializeStates();
  function touch() { lastConsumerAt = now(); }
  function transition(state, status, error) {
    const prev = state.status;
    state.status = status;
    state.checkedAt = now();
    if (error) state.lastError = error.slice(0, 200); else delete state.lastError;
    if (status === 'auth_error') state.nextPollAt = now() + 60000;
    // A peer that drops may wake with a stepped clock: forget its offset when it goes offline,
    // so the wake-up response's fresh sample is the one used.
    if (status === 'offline' && prev !== 'offline') state.skews = [];
    if (status !== prev) peers.emit('status', { alias: state.alias, status, prev, at: new Date(now()).toISOString() });
  }
  function refreshToken(state) {
    const old = credentials.get(state);
    if (!old) return null;
    // Revalidate the realpath and permissions, including atomic rotations.
    const fresh = tokenFile(stateDir, old.file);
    if (!fresh) {
      if (old.token) { state.credentialGeneration++; delete state.selfId; delete state.credentialId; credentials.set(state, { file: old.file }); }
      transition(state, 'disabled', 'token file missing or permissions too open'); return null;
    }
    if (fresh.token !== old.token) { state.credentialGeneration++; delete state.selfId; delete state.credentialId; }
    credentials.set(state, fresh);
    if (state.status === 'disabled') { transition(state, 'offline'); state.nextPollAt = 0; }
    return credentials.get(state).token;
  }
  function classify(state, result, whoami = false) {
    if (result.status === 401 || (result.status === 403 && (whoami || String(header(result.headers, 'X-Cockpit-Peer-Api')) !== '1'))) transition(state, 'auth_error', 'peer authentication failed');
    else if (result.status === 403) { state.lastSeenAt = new Date(now()).toISOString(); return; } // A target policy refusal does not change peer health.
    else if (String(header(result.headers, 'X-Cockpit-Peer-Api')) !== '1') transition(state, 'version_mismatch', 'peer API version mismatch');
    else if (whoami && result.status === 200 && result.body?.scope !== 'peer') transition(state, 'auth_error', 'peer credential has wrong scope');
    else if (whoami && result.status === 200 && (typeof result.body?.id !== 'string' || !result.body.id)) transition(state, 'version_mismatch', 'invalid peer identity');
    else transition(state, 'online');
    if (state.status === 'online') state.lastSeenAt = new Date(now()).toISOString();
  }
  function exposed(state) {
    return { alias: state.alias, status: state.status, lastSeenAt: state.lastSeenAt, ...(queue.lastError || state.lastError ? { lastError: state.lastError || queue.lastError } : {}), ...(queue.lastError ? { queueError: queue.lastError } : {}), ...(state.selfId ? { selfId: state.selfId } : {}), queued: queue.pendingCount(state.alias) };
  }
  async function send(state, options, timeoutMs, queueDrain = false) {
    if (!started) throw new Error('peers not started');
    let bearer = refreshToken(state);
    if (!bearer) return refusal(502, `${state.alias} disabled`);
    let generation = state.credentialGeneration;
    try {
      let identityAttempts = 0;
      while (!state.selfId && options.route !== '/api/whoami') {
        if (++identityAttempts > 3) return refusal(502, 'peer identity could not be established');
        const probeGeneration = state.credentialGeneration;
        const identity = await send(state, { route: '/api/whoami' }, timeouts.poll ?? 8000);
        // Bind the next attempt to the current credential, even if another probe won.
        bearer = refreshToken(state);
        if (!bearer) return refusal(502, `${state.alias} disabled`);
        if (probeGeneration !== state.credentialGeneration) continue;
        if (state.status !== 'online') return refusal(502, `${state.alias} ${state.status}`);
        if (identity.status !== 200) return identity;
      }
      generation = state.credentialGeneration;
      // Identity probes can consume the remaining replay window. Check again at
      // the last point before sending a mutation.
      if (options.idempotencyKey && (!Number.isFinite(options.firstAttemptAt) || now() >= options.firstAttemptAt + SENDER_WINDOW)) return refusal(409, 'outcome unknown');
      if (options.idempotencyKey && !queue.bindPrincipal(options.idempotencyKey, state.selfId)) return refusal(409, 'outcome unknown');
      const sendHeaders = options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey, 'X-Cockpit-First-Attempt-At': String(options.firstAttemptAt) } : {};
      // A tap's deadline goes out absolute in the target's clock, so a frozen or slow target still
      // refuses it late; waiting never outlasts it. Without a known clock offset, refuse, don't guess.
      if (options.deadline != null) {
        const remaining = options.deadline - now();
        if (remaining <= 0) return refusal(409, 'request expired');
        const skew = peerSkew(state);
        if (skew === null) return refusal(409, 'peer clock unknown, try again');
        sendHeaders['X-Ck-Deadline-Target'] = String(options.deadline + skew);
        timeoutMs = Math.min(timeoutMs, remaining);
      }
      const result = await request(state.url, null, options.route, { method: options.method || 'GET', body: options.method && options.method !== 'GET' ? options.body : undefined, bearer, rawStatus: true, headers: sendHeaders, timeoutMs, fetchImpl });
      if (String(header(result.headers, 'X-Cockpit-Peer-Api')) === '1') recordSkew(state, header(result.headers, 'date'));
      refreshToken(state);
      const current = generation === state.credentialGeneration;
      if (!current && queueDrain && (result.status === 401 || (result.status === 403 && String(header(result.headers, 'X-Cockpit-Peer-Api')) !== '1'))) return refusal(502, 'peer credential changed during request');
      // Stable target principals preserve deduplication across rotation. Generation
      // checks protect identity and health only; completed outcomes remain valid.
      if (current) classify(state, result, options.route === '/api/whoami');
      // A hostile peer must not reflect our bearer through a response body/header.
      const encoded = JSON.stringify(result.body);
      if (encoded?.includes(bearer)) return refusal(502, 'invalid peer response');
      if (current && options.route === '/api/whoami' && state.status === 'online' && result.status === 200) {
        state.credentialId = result.body.id;
        state.selfId = typeof result.body.label === 'string' && result.body.label.trim() && result.body.label.length <= 200
          ? `${result.body.scope}:${result.body.label}` : result.body.id;
      }
      const headers = { 'X-Cockpit-Host': state.alias };
      for (const key of ['Content-Type', 'Retry-After']) {
        const value = header(result.headers, key);
        if (typeof value === 'string' && !value.includes(bearer)) headers[key] = value;
      }
      return { status: result.status, body: result.body, headers };
    } catch (error) {
      if (error.code === 'QUEUE_UNAVAILABLE') return refusal(503, 'queue unavailable');
      refreshToken(state);
      if (generation === state.credentialGeneration) transition(state, 'offline', error.code === 'timeout' || error.timeout ? 'peer timeout' : 'peer unreachable');
      const safe = new Error('peer unreachable');
      safe.timeout = error.code === 'timeout' || error.timeout === true;
      throw safe;
    }
  }
  const { createQueue } = require('./peer-queue');
  const queue = createQueue({ stateDir, now, checkPeerBody, touch, emit: (...args) => peers.emit(...args), send: async (alias, item) => {
    const state = states.find(p => p.alias === alias);
    if (!state || state.status !== 'online') return refusal(503, 'peer unavailable');
    return send(state, item, timeouts.mutation ?? 25000, true);
  } });
  async function poll(state) {
    if (!started || state.polling) return;
    if (!refreshToken(state)) return;
    if (now() < state.nextPollAt || !(now() - lastConsumerAt < 600000 || queue.hasPending(state.alias))) return;
    state.polling = true;
    let generation = state.credentialGeneration;
    try {
      if (!state.selfId || state.status !== 'online') {
        const identity = await send(state, { route: '/api/whoami' }, timeouts.poll ?? 8000);
        if (generation !== state.credentialGeneration || state.status !== 'online' || identity.status !== 200) return;
      }
      generation = state.credentialGeneration;
      const sessions = await send(state, { route: '/api/sessions' }, timeouts.poll ?? 8000);
      if (state.status !== 'online' || generation !== state.credentialGeneration) return;
      generation = state.credentialGeneration;
      const chats = await send(state, { route: '/api/chats?closed=1' }, timeouts.poll ?? 8000);
      if (state.status !== 'online' || generation !== state.credentialGeneration) return;
      if (sessions.status !== 200 || chats.status !== 200 || !Array.isArray(sessions.body) || !Array.isArray(chats.body)) throw new Error('invalid peer listing');
      state.cache = { sessions: sessions.body, chats: chats.body, at: now() };
      state.failures = 0;
      await queue.drain(state.alias);
    } catch (error) { if (generation === state.credentialGeneration && error.code !== 'QUEUE_UNAVAILABLE' && !['auth_error', 'version_mismatch', 'disabled'].includes(state.status)) transition(state, 'offline', 'peer unreachable'); }
    finally {
      if (generation === state.credentialGeneration && state.status !== 'online') state.failures++;
      state.nextPollAt = now() + (state.status === 'auth_error' || state.failures >= 3 ? 60000 : 5000);
      state.polling = false;
    }
  }
  async function tick() { await Promise.all(states.map(poll)); }
  function offline(state) { return { status: 503, body: { error: `${state.alias} offline`, host: state.alias, lastSeenAt: state.lastSeenAt }, headers: {} }; }
  async function forward(alias, options) {
    touch();
    // This attestation comes from the authenticated adapter, never the request
    // body. Refuse automation before any credential lookup or outbound request.
    const menuKey = options?.method === 'POST' && matchRoute('POST', options.route)?.[1] === '/api/chats/:name/menu-key';
    if (menuKey && options?.requestedBy?.scope !== 'ui') return refusal(403, 'human UI required');
    actor(options?.requestedBy);
    const { method = 'GET', route, query, body, requestedBy } = options;
    const row = matchRoute(method, route);
    if (!row) return refusal(403, 'not forwardable');
    if (requestedBy.scope === 'hermes' && (/\/(screen|cursor|transcript|messages)$/.test(route) || (method === 'DELETE' && row[1] === '/api/approvals/:id'))) return refusal(403, 'not available to hermes');
    const qs = queryString(row[1], query);
    if (qs === null) return refusal(400, 'invalid peer query');
    if (method === 'POST') { const invalid = checkPeerBody(route, body || {}); if (invalid) return invalid; }
    if (options.idempotencyKey !== undefined && (typeof options.idempotencyKey !== 'string' || !options.idempotencyKey.trim() || options.idempotencyKey.length > 200)) return refusal(400, 'invalid Idempotency-Key');
    const state = states.find(p => p.alias === alias);
    if (!state) return refusal(404, 'unknown peer');
    if (started) refreshToken(state);
    const blocked = () => ['auth_error', 'version_mismatch', 'disabled'].includes(state.status);
    if (blocked()) return { ...refusal(502, `${alias} ${state.status}`), body: { error: `${alias} ${state.status}`, host: alias } };
    // Persist the scoped key once; older journal retries must retain their original target key.
    const digest = value => crypto.createHash('sha256').update(value).digest('hex');
    const idempotencyKey = method === 'GET' ? undefined : `${requestedBy.scope}:${digest(requestedBy.id || '')}:${digest(options.idempotencyKey ?? crypto.randomUUID())}`;
    const queueable = options.noQueue !== true && method === 'POST' && (route === '/api/chats' || route.endsWith('/input')) && body?.checkOnly !== true;
    // Preserve plain-input limits/line collapse while using the target's draft-safe paste guard.
    const forwardedBody = menuKey
      ? { ...body, requestedBy: { scope: 'ui' } }
      : method === 'POST' && route === '/api/chats' && body?.provider === 'codex'
      ? { ...body, createdBy: requestedBy.scope === 'hermes' ? { scope: 'hermes', id: requestedBy.id } : { scope: 'ui' } }
      : method === 'POST' && route.endsWith('/input') && body?.mode === undefined && typeof body.text === 'string'
      ? { ...body, text: body.text.replace(/[\r\n]+/g, ' '), mode: 'paste' } : body;
    // Consent belongs to this forwarder, never to the target's input policy.
    const targetBody = forwardedBody && { ...forwardedBody };
    if (targetBody) delete targetBody.queueOnBusy;
    const item = { alias, method, route, body: targetBody || {}, idempotencyKey, requestedBy };
    if (!started) return offline(state);
    if (idempotencyKey) {
      try { item.firstAttemptAt = queue.firstAttempt(alias, idempotencyKey); }
      catch (error) {
        if (error.code !== 'QUEUE_UNAVAILABLE') throw error;
        return refusal(503, 'queue unavailable');
      }
      if (!Number.isFinite(item.firstAttemptAt) || now() >= item.firstAttemptAt + SENDER_WINDOW) return refusal(409, 'outcome unknown');
    }
    // Only an explicit "Queue it" (queueOnBusy on /input) consents to later delivery. Every other
    // phone tap must land before its deadline and is never queued, on any path.
    const deadline = options.deadline != null && !(route.endsWith('/input') && body?.queueOnBusy === true) ? options.deadline : null;
    if (deadline !== null && now() >= deadline) return refusal(409, 'request expired');
    if (state.status === 'offline' && (state.checkedAt === null || now() - state.checkedAt >= 5000)) {
      const probeMs = timeouts.poll ?? 8000;
      try { await send(state, { route: '/api/whoami' }, deadline === null ? probeMs : Math.max(1, Math.min(probeMs, deadline - now()))); } catch (_) {}
      if (blocked()) return refusal(502, `${alias} ${state.status}`);
    }
    if (queueable && route.endsWith('/input') && queue.hasInputLane(alias, route)) {
      if (deadline !== null) return { status: 409, body: { error: 'busy', host: alias }, headers: {} };
      return queue.enqueue(item, state.status === 'online' ? 'queued behind earlier input' : `${alias} offline`);
    }
    if (state.status === 'offline') return queueable && deadline === null ? queue.enqueue(item) : offline(state);
    try {
      const response = await send(state, { ...item, route: route + qs, deadline }, method === 'GET' ? timeouts.read ?? 10000 : timeouts.mutation ?? 25000);
      if (queueable && deadline === null && response.status === 429) return queue.enqueue(item, response.body?.error || 'peer request capacity full');
      if (queueable && route.endsWith('/input') && requestedBy.scope === 'ui' && body?.queueOnBusy === true
        && response.status === 409 && response.body?.error === 'busy'
        && !Object.prototype.hasOwnProperty.call(response.body, 'detail')) return queue.enqueue(item, 'target busy');
      return response;
    } catch (error) {
      if (queueable && deadline === null) return queue.enqueue(item);
      if (error.timeout) return { status: 504, body: { error: method === 'GET' ? `${alias} timeout` : 'peer outcome unknown; refresh before retrying', host: alias }, headers: {} };
      return offline(state);
    }
  }
  async function read(alias, options) {
    touch();
    const { route, query, requestedBy, timeoutMs = 10000 } = options || {};
    if (requestedBy !== undefined) actor(requestedBy);
    const row = matchRoute('GET', route, requestedBy === undefined);
    if (!row) return refusal(403, 'not forwardable');
    if (requestedBy?.scope === 'hermes' && /\/(screen|cursor|transcript|messages)$/.test(route)) return refusal(403, 'not available to hermes');
    const qs = queryString(row[1], query);
    if (qs === null) return refusal(400, 'invalid peer query');
    const state = states.find(p => p.alias === alias);
    if (!state) return refusal(404, 'unknown peer');
    if (started) refreshToken(state);
    if (state.status === 'disabled' || state.status === 'version_mismatch' || (state.status === 'auth_error' && now() < state.nextPollAt)) return refusal(502, `${alias} ${state.status}`);
    return send(state, { route: route + qs }, Math.max(1, Math.min(10000, Number(timeoutMs) || 10000)));
  }
  Object.assign(peers, { hostId, touch, queue, forward, request: read,
    list() { touch(); return states.map(exposed); },
    // Kept out of list() and fleet(), which reach MCP and Hermes: only the human UI adapter asks. The URL was
    // checked on load: an https origin, or http on this machine.
    pageUrl(alias) { return states.find(state => state.alias === alias)?.url || null; },
    // The remote half of fleet() as a change fingerprint, without fleet()'s local sessions build.
    remoteFingerprint() {
      const dropPollStamps = (key, value) => key.startsWith('__cockpit') ? undefined : value;
      const hostWithoutLastSeen = state => { const { lastSeenAt, ...host } = exposed(state); return host; };
      return JSON.stringify(states.map(state => [hostWithoutLastSeen(state), state.cache.sessions, state.cache.chats]), dropPollStamps);
    },
    fleet({ closed = false } = {}) {
      touch();
      const local = buildLocal({ closed });
      const fleet = { hosts: [{ alias: hostId, local: true, status: 'online' }], sessions: (local.sessions || []).map(row => ({ ...row, host: hostId })), chats: (local.chats || []).filter(row => closed || !row.closed).map(row => ({ ...row, host: hostId })) };
      for (const state of states) {
        const stale = state.status !== 'online' || state.cache.at === null || now() - state.cache.at > 15000;
        const { queued, ...host } = exposed(state);
        fleet.hosts.push({ ...host, local: false, stale });
        const add = row => ({ ...row, host: state.alias, ...(stale ? { stale: true } : {}) });
        fleet.sessions.push(...state.cache.sessions.map(add));
        fleet.chats.push(...state.cache.chats.filter(row => closed || !row.closed).map(row => {
          // Backfill only the fleet projection for legacy ownership proven by the
          // current credential. Preserve the original creator id and cached row.
          const owner = row.createdBy;
          if (state.selfId && owner?.scope === 'peer' && !owner.principal && owner.id === state.credentialId) {
            row = { ...row, createdBy: { ...owner, principal: state.selfId } };
          }
          return add(row);
        }));
      }
      return fleet;
    },
    start() {
      if (started) return;
      // The bind winner already loaded CONFIG under its writer lock.
      if (loadConfig) config = loadConfig();
      states = loadPeerConfig(config, stateDir);
      if (loadConfig) { hostId = config.hostId || 'local'; peers.hostId = hostId; }
      initializeStates();
      queue.start(); started = true;
      if (states.length && !config.hostId) logger.warn('[peers] hostId must be set when peers are configured');
      else for (const state of states.filter(p => p.status === 'disabled')) logger.warn(`[peers] ${state.alias}: ${state.lastError}`);
      timer = setInterval(() => { tick().catch(() => {}); }, 5000); timer.unref();
      tick().catch(() => {});
    },
    stop() { started = false; clearInterval(timer); queue.stop?.(); },
    // Deterministic scheduler seam for tests and explicit consumer refreshes.
    poll: tick,
  });
  return peers;
}
module.exports = { createPeers, loadPeerConfig, checkPeerBody, FORWARD_ROUTES, SYSTEM_READ_ROUTES, RESERVED_ALIASES };
