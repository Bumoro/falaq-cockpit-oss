#!/usr/bin/env node
// server.js — Falaq Agent Dashboard HTTP server
// Zero dependencies — uses Node.js built-in http module

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const chatsMod = require('./chats.js');
const contextMod = require('./context.js');
const usageMod = require('./usage.js');
const modelsMod = require('./models.js');
const watchersMod = require('./watchers.js');
const { buildChecks } = require('./watchers/checks.js');
const codexMod = require('./codex.js');
const codexRollout = require('./codex-rollout');
const ollamaMod = require('./providers/ollama.js');
const ollamaChat = require('./providers/ollama-chat.js');
const antigravityMod = require('./providers/antigravity.js');
const { normalizeProviderSession } = require('./providers/session.js');
const transcriptMod = require('./transcript.js');
const chatFilesMod = require('./chat-files.js');
const SHARED_ASSETS = { '/md.js': ['md.js', 'text/javascript'], '/chat-list.js': ['chat-list.js', 'text/javascript'], '/files-view.js': ['files-view.js', 'text/javascript'], '/files-view.css': ['files-view.css', 'text/css'] };
const agentsMod = require('./agents.js');
const promptReader = require('./prompt-reader.js');
const { segment, promptIsBack } = require('./pane-segments.js');
const autowrapMod = require('./autowrap.js');
const dispatchMod = require('./dispatch.js');
const dispatchTrigger = require('./dispatch/trigger.js');
const dashboardState = require('./dashboard-state.js');
const purposeMod = require('./purpose.js');
const duplicatesMod = require('./duplicates.js');
const updaterMod = require('./updater.js');
const notifyMod = require('./notify.js');
const { HermesEvents, pendingMetadata } = require('./events-hermes.js');
const phase5bTestOptions = require('./event-test-options.js').eventTestOptions();
const { createPairing, isLoopbackHost } = require('./pairing.js');
const securityMod = require('./security.js');
const { createMcpHandler, createCallLimiter } = require('./mcp.js');
const { createPolicyStore, countTodayCreates } = require('./hermes-policy.js');
const { createTools, toolInputHash } = require('./mcp-tools.js');
// Phase 4b: local mutation orchestration and the shared target projection.
const { createHermesActions } = require('./hermes-actions.js');
const { HermesLedger } = require('./hermes-ledger.js');
const { createProjection } = require('./mcp-projection.js');
const peerTarget = require('./peer-target.js');
const { ApprovalsStore } = require('./approvals.js');
const statusSummary = require('./status-summary.js');
const { tokenEquals } = securityMod;
const PORT = parseInt(process.env.AGENT_DASHBOARD_PORT || '3847');
const DIR = __dirname;
for (const file of fs.readdirSync(DIR)) {
  const ck = /^ck-[a-z0-9-]+\.(js|css)$/.exec(file);
  if (ck) SHARED_ASSETS['/' + file] = [file, ck[1] === 'js' ? 'text/javascript' : 'text/css'];
}
const STATE_DIR = process.env.COCKPIT_DIR || DIR;
let CONFIG = {};
let REMOTE_PORT = 0;
const isLocal = req => !!req.socket && req.socket.localPort === PORT && isLoopbackHost(req);
let lastLocalOnlyWarning = -Infinity;

// Host validation blocks DNS rebinding before any route (including /api/token) runs: without it a
// malicious page can rebind its hostname to 127.0.0.1, become same-origin (so the CORS pin never
// applies), read /api/token and POST /api/chats — arbitrary code execution as the user.
//
// Tailscale Serve preserves the client Host, so approved remote hostnames must be allow-listed.
// Local authority requires both the primary listener and a loopback Host. Extra hostnames come
// from config.json `allowedHosts` AND CK_ALLOWED_HOSTS — config.json is the durable one, because the
// SessionStart hook auto-starts start.js without the user's shell env (same reason a custom
// AGENT_DASHBOARD_PORT doesn't stick).
const ALLOWED_HOSTNAMES = new Set();
function initializeConfig() {
  securityMod.withStoreLock(path.join(STATE_DIR, 'config.json'), () => {
    try { CONFIG = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'config.json'), 'utf8')); } catch (_) { CONFIG = {}; }
  });
  const remotePortSetting = Number(process.env.CK_REMOTE_PORT ?? CONFIG.remotePort ?? 3848);
  REMOTE_PORT = Number.isInteger(remotePortSetting) && remotePortSetting >= 0 && remotePortSetting <= 65535 ? remotePortSetting : 3848;
  for (const host of ['127.0.0.1', 'localhost', '[::1]', ...(process.env.CK_ALLOWED_HOSTS || '').split(','),
    ...(Array.isArray(CONFIG.allowedHosts) ? CONFIG.allowedHosts : [])]) {
    const hostname = String(host || '').trim().toLowerCase();
    if (hostname) ALLOWED_HOSTNAMES.add(hostname);
  }
  alwaysOn = CONFIG.alwaysOn === true;
  pairing = createPairing({ stateDir: STATE_DIR, pairHost: CONFIG.pairHost, allowedHosts: [...ALLOWED_HOSTNAMES],
    ttlMs: Number(process.env.CK_PAIR_TTL_MS) > 0 ? Number(process.env.CK_PAIR_TTL_MS) : 600000 });
}
// Merge one object section of config.json under the lock initializeConfig reads with. A file that
// exists but cannot be read or parsed is never overwritten: it holds clientMap and every sibling key.
function mergeConfigSection(key, merge) {
  const file = path.join(STATE_DIR, 'config.json');
  return securityMod.withStoreLock(file, () => {
    let config = {};
    try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') return false; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
    const section = config[key] && typeof config[key] === 'object' && !Array.isArray(config[key]) ? { ...config[key] } : {};
    merge(section);
    config[key] = section;
    fs.writeFileSync(file + '.tmp', JSON.stringify(config, null, 2));
    fs.renameSync(file + '.tmp', file);
    return true;
  });
}
function allowedHost(req) {
  const host = req.headers.host;
  // Fail closed on a missing Host. An HTTP/1.0 exemption was tempting (Host is optional there), but
  // nothing that talks to this server speaks 1.0 — browsers and curl are both 1.1 — and it would be
  // a standing hole for any front-end that downgrades and drops the header.
  if (typeof host !== 'string' || host !== host.trim() || !host) return false;
  // Node KEEPS THE FIRST Host and silently discards the rest (host is a discard-duplicates header),
  // so `headers.host` alone would approve a smuggled `Host: 127.0.0.1` + `Host: evil.com` pair on the
  // strength of the first one. Verified empirically — it answered 200, not the 400 one might assume.
  // Browsers never send two, but fail closed rather than depend on that.
  const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
  let seen = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === 'host' && ++seen > 1) return false;
  }
  const normalized = host.toLowerCase();
  for (const hostname of ALLOWED_HOSTNAMES) {
    if (normalized === hostname || normalized === `${hostname}:${PORT}` || (REMOTE_PORT && normalized === `${hostname}:${REMOTE_PORT}`)) return true;
  }
  return false;
}

// Never let a route error kill the whole server (and everyone connected to it).
// Log it and keep serving. Do NOT process.exit here.
process.on('uncaughtException', (e) => { try { fs.appendFileSync(path.join(DIR, 'error.log'), new Date().toISOString() + ' ' + (e.stack || e) + '\n'); } catch (_) {} });

const EVENTS_FILE = path.join(STATE_DIR, 'events.jsonl');
const HOME_FILE = path.join(DIR, 'home.html');
const INDEX_FILE = path.join(DIR, 'index.html');
const HELP_FILE = path.join(DIR, 'help.html');
// Port-aware pid file: the bind winner writes it (see server.listen below) so external tooling / a
// human can find the live listener; a custom AGENT_DASHBOARD_PORT (e.g. tests) gets its own
// server-<PORT>.pid. start.js does NOT read this — it probes the port to decide whether to start.
const PID_FILE = path.join(DIR, process.env.AGENT_DASHBOARD_PORT ? `server-${PORT}.pid` : 'server.pid');

const TOKEN_FILE = path.join(STATE_DIR, '.token');
const readUpdateConfig = () => updaterMod.readUpdateConfig(STATE_DIR);
const purposeTitles = new purposeMod.PurposeTitles({ stateDir: STATE_DIR });
const duplicateDetector = new duplicatesMod.DuplicateDetector({ stateDir: STATE_DIR });
// Keep policy in this server layer so config changes are picked up on every scheduled run.
const updater = new updaterMod.Updater({ stateDir: STATE_DIR, auto: false });
const notifier = new notifyMod.Notifier({ stateDir: STATE_DIR });
let duplicateSnapshot = { updatedAt: 0, pairs: [] };
let TOKEN = '';
let lastTokenReloadWarning = -Infinity;
function reloadUiToken() {
  try {
    const current = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (!/^[0-9a-f]{48}$/.test(current)) throw new Error('malformed token file');
    TOKEN = current;
  } catch (_) {
    if (Date.now() - lastTokenReloadWarning >= 60000) {
      lastTokenReloadWarning = Date.now();
      console.error('UI token reload failed (missing, unreadable, or malformed .token); retaining last valid in-memory token.');
    }
  }
}
function initializeUiToken() {
  try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (e) { TOKEN = ''; }
  if (!/^[0-9a-f]{48}$/.test(TOKEN)) rotateUiToken();
}

let pairing;
const scopedTokens = new securityMod.TokenStore(STATE_DIR);
const auditLog = new securityMod.AuditLog(STATE_DIR);
const statusCalls = new Map();
let statusIdKey = null;
// Phase 3a target policy: all peer authority is enumerated here, before route dispatch.
const PEER_ROUTES = [
  ['GET', '/api/whoami'],
  ['GET', '/api/sessions'],
  ['GET', '/api/chats'],
  ['GET', '/api/chats/:name/screen'],
  ['GET', '/api/chats/:name/cursor'],
  ['GET', '/api/chats/:name/messages'],
  ['GET', '/api/chats/:name/transcript'],
  ['POST', '/api/chats'],
  ['POST', '/api/chats/:name/input'],
  ['POST', '/api/chats/:name/approve'],
  ['POST', '/api/chats/:name/menu-key'],
  ['POST', '/api/chats/:name/wrap', 'owned'],
  ['POST', '/api/chats/:name/resume', 'owned'],
  ['DELETE', '/api/chats/:name', 'owned'],
  ['GET', '/api/approvals/:id'],
  // Phase 4b: target-side sanitized MCP projection.
  ['GET', '/api/chats/:name/mcp'],
  ['DELETE', '/api/approvals/:id'], // Phase 3b fix-up 5: requester cancellation.
  // Phase 5b
  ['GET', '/api/events-hermes'],
];
const peerLimit = new peerTarget.MutationLimit();
const peerIdempotency = new peerTarget.IdempotencyStore(STATE_DIR);
const approvals = new ApprovalsStore({ stateDir: STATE_DIR });
const approverRoutes = require('./approver-routes').createApproverRoutes({
  audit: row => auditLog.append(row),
  getApproval: id => { const entry = approvals.get(id); return entry ? publicApproval(entry) : null; },
  decide: (id, action, actor) => decideApprovalAction(id, action, actor),
  getPending: name => approverPendingView(name),
  approveChat: (name, body, actor) => chatApproveAction(name, body, actor),
  readBody: req => new Promise((resolve, reject) => readBody(req, (body, error) => error ? reject(error) : resolve(body))),
});
async function approverPendingView(name) {
  const chat = controlledChat(name);
  if (!chat) return null;
  const before = pendingFor(name, { fresh: true, strictCapture: true, scope: 'ui' });
  const host = CONFIG.hostId || 'mini';
  // This human-only display classifies the tool independently of Hermes ownership.
  // It does not authorize any action or modify the automation policy.
  const projection = createProjection({ adapters: hermesAdapters, localHost: host, wrapped: false, owned: true,
    getPolicy: () => ({ ...hermesPolicy.get(), privacy: { hideOperatorPrompts: false }, approvals: { autonomous: 'readonly' } }) });
  const row = await projection.find(`${host}:${name}`);
  const view = await projection.status(row);
  const pending = pendingFor(name, { fresh: true, strictCapture: true, scope: 'ui' });
  if (pending.promptId !== before.promptId) throw Object.assign(new Error('prompt changed'), { statusCode: 409 });
  const boundTool = pending.toolUse;
  const context = bindingContext(name), session = context.session;
  if (session.sessionId !== pending.approvalScope?.[0] || session.needsYou?.at !== pending.approvalScope?.[1]) {
    throw Object.assign(new Error('prompt changed'), { statusCode: 409 });
  }
  const currentTool = boundTool ? pendingTool(session) : null;
  if (approvalToolIdentity(currentTool) !== approvalToolIdentity(boundTool)) throw Object.assign(new Error('prompt changed'), { statusCode: 409 });
  // Hydrate only this human display, from the bound session and exact hook hash.
  // Hermes keeps the minimized evidence supplied by pendingTool().
  const transcript = boundTool && session.transcriptPath
    ? transcriptMod.readMcpTranscript(session.transcriptPath, hookEvidence(session)) : null;
  const fullTool = !transcript?.bindingAmbiguous && transcript?.pending;
  const complete = fullTool && fullTool.id === boundTool?.id && fullTool.name === boundTool?.name &&
    toolInputHash(fullTool.input) === (boundTool.inputHash || toolInputHash(boundTool.input));
  const screenInput = pending.dialogMcpInput;
  const screenComplete = boundTool?.evidenceSource === 'hook' && /^mcp__/.test(boundTool.name) && screenInput &&
    toolInputHash(screenInput) === boundTool.inputHash;
  const tool = complete ? fullTool : screenComplete ? { ...boundTool, input: screenInput } : boundTool;
  const planUnavailable = boundTool?.name === 'ExitPlanMode' &&
    (!complete || typeof fullTool.input?.plan !== 'string' || !fullTool.input.plan.trim());
  if (!sameBindingContext(context, bindingContext(name))) throw Object.assign(new Error('prompt changed'), { statusCode: 409 });
  // Telegram must show complete execution evidence, never the projection's command preview.
  const incompleteInput = planUnavailable || !!boundTool?.inputHash && (!tool?.input || toolInputHash(tool.input) !== boundTool.inputHash)
    || tool?.name === 'Write' && typeof tool.input?.content !== 'string'
    || tool?.name === 'Edit' && (typeof tool.input?.old_string !== 'string' || typeof tool.input?.new_string !== 'string');
  return { name, provider: chat.provider, cwd: pending.sessionCwd || chat.cwd, title: view.title,
    pending: { ...view.pending, kind: pending.kind, title: pending.title, promptId: pending.promptId,
      options: pending.options || [], toolName: tool?.name,
      ...pendingMetadata({ message: session.needsYou?.message, tool: tool?.name }),
      ...(planUnavailable ? { message: 'plan text not available yet — review in Cockpit' } : {}),
      commandExact: tool?.input?.command || (tool?.name === 'Bash' ? pending.displayCommand : undefined),
      command: view.pending?.command,
      input: tool?.input, truncated: !!incompleteInput,
      filePath: tool?.input?.file_path } };
}

// ---- Phase 3b federation (client side) ----
const { createPeers } = require('./peers.js');
const peersHttp = require('./peers-http.js');
// Private cache evidence: the frozen peer transport does not expose cache.at.
// Carry the read-start time through its JSON parser, then hide it behind a Symbol
// before any fleet consumer sees the rows. Starting the clock before the read also
// rejects a poll that was already in flight when a mini mutation completed.
function createHermesFleetClock(fetchImpl = fetch, now = Date.now) {
  const field = '__cockpitHermesSnapshotAt';
  return {
    async fetch(url, options) {
      const at = now(), response = await fetchImpl(url, options);
      if (url.pathname !== '/api/chats' || url.searchParams.get('closed') !== '1' ||
          response.status !== 200 || response.headers.get('X-Cockpit-Peer-Api') !== '1') return response;
      const text = response.text.bind(response);
      response.text = async () => {
        const content = await text();
        let rows; try { rows = JSON.parse(content); } catch (_) { return content; }
        return Array.isArray(rows) ? JSON.stringify(rows.map(row => ({ ...row, [field]: at }))) : content;
      };
      return response;
    },
    wrap(peers) {
      const cleanRows = rows => rows.map(row => {
        if (!row || typeof row !== 'object' || !Object.prototype.hasOwnProperty.call(row, field)) return row;
        const { [field]: at, ...clean } = row;
        if (Number.isFinite(at)) clean[Symbol.for('cockpit.hermesFleetSnapshotAt')] = at;
        return clean;
      });
      const fleet = peers.fleet.bind(peers);
      peers.fleet = options => {
        const result = fleet(options);
        result.chats = cleanRows(result.chats);
        return result;
      };
      // UI forwarding can read the same listing without going through fleet().
      for (const method of ['forward', 'request']) {
        const read = peers[method].bind(peers);
        peers[method] = async (...args) => {
          const result = await read(...args);
          if (Array.isArray(result.body)) result.body = cleanRows(result.body);
          return result;
        };
      }
    },
  };
}
const hermesFleetClock = createHermesFleetClock();
const peers = createPeers({ stateDir: STATE_DIR, config: CONFIG, hostId: CONFIG.hostId || 'local',
  fetchImpl: hermesFleetClock.fetch,
  loadConfig: () => CONFIG,
  buildLocal: () => ({ sessions: buildSessions(), chats: chatsMod.listChats() }) });
hermesFleetClock.wrap(peers);
// /api/stream topics: each source fingerprints what its JSON route would return, from files and caches only.
const fileStamp = file => { try { const st = fs.statSync(file); return st.size + ':' + st.mtimeMs; } catch (_) { return ''; } };
const sessionFiles = () => {
  const dir = path.join(STATE_DIR, 'sessions');
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => path.join(dir, f)); } catch (_) { return []; }
};
// A chat's transcript path reaches chats.json only after a sessions build; until then its session file has it.
function streamTranscript(name) {
  let newest = null;
  for (const file of sessionFiles()) {
    let session; try { session = readSessionFile(file); } catch (_) { continue; }
    if (session?.chatName === name && session.transcriptPath && (session.lastActivityAt || 0) >= (newest?.lastActivityAt || 0)) newest = session;
  }
  return newest?.transcriptPath || '';
}
const changeStream = require('./stream.js').createStream({
  mac: () => peers.hostId,
  sources: {
    chats: () => JSON.stringify(chatsMod.listChats().filter(chat => !chat.closed)),
    // While a waiting chat's pane could not be read, keep re-reading it; the stamp changes once it is.
    sessions: () => { if (_unverifiedPanes.size) warmPendings().catch(() => {}); return sessionsStamp(); },
    approvals: () => JSON.stringify(approvals.list()),
    // An open stream is a fleet consumer, like a polling /m: keep the peers polled while it lasts.
    fleet: () => { peers.touch(); return peers.remoteFingerprint(); },
  },
  chatSource: name => {
    const chat = controlledChat(name);
    if (!chat) return '';
    return chat.mediated ? fileStamp(ollamaChat.chatFile(name)) : fileStamp(chat.transcriptPath || streamTranscript(name));
  },
});
// ---- end Phase 3b ----
function peerRoute(method, pathname) {
  return PEER_ROUTES.find(([verb, route]) => verb === method && new RegExp('^' +
    route.replace(':name', '(ck-[a-z0-9-]{1,40})').replace(':id', '([a-f0-9-]{36})') + '$').test(pathname));
}
// Phase 3b fix-up 5: keep internal principal metadata out of approval responses.
function publicApproval(entry) {
  const { principal, ...requestedBy } = entry.requestedBy;
  return { ...entry, requestedBy };
}
function peerJson(res, status, body, headers = {}) {
  const result = res.peerComplete ? res.peerComplete(status, JSON.stringify(body)) : { status, body: JSON.stringify(body) };
  res.writeHead(result.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  return res.end(result.body);
}

const authScope = req => {
  const actor = securityMod.authScope(req, TOKEN, scopedTokens);
  return actor === 'ui' && !isLocal(req) && !isPairedDevice(req) ? null : actor;
};
const pairedDevice = req => pairing.device(req);
const isPairedDevice = req => !!pairedDevice(req);

// Every UI-token route uses this guard: a cached token cannot outlive a remote device grant.
function requireUiToken(req, res, json = false) {
  if (!isLocal(req) && !isPairedDevice(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'pair this device' }));
    return false;
  }
  if (!tokenEquals(req.headers['x-cockpit-token'], TOKEN)) {
    res.writeHead(403, json ? { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' } : {}); res.end(json ? JSON.stringify({ error: 'forbidden' }) : 'forbidden'); return false;
  }
  return true;
}
// A paired phone already has UI authority. Federation reads and sends must also
// work before /api/token finishes, without relaxing token guards on other routes.
function requireFederationAuth(req, res, json = false) {
  // A scoped bearer must not gain UI authority by accompanying a device cookie.
  if (!req.headers.authorization && isPairedDevice(req)) {
    const origin = req.headers.origin;
    const expectedOrigin = `${isLocal(req) ? 'http' : 'https'}://${req.headers.host}`;
    if (!['GET', 'HEAD'].includes(req.method) && origin && origin !== expectedOrigin) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden origin' }));
      return false;
    }
    return true;
  }
  return requireUiToken(req, res, json);
}
function rotateUiToken() {
  const token = crypto.randomBytes(24).toString('hex');
  const temporary = TOKEN_FILE + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try { fs.writeFileSync(temporary, token, { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, TOKEN_FILE); }
  finally { try { fs.unlinkSync(temporary); } catch (_) {} }
  TOKEN = token;
}

// If-None-Match may be a list, '*', or weak (W/"…") tags from a proxy.
function etagMatches(req, etag) {
  return String(req.headers['if-none-match'] || '').split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag.replace(/^W\//, ''));
}
// Weak tags: the gzip and identity bodies share one validator. Honours `gzip;q=0`.
const weakEtag = body => 'W/"' + crypto.createHash('sha1').update(body).digest('base64url') + '"';
const acceptsGzip = req => String(req.headers['accept-encoding'] || '').split(',').some(part => {
  const [coding, ...params] = part.trim().toLowerCase().split(';');
  const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
  return coding.trim() === 'gzip' && !(q && Number(q.slice(2)) === 0);
});
// Browser polls revalidate (304 when unchanged) and get gzip; compression runs on the libuv pool.
async function sendRevalidated(req, res, body) {
  const etag = weakEtag(body);
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-cache', ETag: etag, Vary: 'Accept-Encoding' };
  if (etagMatches(req, etag)) { res.writeHead(304, headers); return res.end(); }
  const gzip = body.length >= 1024 && acceptsGzip(req) &&
    await new Promise(resolve => require('zlib').gzip(body, (error, out) => resolve(error ? null : out)));
  res.writeHead(200, gzip ? { ...headers, 'Content-Encoding': 'gzip' } : headers);
  res.end(gzip || body);
}
// Compressed once per page version on the libuv pool, never on the event loop.
let _mobilePage = null;
function mobilePage(html) {
  const etag = weakEtag(html);
  if (_mobilePage?.etag !== etag) {
    _mobilePage = { etag, html, gzip: new Promise(resolve => require('zlib').gzip(html, (error, body) => resolve(error ? null : body))) };
  }
  return _mobilePage;
}
function readBody(req, cb, maxBytes = 1e5) {
  if (Object.hasOwn(req, 'peerBody')) return cb(req.peerBody, null);
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  req.on('data', c => {
    if (tooLarge) return;
    bytes += Buffer.byteLength(c);
    if (bytes > maxBytes) { tooLarge = true; chunks.length = 0; return; }
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  });
  req.on('end', () => {
    if (tooLarge) return cb({}, Object.assign(new Error('request body is too large'), { statusCode: 413 }));
    const data = Buffer.concat(chunks).toString('utf8');
    let b = {};
    try { b = JSON.parse(data || '{}'); }
    catch (e) { return cb({}, new Error('invalid JSON')); }
    cb(b, null);
  });
}

// Cheap, cached read of a controlled chat's pending prompt (tmux capture is spawned per call, so
// cache briefly — /api/sessions is polled ~1/s and only WAITING chats are ever screened).
const answered = new Map(); // name -> { promptId, at }; suppress unchanged TUI frames after send
// Screen answers never enter promptId suppression or input-recovery bookkeeping.
const answeredMenus = new Map(); // JSON [name, menuHash] -> sent timestamp; five-second duplicate guard
const answeringChats = new Set(); // chats with a multi-question replay in flight; every other key path refuses meanwhile
// Called right before a paste, Enter or key leaves for the pane, after every await.
function refuseWhileAnswering(name) {
  if (answeringChats.has(name)) throw Object.assign(new Error('answers in progress'), { status: 409, conflict: { error: 'answers in progress' } });
}
// name -> { [scope]: { t, val, binding } }. Answer and keystroke paths delete a chat's entry. Each
// deletion takes the next generation number, which voids every read of that chat started before it:
// no stale cache write, no warm-up result and no Hermes ping for a prompt answered meanwhile.
const _pendingCache = new (class extends Map {
  gen = 0;
  forgotten = new Map(); // name -> { gen, at }
  delete(name) {
    const at = Date.now();
    // A record only matters to reads that started before it; none outlives a capture timeout.
    for (const [chat, record] of this.forgotten) if (at - record.at > 10000) this.forgotten.delete(chat);
    this.forgotten.set(name, { gen: ++this.gen, at });
    return super.delete(name);
  }
  invalidatedSince(name, gen) { return (this.forgotten.get(name)?.gen || 0) > gen; }
})();
const _verifiedDialogKinds = new Map(); // exact evidence identity -> prior complete typed dialog
let _chatLifeCache = { t: -Infinity, names: null };
let ollamaSessions = [];
let ollamaRefreshRunning = false;
function refreshOllamaSessions() {
  if (ollamaRefreshRunning) return;
  ollamaRefreshRunning = true;
  Promise.resolve(ollamaMod.activeSessions())
    .then(value => { ollamaSessions = Array.isArray(value) ? value : []; })
    .catch(() => { ollamaSessions = []; })
    .finally(() => { ollamaRefreshRunning = false; });
}
function liveChatNames(now = Date.now()) {
  if (now - _chatLifeCache.t < 2500) return _chatLifeCache.names;
  let names;
  try { names = new Set(chatsMod.listChats().filter(c => c.alive).map(c => c.name)); }
  catch (e) { return _chatLifeCache.names; }
  _chatLifeCache = { t: now, names };
  return names;
}
// Read hook records directly for input authorization: no UI/session/pane cache.
function readInputSession(name) {
  try {
    const chats = chatsMod.loadChatsStrict();
    const chat = chats.find(c => c.name === name);
    if (chat?.provider === 'codex') {
      const unique = chats.filter(c => c.provider === 'codex' && c.cwd === chat.cwd && !c.closed).length === 1;
      const rolloutPath = unique ? codexRollout.correlatedRollout(chat) : null;
      const r = codexRollout.readRollout(rolloutPath, { alive: !chat.closed });
      return { sessionId: codexMod.readMeta(rolloutPath)?.id || 'codex-' + name, chatName: name, provider: 'codex', state: r.state, rolloutPath, cwd: chat.cwd, promptCount: r.promptCount, lastPromptAt: r.lastPromptAt, lastActivityAt: r.lastPromptAt };
    }
  } catch (_) {}
  let session = null;
  try {
    for (const file of fs.readdirSync(path.join(STATE_DIR, 'sessions'))) {
      if (!file.endsWith('.json')) continue;
      let row;
      try { row = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'sessions', file), 'utf8')); } catch (_) { continue; }
      if (!row || typeof row !== 'object') continue;
      if (row.chatName === name && (!session || (row.lastActivityAt || 0) >= (session.lastActivityAt || 0))) session = row;
    }
  } catch (_) { session = null; }
  return session;
}
function inputSnapshot(name, actor, queue) {
  const context = () => {
    try { return bindingContext(name); }
    catch (_) {
      const conflict = { error: 'prompt not bindable' };
      throw Object.assign(new Error(conflict.error), { status: 409, conflict });
    }
  };
  const ctxBefore = context();
  const before = ctxBefore.session;
  chatsMod.reconcileAnswer(name, before);
  let pane;
  try { pane = chatsMod.inputScreen(name); }
  catch (_) {
    // A failed/timed-out capture is not an empty pane: refuse for every actor.
    const conflict = { error: 'pane unavailable', state: before?.state || null };
    throw Object.assign(new Error(conflict.error), { status: 409, conflict });
  }
  const ctxAfter = context();
  const session = ctxAfter.session;
  const hookChanged = !sameBindingContext(ctxBefore, ctxAfter);
  const chat = chatsMod.reconcileAnswer(name, session) || {};
  const dialogPane = segment(pane, chat.provider || 'claude').dialog?.rows.join('\n') || '';
  const pending = promptReader.parsePrompt(dialogPane, { continuations: true });
  Object.defineProperty(pending, 'evidenceStable', { value: !hookChanged });
  bindPending(pending, session, hookChanged ? null : pendingTool(session), actor === 'ui' ? 'ui' : actor?.scope || 'hermes');
  return { actor, queue, pending, state: session?.state || null, session: session || {}, provider: chat.provider, chat, settling: chatsMod.isSettling(name), pane, hookChanged };
}
function answerRecoveryId(snapshot) {
  const { chat, session, state } = snapshot;
  const answer = chat.permissionAnswer;
  return !snapshot.hookChanged && state === 'needs_you' && answer?.sessionId && answer.promptId &&
    answer.sessionId === session.sessionId && answer.episodeAt === session.needsYou?.at &&
    ['deny', 'accept'].includes(answer.kind) && Number.isFinite(answer.episodeAt) &&
    answer.answeredAt > answer.episodeAt && !(chat.answeredInputSentAt >= answer.answeredAt)
    ? JSON.stringify(answer) : null;
}
function inputCheck(name, actor, queue, recovery = null, expectedDraft) {
  let snapshot;
  try { snapshot = inputSnapshot(name, actor, queue); }
  catch (e) { if (e.conflict) return e.conflict; throw e; }
  const answeredRecovery = recovery !== null && answerRecoveryId(snapshot) === recovery;
  if (recovery !== null && !answeredRecovery) return { error: 'busy', state: snapshot.state };
  return require('./input-policy').checkInput({ ...snapshot, answeredRecovery, expectedDraft }) || queuedPanelConflict(snapshot);
}
function requireInputReady(name, actor, queue, recovery = null, expectedDraft) {
  const conflict = inputCheck(name, actor, queue, recovery, expectedDraft);
  if (conflict) throw Object.assign(new Error(conflict.error), { status: 409, conflict });
}
async function prepareInput(name, actor, queue) {
  const first = inputSnapshot(name, actor, queue);
  const policy = require('./input-policy');
  const conflict = policy.checkInput(first);
  // An idle pane with ambiguous composer boundaries still has an unresolved
  // draft. Preserve the draft refusal before readiness can hide that reason;
  // real dialogs, running hooks, and unsupported providers keep their errors.
  if (conflict?.error === 'busy' && first.state === 'idle' && !first.hookChanged &&
      first.pending.kind === 'none' && !segment(first.pane, first.provider || 'claude').composer &&
      chatsMod.inputDraft(first.pane, first.provider)) {
    const draft = { error: 'draft present' };
    throw Object.assign(new Error(draft.error), { status: 409, conflict: draft });
  }
  if (!conflict) {
    if (actor !== 'ui' && chatsMod.inputDraft(first.pane, first.provider)) {
      const draft = { error: 'draft present' };
      throw Object.assign(new Error(draft.error), { status: 409, conflict: draft });
    }
    const panel = queuedPanelConflict(first);
    if (panel) throw Object.assign(new Error(panel.error), { status: 409, conflict: panel });
    return null;
  }
  const recovery = answerRecoveryId(first);
  const ready = snapshot => !policy.checkInput({ ...snapshot, answeredRecovery: true }) &&
    !chatsMod.inputDraft(snapshot.pane, snapshot.provider);
  if (conflict.error === 'busy' && recovery !== null && ready(first)) {
    // Yield while Claude redraws, then read both hook and pane again. The proof
    // belongs only to this request; checkOnly never leaves a reusable ready latch.
    await new Promise(resolve => setTimeout(resolve, 300));
    const second = inputSnapshot(name, actor, queue);
    if (answerRecoveryId(second) === recovery && ready(second)) return recovery;
  }
  throw Object.assign(new Error(conflict.error), { status: 409, conflict });
}
// A queued send skips the busy check, so an open panel refuses it, read from the same look as the other checks.
// Only an idle chat's panel counts: a permission or question dialog comes with needs_you.
function queuedPanelConflict(snapshot) {
  const panel = snapshot.actor === 'ui' && snapshot.queue === true && panelFromSnapshot(snapshot);
  return panel ? { error: 'panel open', panel } : null;
}
// A panel a slash command opened (/cost, /config, /model ...), read from one look. Hooks stay idle for it, or still
// "running" when this launch has had no turn yet (as input-policy counts it, resumed chats included). A permission
// prompt, a bound question, a changed hook or a settling start never counts, whatever the hook says.
function panelFromSnapshot(snapshot) {
  const session = snapshot.session || {}, chat = snapshot.chat || {}, resumedAt = Number(chat.resumedAt) || 0;
  const noTurn = resumedAt ? !(Number(session.lastPromptAt) > resumedAt) && !(Number(chat.lastSubmitAt) > resumedAt)
    : !chat.firstPromptSentAt && !session.lastPrompt && !(Number(session.promptCount) > 0) && !session.lastTool;
  // A startup question (trust, theme ...) is the settle loop's, never a closable panel.
  const ready = !chat.startupQuestion && (snapshot.state === 'idle' || (snapshot.state === 'running' && !snapshot.settling && noTurn));
  if ((snapshot.provider || 'claude') !== 'claude' || !ready || snapshot.hookChanged ||
    snapshot.pending.kind === 'permission' || snapshot.pending.promptId) return null;
  return require('./pane-segments').claudePanel(snapshot.pane);
}


async function decideApprovalAction(id, action, actor = { scope: 'ui' }) {
  const entry = await approvals.decide(id, action, (body, requestedBy) => {
          if (requestedBy.scope === 'hermes') return hermesActions.startApproved(body, requestedBy, id);
          return new Promise((resolve, reject) => {
            const resolved = peerTarget.workspaceBody(STATE_DIR, body);
            if (body.provider === 'codex' && body.createdBy?.scope === 'hermes') {
              const error = require('./hermes-policy').checkCodex(hermesPolicy.get(), body.model, body.effort);
              if (error) return reject(new Error(error));
              resolved.createdBy = { scope: 'hermes', id: body.createdBy.id, peerId: requestedBy.id, ...(requestedBy.principal ? { peerPrincipal: requestedBy.principal } : {}) };
            } else resolved.createdBy = { scope: 'peer', id: requestedBy.id, ...(requestedBy.principal ? { principal: requestedBy.principal } : {}) };
            chatsMod.createChat(resolved, (error, chat) => error ? reject(error) : resolve(chat));
          });
        });
  return publicApproval(entry);
}

// --- Phase 4b: shared chat actions ---
function actionResult(status, body) { return { status, body }; }
function chatActionActor(actor) { return actor && actor !== 'ui' ? actor : { scope: 'ui' }; }
// A tap's deadline in THIS server's clock: the phone's x-ck-deadline (converted with its measured
// offset) or a peer's x-ck-deadline-target (converted by the sender). Absent: no deadline (CLI,
// Hermes). Present but not a finite positive number: fail closed as already expired.
// Scope: instant actions only (approve, menu-key, input, keys, term, wrap, kill, save-kill, dismiss, task
// update, queue release/cancel, dev-approval decision). Chat create, update apply and the launch
// that follows an approval have no deadline.
function tapDeadline(req, isPeer) {
  if (req.method === 'GET') return null;
  const raw = req.headers[isPeer ? 'x-ck-deadline-target' : 'x-ck-deadline'];
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : -1;
}
// Called immediately before each side effect, after the body is parsed.
const assertLive = deadline => deadline == null || Date.now() <= deadline;
// The chat actions below inline their checks (actor.deadline; a conflict throw inside beforeEnter)
// so each action stays self-contained.
const EXPIRED_BODY = JSON.stringify({ error: 'request expired' });
function chatOwnershipError(name, actor) {
  if (actor.scope === 'ui') return null;
  let chat;
  try { chat = chatsMod.loadChatsStrict().find(c => c.name === name); }
  catch (_) { return actionResult(503, { error: 'chat registry unavailable' }); }
  if (actor.scope === 'peer' && chat?.createdBy?.scope === 'hermes' &&
      (chat.createdBy.peerId === actor.id || (actor.principal && chat.createdBy.peerPrincipal === actor.principal))) return null;
  if ((actor.scope === 'hermes' && !name.startsWith('ck-h-')) || chat?.createdBy?.scope !== actor.scope ||
      !(chat.createdBy.id === actor.id || (actor.scope === 'peer' && actor.principal && chat.createdBy.principal === actor.principal))) {
    return actionResult(403, { error: actor.scope === 'peer' ? 'peer may only manage its own chats' : 'only chats Hermes started' });
  }
  return null;
}
async function chatInputAction(name, body, actor) {
  let command = false;
  try {
    if (answeringChats.has(name)) return actionResult(409, { error: 'answers in progress' });
    if (actor.scope !== 'ui') body = { ...body, text: require('./hermes-actions').validateAutomationText(body.text || '', { scope: actor.scope }) };
    if (body.mode !== undefined && body.mode !== 'paste') return actionResult(400, { error: 'invalid input mode' });
    const chat = controlledChat(name);
    if (actor.scope !== 'ui' && chat?.provider === 'codex') {
      // Peers can send to any chat, just as they can for Claude. Ownership
      // remains required for Hermes input and peer wrap/resume/kill actions.
      if (actor.scope !== 'peer') {
        const denied = chatOwnershipError(name, actor);
        if (denied) return denied;
      }
      if (body.queue === true || body.forceAppend === true) return actionResult(400, { error: 'queue and forceAppend are not allowed for automation' });
    }
    if (chat && chat.mediated) {
      if (body.mode === 'paste') return actionResult(400, { error: 'paste mode is only available for Claude and Codex chats' });
      if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
      const generation = ollamaChat.send(name, chat.model, body.text || '');
      Promise.resolve(generation).catch(() => {}); // failure is persisted as an honest assistant turn
      return actionResult(202, { busy: true });
    }
    const inputActor = actor.scope === 'ui' ? 'ui' : actor;
    if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
    // A single line starting "/name" is a command: typed on an idle chat only, never queued (some, like /model,
    // open a dialog inside a running turn, and a queued "/co" can become "/copy").
    // Classified as delivered: default mode flattens new lines (sendInput), a paste drops every control byte but
    // the new line (pasteInput, \r included); tabs become spaces as sendCommand types them.
    const raw = String(body.text ?? '');
    const line = (body.mode === 'paste' ? raw : raw.replace(/[\r\n]+/g, ' ')).replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '').trim();
    command = (chat?.provider || 'claude') === 'claude' && require('./slash-commands').isCommand(line) && !/[\r\n]/.test(line);
    if (command) {
      // Cutting a command would run it with the wrong arguments.
      if (body.mode === 'paste' ? Buffer.byteLength(line, 'utf8') > chatsMod.MAX_PASTE_BYTES : line.length > chatsMod.MAX_INPUT_CHARS) return actionResult(413, { error: 'too long' });
      body = { ...body, queue: false };
    }
    const recovery = await prepareInput(name, inputActor, body.queue);
    // Automation preflight refuses an existing draft. After our paste, keep
    // the same answer binding and fresh dialog/footer checks before Enter.
    const live = () => { refuseWhileAnswering(name); if (actor.deadline != null && !(Date.now() <= actor.deadline)) throw Object.assign(new Error('request expired'), { status: 409, conflict: { error: 'request expired' } }); };
    const check = expectedDraft => { live(); requireInputReady(name, inputActor, body.queue, recovery, expectedDraft); live(); };
    check();
    const beforeEnter = () => check(inputActor === 'ui' && chat?.provider === 'codex' ? line : undefined);
    if (body.checkOnly === true) return actionResult(200, { ok: true });
    let panel = null;
    if (command) panel = await chatsMod.sendCommand(name, line, { beforeEnter, provider: 'claude', settle: () => settleAfterCommand(name) });
    else if (body.mode === 'paste') chatsMod.pasteInput(name, body.text || '', { forceAppend: actor.scope === 'ui' && body.forceAppend === true, beforeEnter });
    else chatsMod.sendInput(name, body.text || '', { beforeEnter, provider: chat?.provider, queued: inputActor === 'ui' && body.queue === true });
    // Manual input IS the recovery for a lost first prompt: clear the markers so the badge
    // goes away and /wrap is allowed again.
    // A local command is no turn: an undelivered first message keeps its recovery card.
    if (!command && String(body.text || '').trim()) { try { chatsMod.clearPromptState(name); } catch (e) {} }
    if (!command) return actionResult(200, { ok: true });
    return actionResult(200, { ok: true, queued: false, ...(panel ? { panel: panelFor(actor, panel) } : {}) });
  } catch (e) {
    // A panel left open looks like a draft or a dialog to the input checks; tell the UI what it is.
    // Other actors keep the base refusal (and its single capture).
    const refusal = e.conflict?.error || (e.status === 409 ? e.message : '');
    const panel = actor.scope === 'ui' && ['draft present', 'busy', 'approval pending'].includes(refusal) ? openPanel(name) : null;
    if (panel) return actionResult(409, { error: 'panel open', panel: panelFor(actor, panel) });
    if (e.conflict?.error === 'panel open') return actionResult(409, { error: 'panel open', panel: panelFor(actor, e.conflict.panel) });
    if (e.conflict) return actionResult(409, command && e.conflict.error === 'busy' ? { ...e.conflict, detail: e.conflict.detail || 'command' } : e.conflict);
    const errorStatus = e && (e.statusCode || e.status);
    const status = [409, 413].includes(errorStatus) ? errorStatus : 400;
    return actionResult(status, { error: e.message, ...(status === 409 && e.message !== 'draft present' ? { busy: true } : {}) });
  }
}
// Panel text is raw screen: only the UI gets it, redacted like other screen text; other actors learn only that
// one is open.
function panelFor(actor, panel) {
  return actor.scope === 'ui' ? { text: require('./mcp-output').redact(panel.text, { maxChars: 6000 }), hint: panel.hint } : true;
}
function openPanel(name) {
  const chat = controlledChat(name);
  if (!chat || chat.mediated || (chat.provider || 'claude') !== 'claude') return null;
  try { return panelFromSnapshot(inputSnapshot(name, 'ui', false)); } catch (_) { return null; }
}
// After a command's Enter, wait (bounded) until Claude shows a panel or the same idle screen twice, so the reply
// can carry the panel and the next send never meets a half-drawn screen.
async function settleAfterCommand(name) {
  const { claudePanel } = require('./pane-segments'), { idleFooter } = require('./input-policy');
  let last = null;
  for (const end = Date.now() + COMMAND_SETTLE_MS; Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 120));
    const pane = await chatsMod.screenAsync(name, 200).catch(() => '');
    // A permission or question dialog looks the same; only an idle chat's is a panel.
    if (claudePanel(pane)) return openPanel(name);
    if (pane === last && idleFooter(pane)) return null;
    last = pane;
  }
  return null;
}
const COMMAND_SETTLE_MS = 2000;
// Close button: one Escape through the terminal lane, only while a panel is open on an idle chat.
async function chatPanelCloseAction(name, deadline) {
  if (answeringChats.has(name)) return actionResult(409, { error: 'answers in progress' });
  // Looked at again inside the lane: keys ahead of it may have closed the panel or started a turn.
  // The redraw wait stays inside the lane, so a second Close looks only after the first one's screen settled.
  const after = await chatsMod.withTermLane(name, async send => {
    if (answeringChats.has(name) || !openPanel(name)) return false;
    await send({ t: 'key', v: 'Escape' }, { deadline });
    await new Promise(resolve => setTimeout(resolve, 400));
    // Some panels go back a level first (/config): the reply says whether one is still open.
    return { panel: openPanel(name) };
  });
  if (!after) return actionResult(409, { error: 'no panel' });
  return actionResult(200, { ok: true, panel: after.panel && panelFor({ scope: 'ui' }, after.panel) });
}
function chatApproveAction(name, body, actor) {
  try {
    const humanApprover = ['telegram', 'approver'].includes(actor.scope);
    const hermesActor = actor.scope === 'hermes' || (actor.scope === 'peer' && body?.requestedBy?.scope === 'hermes');
    const bindingScope = humanApprover ? 'ui' : actor.scope;
    if (controlledChat(name)?.provider === 'codex') return actionResult(400, { error: 'approvals are not supported for codex chats' });
    if (typeof body?.promptId !== 'string' || !body.promptId) return actionResult(409, { error: 'promptId is required' });
    // No cached session, pane, or liveness snapshot may authorize a key.
    _pendingCache.delete(name);
    _chatLifeCache.t = 0;
    _sessionsCache = { t: 0, value: null };
    const session = buildSessionsFresh().filter(s => s.chatName === name)
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0];
    const state = session ? session.state : null;
    const previous = answered.get(name);
    const duplicate = previous && Date.now() - previous.at < 5000 && body.promptId === previous.promptId;
    let pending;
    try { pending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: bindingScope }); }
    catch (error) {
      // Recovery requires a fresh capture too. Keep the established duplicate
      // refusal when its evidence disappears, without weakening strict capture.
      if (duplicate && error.status === 409 && error.message === 'pane unavailable') {
        return actionResult(409, { error: 'prompt changed' });
      }
      throw error;
    }
    if (hermesActor && !pending.promptId) {
      pending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: 'peer' });
    }
    if (hermesActor && require('./screen-menu').screenQuestion(pending, { state })) {
      return chatHermesQuestionAction(name, body, actor, pending, session);
    }
    if (hermesActor && body?.approvalBinding?.tool === 'AskUserQuestion') return actionResult(409, { error: 'prompt changed' });
    if (duplicate) {
      // The answered dialog can disappear before its hook state changes.
      // Recover its response only after excluding a new session, episode,
      // tool, or dialog. This path never authorizes another key.
      const [sessionId, episodeAt] = pending.approvalScope || [];
      const changed = !pending.captured || !pending.evidenceStable ||
        (hookEvidence(session).present && !pending.toolUse) ||
        sessionId !== previous.approvalScope[0] ||
        (Number.isFinite(episodeAt) && episodeAt !== previous.approvalScope[1]) ||
        (pending.toolUse && approvalToolIdentity(pending.toolUse) !== previous.toolIdentity) ||
        (pending.options?.length && pending.promptId !== previous.promptId);
      if (changed) return actionResult(409, { error: 'prompt changed', ...(pending.kind !== 'none' ? { pending } : {}) });
      return actionResult(409, { error: 'already answered' });
    }
    const options = pending.bindingOptions || pending.options;
    if (state !== 'needs_you' || !Array.isArray(options) || !options.length) return actionResult(409, { error: 'nothing pending', state });
    if (!pending.promptId) return actionResult(409, { error: 'prompt not bindable', pending });
    if (session.sessionId !== pending.approvalScope?.[0] || body.promptId !== pending.promptId) {
      return actionResult(409, { error: 'prompt changed', pending });
    }
    const choice = typeof body?.choice === 'string' || typeof body?.choice === 'number' ? String(body.choice).trim() : '';
    const exact = options.find(option => String(option.key) === choice);
    const labels = options.filter(option => String(option.label).toLowerCase() === choice.toLowerCase());
    const matches = choice ? options.filter(option => String(option.label).toLowerCase().startsWith(choice.toLowerCase())) : [];
    const option = exact || (labels.length === 1 && labels[0]) || (!labels.length && matches.length === 1 && matches[0]);
    if (!option) return actionResult(400, { error: 'no such option', options });
    if ((humanApprover && !exact) || ((humanApprover || actor.scope === 'peer') && require('./readonly-classifier').persistentOption(option.label))) return actionResult(403, { error: 'persistent or inexact option forbidden' });
    if (!chatsMod.loadChatsStrict().some(c => c.name === name && !c.closed) || !chatsMod.isAlive(name, { fresh: true })) {
      return actionResult(409, { error: 'chat is not alive or controlled' });
    }
    if (hermesActor || body?.approvalBinding) {
      const { approvalBinding, sameApprovalBinding } = require('./approval-binding');
      const chat = chatsMod.loadChatsStrict().find(c => c.name === name);
      try {
        const captured = hermesAdapters.pendingFor(name);
        const currentSession = captured.bindingContext.session;
        const tool = hermesAdapters.pendingTool(chat, currentSession, captured);
        const { dialogAgrees } = require('./mcp-projection');
        const { INPUT_KEYS } = require('./prompt-reader');
        Object.defineProperty(captured.nativePending, 'evidenceStable', { value: captured.evidenceStable });
        bindPending(captured.nativePending, currentSession, tool, actor.scope);
        if (!captured.evidenceStable || !captured.nativePending.promptId || captured.nativePending.promptId !== body.promptId
          || currentSession.state !== 'needs_you' || currentSession.sessionId !== session.sessionId
          || !sameApprovalBinding(body.approvalBinding, approvalBinding(tool, currentSession))
          || !['permission', 'choice'].includes(captured.kind) || !dialogAgrees(tool, captured.dialog)
          // Keep this final key-send boundary narrower than the shared dialog
          // schema, even if upstream policy or projection eligibility changes.
          || !['Bash', 'Read', 'Grep', 'Glob'].includes(tool?.name)
          || ['run_in_background', 'dangerouslyDisableSandbox'].some(key => Object.hasOwn(tool.input || {}, key))
          || !INPUT_KEYS[tool?.name] || !tool.input || Array.isArray(tool.input)
          || !Object.keys(tool.input).every(key => INPUT_KEYS[tool.name].includes(key))
          || !Array.isArray(body.approvalOptions)
          || JSON.stringify(captured.bindingOptions || captured.options) !== JSON.stringify(body.approvalOptions)) {
          return actionResult(409, { error: 'prompt changed' });
        }
      } catch (_) { return actionResult(409, { error: 'prompt changed' }); }
    }
    if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
    if (answeringChats.has(name)) return actionResult(409, { error: 'already answered' });
    chatsMod.sendKey(name, String(option.key));
    const at = chatsMod.recordAnswer(name, option.label, {
      sessionId: session.sessionId, episodeAt: pending.approvalScope[1], promptId: pending.promptId,
    });
    // Private recovery evidence must not expand the public answered envelope.
    answered.set(name, Object.defineProperties({ promptId: pending.promptId, at }, {
      approvalScope: { value: pending.approvalScope },
      toolIdentity: { value: approvalToolIdentity(pending.toolUse) },
    }));
    _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
    return actionResult(200, { ok: true });
  } catch (error) { return actionResult(error.status === 409 ? 409 : 400, { error: error.message }); }
}
function chatHermesQuestionAction(name, body, actor, pending, session) {
  const { screenQuestion } = require('./screen-menu');
  const { sameApprovalBinding } = require('./approval-binding');
  // The target host independently opts in; a shared peer credential cannot
  // transfer the mini's policy authorization to this host.
  if (hermesPolicy.get()?.approvals?.operatorReply !== 'questions') return actionResult(403, { error: 'question relay is off' });
  if (body.basis !== 'operator_reply') return actionResult(403, { error: 'questions require operator reply' });
  const relayActor = actor.scope === 'hermes' ? actor : body.requestedBy;
  if (relayActor?.scope !== 'hermes' || typeof relayActor.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(relayActor.id)) {
    return actionResult(403, { error: 'invalid Hermes actor' });
  }
  const question = screenQuestion(pending, { state: session?.state });
  if (!question || !pending.evidenceStable || session.sessionId !== pending.approvalScope?.[0]) {
    return actionResult(409, { error: 'prompt changed' });
  }
  const promptId = question.promptId;
  const binding = question.approvalBinding;
  if (body.promptId !== promptId || !sameApprovalBinding(body.approvalBinding, binding)) {
    return actionResult(409, { error: 'prompt changed' });
  }
  const duplicateKey = JSON.stringify([name, question.menuHash]);
  const now = Date.now();
  for (const [id, at] of answeredMenus) if (now - at >= 5000) answeredMenus.delete(id);
  if (answeredMenus.has(duplicateKey)) return actionResult(409, { error: 'already answered' });
  const key = typeof body.choice === 'string' || typeof body.choice === 'number' ? String(body.choice) : '';
  const rawOption = (pending.bindingOptions || pending.options).find(option => String(option.key) === key);
  if (rawOption?.persistent || require('./readonly-classifier').persistentOption(rawOption?.label)) return actionResult(403, { error: 'persistent option' });
  if (rawOption?.freeText || require('./screen-menu').freeTextOption(rawOption?.label)) return actionResult(403, { error: 'free-text option forbidden' });
  const option = question.options.find(option => String(option.key) === key);
  if (!option) return actionResult(400, { error: 'no such option' });
  if (!chatsMod.loadChatsStrict().some(c => c.name === name && !c.closed) || !chatsMod.isAlive(name, { fresh: true })) {
    return actionResult(409, { error: 'chat is not alive or controlled' });
  }
  // As on the human path, liveness is followed by one final strict capture and
  // complete hash recomputation immediately before the single option key.
  try {
    const finalPending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: 'peer' });
    const finalQuestion = screenQuestion(finalPending, { state: session.state });
    if (!finalQuestion || !finalPending.evidenceStable || finalQuestion.menuHash !== question.menuHash ||
        finalQuestion.promptId !== promptId ||
        !pending.screenBindingContext || !sameBindingContext(pending.screenBindingContext, bindingContext(name))) {
      return actionResult(409, { error: 'prompt changed' });
    }
  } catch (_) { return actionResult(409, { error: 'prompt changed' }); }
  chatsMod.sendKey(name, key);
  answeredMenus.set(duplicateKey, Date.now());
  _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
  auditLog.append({ kind: 'hermes-question', actor: relayActor, basis: body.basis, menuHash: question.menuHash, key,
    scope: actor.scope, actorId: actor.id || null, method: 'POST', path: `/api/chats/${name}/approve`, chat: name, status: 200 }).catch(() => {});
  return actionResult(200, { ok: true });
}
async function chatMenuKeyAction(name, body, actor) {
  try {
    // The target trusts the authenticated peer host's UI attestation, as /approve
    // trusts that host. A peer credential alone is never human authorization.
    if (actor.scope !== 'ui' && !(actor.scope === 'peer' && body?.requestedBy?.scope === 'ui')) {
      return actionResult(403, { error: 'human UI actor required' });
    }
    const chat = controlledChat(name);
    if (!chat || (chat.provider || 'claude') !== 'claude') return actionResult(400, { error: 'menu answers require a Claude chat' });
    if (answeringChats.has(name)) return actionResult(409, { error: 'already answered' });
    _pendingCache.delete(name);
    _sessionsCache = { t: 0, value: null };
    const pending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: actor.scope });
    if (!pending.evidenceStable) return actionResult(409, { error: 'prompt changed' });
    if (pending.promptId) return actionResult(409, { error: 'use approve' });
    const duplicateKey = JSON.stringify([name, body?.menuHash]);
    const now = Date.now();
    for (const [id, at] of answeredMenus) if (now - at >= 5000) answeredMenus.delete(id);
    if (answeredMenus.has(duplicateKey)) return actionResult(409, {
      error: pending.menuHash && pending.menuHash !== body.menuHash ? 'prompt changed' : 'already answered',
    });
    if (!pending.menuHash) return actionResult(409, { error: 'use the chat' });
    if (typeof body?.menuHash !== 'string' || body.menuHash !== pending.menuHash) {
      return actionResult(409, { error: 'prompt changed' });
    }
    const options = pending.bindingOptions || pending.options;
    const key = typeof body?.key === 'string' || typeof body?.key === 'number' ? String(body.key) : '';
    const option = options.find(option => option.key === key);
    if (!option) return actionResult(400, { error: 'no such option' });
    if (option.persistent) return actionResult(403, { error: 'persistent option' });
    if (require('./screen-menu').freeTextOption(option.label)) return actionResult(409, { error: 'use the chat' });
    if (!chatsMod.loadChatsStrict().some(c => c.name === name && !c.closed) || !chatsMod.isAlive(name, { fresh: true })) {
      return actionResult(409, { error: 'chat is not alive or controlled' });
    }
    // Persist the bounded intent before touching tmux. A write failure here is
    // safe to report as retryable because no key has been sent.
    try {
      await auditLog.append({ kind: 'menu-key-intent', menuHash: pending.menuHash, key, scope: actor.scope, actorId: actor.id || null,
        method: 'POST', path: `/api/chats/${name}/menu-key`, chat: name, status: 'pending' });
    } catch (_) { return actionResult(503, { error: 'audit unavailable' }); }
    // Two requests can both pass the first guard while their intent writes wait
    // in the audit queue. Only the first to resume may send the key.
    if (answeredMenus.has(duplicateKey)) return actionResult(409, { error: 'already answered' });
    if (!chatsMod.loadChatsStrict().some(c => c.name === name && !c.closed)) return actionResult(409, { error: 'chat is not alive or controlled' });
    // Liveness and the audit write can both allow the dialog to advance. Keep
    // the final screen and episode binding check immediately before the send.
    try {
      const finalPending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: actor.scope });
      if (finalPending.promptId || finalPending.menuHash !== pending.menuHash ||
          !pending.screenBindingContext || !sameBindingContext(pending.screenBindingContext, bindingContext(name))) {
        return actionResult(409, { error: 'prompt changed' });
      }
    } catch (_) { return actionResult(409, { error: 'prompt changed' }); }
    if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
    if (answeringChats.has(name)) return actionResult(409, { error: 'already answered' });
    chatsMod.sendKey(name, key);
    answeredMenus.set(duplicateKey, Date.now());
    _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
    try {
      await auditLog.append({ kind: 'menu-key', menuHash: pending.menuHash, key, scope: actor.scope, actorId: actor.id || null,
        method: 'POST', path: `/api/chats/${name}/menu-key`, chat: name, status: 200 });
    } catch (_) {
      // The key is already sent. Keep the durable intent and never invite a retry.
      return actionResult(200, { ok: true, audit: 'incomplete' });
    }
    return actionResult(200, { ok: true });
  } catch (error) { return actionResult(error.status === 409 ? 409 : 400, { error: error.message }); }
}
// Polls fresh async captures until the frame shows a step landed. A pane that cannot be read,
// the time limit or the tap deadline all end the wait as "not landed".
async function askFrameLanded(name, expect, deadline) {
  const { parseAskFrame } = require('./screen-menu');
  const until = Math.min(Date.now() + 3000, deadline ?? Infinity);
  for (;;) {
    try { if (expect(parseAskFrame(await chatsMod.screenAsync(name, 200, { joined: true })))) return true; }
    catch (_) { return false; }
    const left = until - Date.now();
    if (left < 0) return false;
    // Sleep past the end of the window, so a deadline stop is seen as expired by the caller.
    await new Promise(resolve => setTimeout(resolve, Math.min(120, left + 1)));
  }
}
// Multi-question AskUserQuestion: replays every answer as keys, one protocol step at a time
// (test/fixtures/ask-multi/PROTOCOL.md), re-reading the screen after each key. UI scope only.
async function chatAnswersAction(name, body, actor) {
  try {
    if (actor.scope !== 'ui') return actionResult(403, { error: 'human UI actor required' });
    if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
    const chat = controlledChat(name);
    if (!chat || (chat.provider || 'claude') !== 'claude') return actionResult(400, { error: 'answers require a Claude chat' });
    const duplicateKey = JSON.stringify([name, body?.questionsHash]);
    const now = Date.now();
    for (const [id, at] of answeredMenus) if (now - at >= 5000) answeredMenus.delete(id);
    if (answeredMenus.has(duplicateKey) || answeringChats.has(name)) return actionResult(409, { error: 'already answered' });
    _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
    const pending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: 'ui' });
    if (!pending.evidenceStable || !pending.questionsHash || body?.questionsHash !== pending.questionsHash) {
      return actionResult(409, { error: 'prompt changed' });
    }
    const steps = require('./screen-menu').answerSteps(pending.questions, body.answers);
    if (!steps) return actionResult(400, { error: 'bad answers' });
    if (!chatsMod.loadChatsStrict().some(c => c.name === name && !c.closed) || !chatsMod.isAlive(name, { fresh: true })) {
      return actionResult(409, { error: 'chat is not alive or controlled' });
    }
    const audit = { questionsHash: pending.questionsHash, steps: steps.length, scope: actor.scope, actorId: actor.id || null,
      method: 'POST', path: `/api/chats/${name}/answers`, chat: name };
    // Claim the chat before the intent write, so a racing request never leaves an unclosed intent.
    answeringChats.add(name);
    try { await auditLog.append({ kind: 'answers-intent', ...audit, status: 'pending' }); }
    catch (_) { answeringChats.delete(name); return actionResult(503, { error: 'audit unavailable' }); }
    answeredMenus.set(duplicateKey, Date.now());
    let sent = 0, refusal = null;
    try {
      // Alone on the chat's terminal lane: keys queued before this land first, then the final check runs.
      await chatsMod.withTermLane(name, async send => {
        let current = false;
        try {
          _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
          const finalPending = pendingFor(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: 'ui' });
          current = finalPending.questionsHash === pending.questionsHash && !!pending.screenBindingContext &&
            sameBindingContext(pending.screenBindingContext, bindingContext(name));
        } catch (_) {}
        if (!current) refusal = 'prompt changed';
        for (const [i, step] of current ? steps.entries() : []) {
          // The episode must still be this dialog before the submit key.
          let same = false;
          try { same = i < steps.length - 1 || sameBindingContext(pending.screenBindingContext, bindingContext(name)); } catch (_) {}
          if (!same) { refusal = 'prompt changed'; break; }
          try { await send(step.send, { deadline: actor.deadline ?? null }); }
          catch (error) { refusal = error.expired ? 'request expired' : 'prompt changed'; break; }
          sent++;
          if (step.expect && !await askFrameLanded(name, step.expect, actor.deadline)) {
            refusal = actor.deadline != null && !(Date.now() <= actor.deadline) ? 'request expired' : 'prompt changed'; break;
          }
        }
      }).catch(() => { refusal ??= 'prompt changed'; });
    } finally {
      answeringChats.delete(name);
      // A refusal before the first key leaves the dialog untouched, so a retry stays possible.
      if (sent) answeredMenus.set(duplicateKey, Date.now()); else answeredMenus.delete(duplicateKey);
      _pendingCache.delete(name); _sessionsCache = { t: 0, value: null };
    }
    if (refusal) {
      try { await auditLog.append({ kind: 'answers', ...audit, sent, status: 409 }); actor.audited = true; } catch (_) {}
      return actionResult(409, { error: refusal, ...(sent ? { partial: true } : {}) });
    }
    try { await auditLog.append({ kind: 'answers', ...audit, sent, status: 200 }); actor.audited = true; }
    catch (_) { return actionResult(200, { ok: true, audit: 'incomplete' }); }
    return actionResult(200, { ok: true });
  } catch (error) { return actionResult(error.status === 409 ? 409 : 400, { error: error.message }); }
}
// Enter on a pending permission dialog would pick its default "Yes", so every wrap is guarded.
// A UI wrap keeps the queue contract (legacy chats with no hook state still wrap); dialogs and drafts still refuse.
// Wrap is Claude-only: chatWrapAction refuses other providers and autowrap.tick skips them.
function sendWrap(name, text, { actor = 'ui', queue = false, recovery = null, deadline } = {}) {
  const live = () => { refuseWhileAnswering(name); if (deadline != null && !(Date.now() <= deadline)) throw Object.assign(new Error('request expired'), { status: 409, conflict: { error: 'request expired' } }); };
  const beforeEnter = () => { live(); requireInputReady(name, actor, queue, recovery); live(); };
  beforeEnter();
  chatsMod.sendInput(name, text, { beforeEnter, provider: 'claude' });
}
async function chatWrapAction(name, actor) {
  if (answeringChats.has(name)) return actionResult(409, { error: 'answers in progress' });
  const denied = chatOwnershipError(name, actor);
  if (denied) return denied;
  const chat = controlledChat(name, { fresh: true });
  if (!chat) return actionResult(400, { error: 'chat not found or not controlled' });
  if (chat.provider === 'codex') return actionResult(400, { error: 'unsupported for codex chats' });
  if ((chat.provider || 'claude') !== 'claude') return actionResult(400, { error: 'manual wrap is only available for Claude chats' });
  if (!chat.alive) return actionResult(400, { error: 'chat is not alive' });
  if (chat.mediated) return actionResult(400, { error: 'mediated chats cannot be wrapped' });
  if (chat.promptUndelivered || chat.pendingPrompt) return actionResult(409, { error: 'this chat never received its first prompt — nothing to wrap; send the prompt by hand first' });
  // Resolve the session BEFORE typing anything. A chat name can appear on an older ended
  // session file, so pick the most recently active matching session. Legacy chats with no
  // tracked session still wrap (historical contract); a tracked session whose transcript
  // exists but carries no assistant usage yet has never been prompted — wrapping it types a
  // "close out" into an empty REPL (live 2026-09-06: the fresh chat then hallucinated a
  // close-out for work it never did). Refuse that instead of failing soft after the send.
  let match = null;
  try {
    match = buildSessions()
      .filter(s => s && s.chatName === name && (s.provider || 'claude') === 'claude' && s.sessionId)
      .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0] || null;
  } catch (e) {}
  // "Never prompted" needs positive evidence, not a missing number: the transcript must be
  // readable AND carry no assistant usage AND the hook must have recorded no prompt submission.
  // A rotated/unreadable transcript or a null context for any other reason must not block a
  // legitimate wrap (Review panel MAJOR #3).
  let neverPrompted = false;
  if (match && !match.lastPrompt && match.transcriptPath && !match.context) {
    try { neverPrompted = fs.statSync(match.transcriptPath).isFile(); } catch (e) { neverPrompted = false; }
  }
  if (neverPrompted) return actionResult(409, { error: 'this chat has not received its first prompt yet — nothing to wrap' });
  const inputActor = actor.scope === 'ui' ? 'ui' : actor, queue = inputActor === 'ui';
  if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
  try { sendWrap(name, autowrapMod.WRAP_MSG, { actor: inputActor, queue, recovery: await prepareInput(name, inputActor, queue), deadline: actor.deadline }); }
  catch (e) {
    if (e.conflict) return actionResult(409, e.conflict);
    const errorStatus = e && (e.statusCode || e.status);
    const status = [409, 413].includes(errorStatus) ? errorStatus : 400;
    return actionResult(status, { error: e.message, ...(status === 409 && e.message !== 'draft present' ? { busy: true } : {}) });
  }
  // Register the manual wrap in autowrap's per-session state so tick() can't double-inject
  // WRAP_MSG and autoRestart continues this session too.
  if (match) { try { autowrapMod.markWrapped(match.sessionId, Date.now()); } catch (e) {} }
  return actionResult(200, { ok: true });
}
async function chatResumeAction(name, actor) {
  if (controlledChat(name)?.provider === 'codex') return actionResult(400, { error: 'unsupported for codex chats' });
  const denied = chatOwnershipError(name, actor);
  if (denied) return denied;
  return new Promise(resolve => chatsMod.resumeChat(name, (err, chat) => resolve(err
    ? actionResult(err.status || 400, { error: err.message }) : actionResult(200, chatsMod.serializeChat(chat)))));
}
function chatKillAction(name, actor) {
  const denied = chatOwnershipError(name, actor);
  if (denied) return denied;
  // capture the linked session's transcript BEFORE the kill so the closed record can replay it
  let tp = null;
  try {
    const sessionsDir = path.join(STATE_DIR, 'sessions');
    let newest = 0;
    for (const f of fs.readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const sess = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        if (sess && sess.chatName === name && sess.transcriptPath && (sess.lastActivityAt || 0) >= newest) { newest = sess.lastActivityAt || 0; tp = sess.transcriptPath; }
      } catch (e) {}
    }
  } catch (e) {}
  if (actor.deadline != null && !(Date.now() <= actor.deadline)) return actionResult(409, { error: 'request expired' });
  chatsMod.killChat(name, { transcriptPath: tp });
  return actionResult(200, { ok: true });
}
// A create the page sends again (a lost answer, a second tap) joins the first one instead of starting another chat.
// The key belongs to one form: with another body it is refused, not answered with the first chat.
const createsByKey = new Map();
function chatCreateOnce(key, body, actor) {
  if (actor.scope !== 'ui' || typeof key !== 'string' || !key || key.length > 200) return chatCreateAction(body, actor);
  const form = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'), first = createsByKey.get(key);
  if (first && first.form !== form) return actionResult(409, { error: 'this request key was already used for another chat' });
  if (!first) {
    const forget = () => createsByKey.delete(key);
    createsByKey.set(key, { form, result: chatCreateAction(body, actor).then(result => {
      if (result.status === 201) setTimeout(forget, 10 * 60 * 1000).unref(); else forget();
      return result;
    }, error => { forget(); throw error; }) });
  }
  return createsByKey.get(key).result;
}
async function chatCreateAction(body, actor) {
  const reservationId = actor.scope === 'hermes' ? body.createdBy?.reservationId : undefined;
  body.createdBy = actor.scope === 'ui' ? { scope: 'ui' } : { scope: actor.scope, id: actor.id, ...(actor.scope === 'peer' && actor.principal ? { principal: actor.principal } : {}), ...(typeof reservationId === 'string' ? { reservationId } : {}) };
  return new Promise(resolve => chatsMod.createChat(body, (err, chat) => {
    if (err) return resolve(actionResult(400, { error: err.message }));
    if (actor.scope === 'peer') return resolve(actionResult(201, { name: chat.name, title: chat.title, profile: chat.profile, status: 'created' }));
    if (actor.scope === 'ui') {
      try {
        const defFile = path.join(STATE_DIR, 'new-chat-defaults.json');
        const defaults = { provider: body.provider || 'claude', model: body.model, effort: body.effort, ultracode: !!body.ultracode };
        fs.writeFileSync(defFile + '.tmp', JSON.stringify(defaults));
        fs.renameSync(defFile + '.tmp', defFile);
      } catch (e) {}
    }
    resolve(actionResult(201, chatsMod.serializeChat(chat)));
  }));
}
// --- end Phase 4b shared chat actions ---

// Keep identity evidence private while sharing one hash implementation with events/UI/peers.
function hookSessionFile(session) {
  return session?.sessionId && /^[A-Za-z0-9_-]{1,100}$/.test(session.sessionId)
    ? path.join(STATE_DIR, 'sessions', session.sessionId + '.json') : null;
}
function hookEvidence(session) {
  return require('./hook-evidence').readEvidence(hookSessionFile(session), session?.transcriptPath);
}
function evidenceVersion(session) {
  // Metadata only: never project evidence or transcript contents before capture.
  const file = hookSessionFile(session);
  const log = file && require('./hook-evidence').evidencePath(file);
  return [log, log && log + '.uncertain', session?.transcriptPath].map(file => {
    try { const stat = fs.statSync(file); return [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size]; }
    catch (error) { return error.code === 'ENOENT' || !file ? 'absent' : 'unreadable'; }
  });
}
// Every binding path reselects the session on both sides of capture. Never use
// a caller's session snapshot as post-capture authority. Include all session fields
// (not just the episode), plus resolved registry fallbacks and evidence metadata.
function bindingContext(name) {
  const selected = readInputSession(name);
  const chat = chatsMod.loadChatsStrict().find(chat => chat.name === name);
  const session = { ...selected, provider: selected?.provider || chat?.provider || 'claude',
    transcriptPath: selected?.transcriptPath || chat?.transcriptPath };
  return { session, evidenceVersion: evidenceVersion(session) };
}
function sameBindingContext(before, after) {
  return require('node:util').isDeepStrictEqual(before, after);
}
function pendingTool(session, { fullInput = false, screenOnly = false } = {}) {
  if (session?.provider && session.provider !== 'claude') return null;
  const hook = hookEvidence(session);
  const projection = session?.transcriptPath ? transcriptMod.readMcpTranscript(session.transcriptPath, hook) : null;
  const transcript = projection?.pending || null;
  if (!hook.present) return transcript;
  const identity = hook.screenPending;
  const candidate = hook.pending || ((screenOnly || identity?.name === 'ExitPlanMode' || /^mcp__[^\s]+__[^\s]+$/.test(identity?.name || '')) ? identity : null);
  if (!candidate || projection?.bindingAmbiguous || (transcript && transcript.id !== candidate.id)) return null;
  if (!hook.pending) return Object.defineProperty(candidate, 'evidenceSource', { value: 'hook' });
  // MCP may use full input only when this same projection matches the journal hash.
  if (fullInput && transcript?.id === hook.pending.id && transcript.name === hook.pending.name &&
      toolInputHash(transcript.input) === hook.pending.inputHash) {
    return Object.defineProperty({ ...transcript, inputHash: hook.pending.inputHash }, 'evidenceSource', { value: 'hook' });
  }
  Object.defineProperty(hook.pending, 'evidenceSource', { value: 'hook' });
  return hook.pending;
}
function projectPending(pending, scope) {
  // questionBody is UI-only; peers get body. Never unify these projections.
  const { displayCommand, dialogText, questionBody, menuHash, fallback, questions, questionsHash, ...safe } = pending;
  if (scope === 'peer' && pending.promptId === null && menuHash) {
    return { ...safe, menuHash, fallback, title: pending.bindingTitle ?? pending.title,
      ...(pending.singleQuestionDialog && pending.questionBody ? { body: pending.questionBody } : {}),
      options: pending.bindingOptions ?? pending.options };
  }
  return { ...safe, title: pending.kind === 'permission' ? 'Approve this action?' : 'Choose an option',
    promptId: promptReader.promptId(pending, { scope }),
    options: projectedOptionsForScope(pending.bindingOptions ?? pending.options, scope) };
}
function approvalToolIdentity(tool) {
  return tool ? JSON.stringify([tool.id, tool.name, tool.inputHash || toolInputHash(tool.input)]) : null;
}
function projectedOptionsForScope(options, scope) {
  return promptReader.projectedOptions(options.map(option => ({
    ...option,
    ...(scope === 'peer' && require('./readonly-classifier').persistentOption(option.label) ? { persistent: true } : {}),
  })));
}
const clip = (text, max) => text.length > max ? text.slice(0, max) + '… (truncated)' : text;
function approvalTarget(tool) {
  if (!tool) return null;
  const input = tool?.input || {};
  if (tool?.name === 'NotebookEdit') return typeof input.notebook_path === 'string' && input.notebook_path || null;
  if (['Edit', 'Write', 'Read'].includes(tool?.name)) return typeof input.file_path === 'string' && input.file_path || null;
  if (tool?.name === 'WebFetch') return typeof input.url === 'string' && input.url || null;
  if (tool?.name === 'ExitPlanMode') return typeof input.plan === 'string' && clip(input.plan.trim(), 4000) || null;
  if (/^mcp__/.test(tool?.name || '')) return clip(tool.name + '\n' + JSON.stringify(input, null, 1), 2000);
  return promptReader.canonicalRendering(tool);
}
// The bound AskUserQuestion call with its full input, or null. Hooked chats record only the call's
// id and an input digest (hook-evidence screenPending); the transcript input must match both.
// Chats without hooks bind the transcript call directly.
function questionTool(session, tool) {
  const identity = tool || pendingTool(session, { screenOnly: true });
  if (identity?.name !== 'AskUserQuestion' || !identity.id) return null;
  if (!identity.inputHash) return Array.isArray(identity.input?.questions) ? identity : null;
  const projection = session?.transcriptPath ? transcriptMod.readMcpTranscript(session.transcriptPath, hookEvidence(session)) : null;
  const full = !projection?.bindingAmbiguous && projection?.pending;
  return full && full.id === identity.id && full.name === identity.name && Array.isArray(full.input?.questions) &&
    toolInputHash(full.input) === identity.inputHash ? full : null;
}
function bindPending(pending, session, tool = null, scope = 'ui', pane = null) {
  if (session?.sessionId) {
    Object.defineProperty(pending, 'approvalScope', { value: [session.sessionId, Number.isFinite(session.needsYou?.at) ? session.needsYou.at : null] });
  }
  Object.defineProperty(pending, 'provider', { value: session?.provider || 'claude' });
  Object.defineProperty(pending, 'toolUse', { value: tool });
  Object.defineProperty(pending, 'sessionCwd', { value: session?.cwd });
  pending.promptId = promptReader.promptId(pending, { scope });
  if (!pending.promptId && ['ui', 'peer'].includes(scope)) {
    if (!tool && pending.evidenceStable !== false && pending.provider === 'claude' &&
        session?.state === 'needs_you' && pending.screenMenuSafe && !pending.clipped) Object.defineProperty(pending, 'screenToolUse', {
      value: pendingTool(session, { screenOnly: true }),
    });
    const screen = require('./screen-menu').screenMenu(pending, { state: session?.state });
    if (screen) Object.assign(pending, screen);
  }
  // Multi-question dialogs: UI scope only, bound to the full transcript input (a hook digest is not enough).
  if (scope === 'ui' && pane && session?.state === 'needs_you' && pending.evidenceStable === true && pending.provider === 'claude') {
    const full = questionTool(session, tool);
    if (full) {
      const { parseAskFrame, screenQuestions } = require('./screen-menu');
      Object.defineProperty(pending, 'askTool', { value: full });
      Object.defineProperty(pending, 'askFrame', { value: parseAskFrame(pane) });
      const asked = screenQuestions(pending, { state: session.state });
      if (asked) Object.assign(pending, asked);
    }
  }
  // Human UI cards must show what a permission approves; peer and automation scopes never get it.
  if (scope === 'ui' && pending.kind === 'permission') {
    const shown = pending.provider === 'claude' && pending.promptId ? approvalTarget(tool)?.trim() : null;
    if (shown) pending.displayCommand = shown;
    else if (typeof pending.visible === 'string' && pending.visible.trim()) pending.dialogText = pending.visible.trim().slice(-2000);
  }
  // The recognized header is safe for human UI cards; keep it internal for non-UI scopes.
  if (scope === 'ui' && pending.questionBody) {
    Object.defineProperty(pending, 'questionBody', { enumerable: true });
  }
  if (scope !== 'ui') {
    Object.defineProperty(pending, 'bindingTitle', { value: pending.title });
    Object.defineProperty(pending, 'bindingOptions', { value: pending.options });
    if (!pending.menuHash) {
      pending.title = pending.kind === 'permission' ? 'Approve this action?' : 'Choose an option';
      pending.options = projectedOptionsForScope(pending.options, scope);
    }
  }
  return pending;
}

function pendingStart(name, { fresh = false, scope = 'ui', strictCapture = false, warm = null } = {}) {
  let ctxBefore;
  try { ctxBefore = bindingContext(name); }
  catch (_) { return { result: { kind: 'none', title: '', options: [], promptId: null } }; }
  const now = Date.now(), gen = _pendingCache.gen ?? 0;
  const binding = JSON.stringify([ctxBefore, scope]);
  const hit = _pendingCache.get(name)?.[scope];
  if (!fresh && !strictCapture && hit && hit.binding === binding && now - hit.t < 1200 && hit.val.captured !== false) return { result: hit.val, binding, now, gen };
  // A sessions build consumes its own warm-up captures without a TTL; the binding must still match.
  const warmed = warm?.get(name);
  if (!fresh && !strictCapture && warmed && warmed.binding === binding && !_pendingCache.invalidatedSince?.(name, warmed.gen)) return { result: warmed.val, binding, now, gen };
  return { ctxBefore, now, binding, gen };
}
function pendingFor(name, options = {}) {
  const start = pendingStart(name, options);
  if (start.result) return start.result;
  let capture;
  try { capture = { pane: options.strictCapture ? chatsMod.inputScreen(name, { joined: true }) : chatsMod.screen(name, 200, { joined: true }) }; }
  catch (error) { capture = { error }; }
  return pendingFromCapture(name, start, capture, options);
}
// Same evidence rules as pendingFor, but the capture runs off the event loop with the
// UI poll timeout: a slow pane is reported as unverified, never waited on.
async function pendingForAsync(name, options = {}) {
  return (await pendingCaptureAsync(name, options)).val;
}
// The result with the binding it was read under and when that read started.
async function pendingCaptureAsync(name, options = {}) {
  const start = pendingStart(name, options);
  if (start.result) return { val: start.result, binding: start.binding, gen: start.gen };
  let capture;
  try { capture = { pane: await chatsMod.screenAsync(name, 200, { joined: true }) }; }
  catch (error) { capture = { error }; }
  return { val: pendingFromCapture(name, start, capture, options), binding: start.binding, gen: start.gen };
}
// While agents run, hooks cannot tell whose prompt ended, so the screen decides (session-hook.js moveOn): a
// waiting chat whose input box is back on two looks in a row is asking nothing. Two looks, because the box can
// show for a moment between two agents' prompts. Only chats with agents, or a prompt a hook held back, are read.
const SETTLE_LOOK_MS = 1500;
const _promptGone = new Map(); // session file -> the prompt and turn of the first look
let settlingPrompts = false;
async function settlePrompts() {
  if (settlingPrompts) return;
  settlingPrompts = true;
  try {
    for (const file of sessionFiles()) {
      let session; try { session = readSessionFile(file); } catch (_) { continue; }
      const at = session?.needsYou?.at;
      if (session?.state !== 'needs_you' || !(session.subagents > 0 || session.needsYou?.held || session.agentsReport?.running) || !Number.isFinite(at) || !chatsMod.NAME_RE.test(session.chatName || '') || !chatsMod.liveSessionNames()?.has(session.chatName)) { _promptGone.delete(file); continue; }
      const look = at + ':' + session.promptCount;
      const pane = await chatsMod.screenAsync(session.chatName, 1).catch(() => null);
      if (pane === null || !promptIsBack(pane)) _promptGone.delete(file);
      else if (_promptGone.get(file) !== look) _promptGone.set(file, look);
      else { _promptGone.delete(file); require('./session-completions').endPrompt(file, at, require('./input-policy').screenState(pane), session.promptCount); }
    }
  } catch (_) { /* The next look retries. */ } finally { settlingPrompts = false; }
}
// Waiting chats whose last pane capture failed: their card is unknown until a capture succeeds.
const _unverifiedPanes = new Set();
function pendingFromCapture(name, { ctxBefore, now, binding, gen }, capture, { includeAnswered = false, scope = 'ui', strictCapture = false } = {}) {
  let val = { kind: 'none', title: '', options: [] };
  let captured = false;
  try {
    if (capture.error) throw capture.error;
    const pane = capture.pane;
    const provider = ctxBefore.session?.provider || 'claude';
    const parts = segment(pane, provider);
    const dialogPane = parts.dialog?.rows.join('\n') || '';
    val = promptReader.parsePrompt(dialogPane, { continuations: true });
    Object.defineProperty(val, 'dialogPresent', { value: statusSummary.dialogPresence(parts, provider) });
    captured = true;
  } catch (e) { if (strictCapture) throw Object.assign(new Error('pane unavailable'), { status: 409 }); }
  Object.defineProperty(val, 'captured', { value: captured });
  // A pane that could not be read for a passing reason (a capture timing out under load) is "not
  // known", never "no card". tmux exiting non-zero (no such pane or session) is a real answer.
  const transient = !captured && capture.error && (capture.error.killed || (typeof capture.error.code !== 'number' && capture.error.code !== 'ENOENT'));
  if (transient) _unverifiedPanes.add(name); else _unverifiedPanes.delete(name);
  let ctxAfter;
  try { ctxAfter = bindingContext(name); }
  catch (_) { return { kind: 'none', title: '', options: [], promptId: null }; }
  const session = ctxAfter.session;
  const provider = session.provider;
  // PreToolUse completes before Claude draws its dialog. Read contents only after
  // capture, and refuse this read if the journal (or fallback) moved during it.
  const stable = sameBindingContext(ctxBefore, ctxAfter);
  Object.defineProperty(val, 'evidenceStable', { value: stable });
  const tool = stable ? pendingTool(session) : null;
  const evidenceBinding = JSON.stringify([session?.sessionId, session?.needsYou?.at, provider, tool]);
  const verified = _verifiedDialogKinds.get(name);
  if (verified && verified.binding !== evidenceBinding) _verifiedDialogKinds.delete(name);
  if (!val.options?.length || (val.dialogHeader !== null && val.dialogHeader !== undefined &&
      (!val.dialogTool || (verified && val.dialogTool !== verified.kind)))) {
    _verifiedDialogKinds.delete(name);
  }
  // A resize may cut away the header after this exact tool/episode was already
  // checked in a complete typed dialog. Never infer a kind for a new command or
  // override an explicit unknown/different header. Remote scopes cannot use this.
  if (scope === 'ui' && val.clipped && val.dialogHeader === null &&
      verified?.binding === evidenceBinding && _verifiedDialogKinds.has(name)) {
    Object.defineProperty(val, 'dialogTool', { value: verified.kind, configurable: true });
  }
  bindPending(val, session, tool, scope, captured ? capture.pane : null);
  if (val.menuHash || val.questionsHash) {
    // Do not publish a hash combining an earlier screen with evidence that
    // advanced during either tool-identity read.
    try {
      if (!sameBindingContext(ctxAfter, bindingContext(name))) return { kind: 'none', title: '', options: [], promptId: null };
    } catch (_) { return { kind: 'none', title: '', options: [], promptId: null }; }
    Object.defineProperty(val, 'screenBindingContext', { value: ctxAfter });
  }
  if (val.promptId && !val.clipped && val.dialogTool) {
    _verifiedDialogKinds.delete(name);
    _verifiedDialogKinds.set(name, { binding: evidenceBinding, kind: val.dialogTool });
    while (_verifiedDialogKinds.size > 200) _verifiedDialogKinds.delete(_verifiedDialogKinds.keys().next().value);
  }
  const previous = answered.get(name);
  if (previous && now - previous.at >= 5000) answered.delete(name);
  else if (!includeAnswered && previous && previous.promptId === val.promptId) {
    val = Object.defineProperties({ kind: 'none', title: '', options: [], promptId: null }, {
      captured: { value: captured }, evidenceStable: { value: stable }, dialogPresent: { value: val.dialogPresent }, answered: { value: true } });
  }
  // Scoped slots: the 1 s Hermes sweep must not evict the UI entry a sessions build is about to read.
  // Stamped after capture so a slow async capture is not already expired when the build reads it.
  // A read that started before an answer or keystroke invalidated this chat must not repopulate it.
  if (!includeAnswered && stable && !_pendingCache.invalidatedSince?.(name, gen)) _pendingCache.set(name, { ..._pendingCache.get(name), [scope]: { t: Date.now(), val, binding } });
  return val;
}

// The set of transcript paths that belong to a known monitored session. The transcript route only
// serves a requested path if it's in here — so a token-holder can't read arbitrary files, only the
// transcripts the dashboard already tracks (transcript.js additionally jails reads to ~/.claude/projects).
function knownTranscriptPaths() {
  const set = new Set();
  try {
    const sessionsDir = path.join(STATE_DIR, 'sessions');
    for (const f of fs.readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
        if (s && s.transcriptPath) set.add(s.transcriptPath);
      } catch (e) {}
    }
  } catch (e) {}
  // Chats keep a transcript pointer in the registry after their session file is pruned — without
  // this an idle open chat or the Closed-chats history could never render its conversation.
  // transcript.js still jails every read to ~/.claude/projects.
  try {
    for (const c of chatsMod.listChats()) if (c && c.transcriptPath) set.add(c.transcriptPath);
  } catch (e) {}
  return set;
}

function trackedTranscript(file) {
  if (!file) return null;
  try {
    const sessionsDir = path.join(STATE_DIR, 'sessions');
    for (const name of fs.readdirSync(sessionsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const session = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
        if (session && session.transcriptPath === file) return session;
      } catch (e) {}
    }
  } catch (e) {}
  return null;
}

// `fresh` is for actions that act on `alive`: listChats alone may serve a sample up to a poll old.
function controlledChat(name, { fresh = false } = {}) {
  try {
    if (fresh) chatsMod.liveSessionNames({ fresh: true });
    return chatsMod.listChats().find(chat => chat.name === name) || null;
  } catch (e) { return null; }
}

function mediatedTurns(name) {
  return ollamaChat.history(name).map(turn => ({
    role: turn.role === 'user' ? 'you' : 'claude',
    ts: turn.ts,
    blocks: [{ type: 'text', text: turn.content }],
  }));
}

// Codex dialog detection reads the pane on every sessions build; a synchronous capture there stalls
// every request. Serve the last capture and refresh it off the event loop, at most once a second.
const _codexAttention = new Map();
function codexAttention(name) {
  let entry = _codexAttention.get(name);
  if (!entry) _codexAttention.set(name, entry = { at: 0, dialog: false, busy: false });
  if (!entry.busy && Date.now() - entry.at >= 1000) {
    entry.busy = true;
    chatsMod.screenAsync(name, 200, { joined: true })
      .then(pane => !!segment(pane, 'codex').dialog).catch(() => false)
      .then(dialog => Object.assign(entry, { at: Date.now(), dialog, busy: false }));
  }
  return entry.dialog;
}

// Session builds and the 1 s Hermes observer re-read every hook session file; reuse the parse while a
// file is unchanged. Callers get a shallow copy because they attach per-build fields; nested objects
// are shared and must stay read-only.
const _sessionFiles = new Map();
function readSessionFile(file) {
  const st = fs.statSync(file), key = st.ino + ':' + st.size + ':' + st.mtimeMs;
  let hit = _sessionFiles.get(file);
  if (!hit || hit.key !== key) _sessionFiles.set(file, hit = { key, value: JSON.parse(fs.readFileSync(file, 'utf8')) });
  return hit.value && typeof hit.value === 'object' ? { ...hit.value } : hit.value;
}
function forgetSessionFiles(dir, names) {
  const present = new Set(names.map(name => path.join(dir, name)));
  for (const file of _sessionFiles.keys()) if (path.dirname(file) === dir && !present.has(file)) _sessionFiles.delete(file);
}

function buildSessionsFresh({ lightweight = false, warm = null } = {}) {
  const sessionsDir = path.join(STATE_DIR, 'sessions');
  const now = Date.now();
  let sessions = [];
  try {
    const names = fs.readdirSync(sessionsDir);
    forgetSessionFiles(sessionsDir, names);
    sessions = names
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try { return readSessionFile(path.join(sessionsDir, f)); }
        catch (e) { return null; }
      })
      .filter(Boolean)
      .filter(s => !(s.state === 'ended' && now - (s.endedAt || 0) > 3600e3));
  } catch (e) {}
  const latestByChat = new Map();
  for (const s of sessions) {
    if (s.chatName && (!latestByChat.has(s.chatName) ||
      (s.lastActivityAt || 0) >= (latestByChat.get(s.chatName).lastActivityAt || 0))) latestByChat.set(s.chatName, s);
  }
  // The lightweight status path never reads transcripts to confirm a first message.
  for (const [name, session] of latestByChat) { chatsMod.reconcileAnswer(name, session); chatsMod.reconcileStartup(name, { session, confirm: !lightweight }); }
  const correlated = sessions.filter(s => s && s.chatName && s.transcriptPath)
    .sort((a, b) => ((a.state === 'ended') - (b.state === 'ended')) || ((b.lastActivityAt || 0) - (a.lastActivityAt || 0)));
  const persistedChats = new Set();
  for (const s of correlated) {
    if (persistedChats.has(s.chatName)) continue;
    persistedChats.add(s.chatName);
    try { chatsMod.persistTranscriptPath(s.chatName,s.transcriptPath); } catch (e) {}
  }
  const aliveChats = liveChatNames(now), readable = lightweight ? null : openChats();
  const claude = sessions.map(s => {
    const extra = {};
    const purpose = !lightweight && purposeTitles.get(s.sessionId);
    if (purpose) { extra.purposeTitle = purpose.title; extra.purposeSource = purpose.source; }
    if (!lightweight && s.transcriptPath) {
      try { const c = contextMod.contextForTranscript(s.transcriptPath); if (c) extra.context = c; } catch (e) {}
      try { const la = agentsMod.activeAgents(s.transcriptPath); if (la.length) extra.liveAgents = la; } catch (e) {}
      try { extra.completedActions = transcriptMod.completedActions(s.transcriptPath); } catch (e) { extra.completedActions = []; }
    }
    // Only WAITING, cockpit-CONTROLLED chats can be answered from the card.
    try {
      if (!lightweight && paneReadable(s, readable)) {
        const p = pendingFor(s.chatName, { warm });
        if (p && p.kind !== 'none') extra.pending = p;
      }
    } catch (e) {}
    // Hook-created session files predate multi-provider tracking. Treat a missing provider exactly as
    // Claude so old state keeps the same behavior while every API object now has an explicit tag.
    return { ...s, provider: s.provider || 'claude', chatAlive: !!(s.chatName && (aliveChats?.has(s.chatName) ?? true)), ...extra };
  });
  // Only a live chat waiting for you can have an unreadable card; a stale file for a dead one cannot.
  if (readable) for (const name of _unverifiedPanes) {
    if (!sessions.some(s => s.chatName === name && paneReadable(s, readable))) _unverifiedPanes.delete(name);
  }
  // Codex computes its own context object while reading the rollout. Keep this layer deliberately
  // dumb: normalize field names and merge; provider-specific token math stays in codex.js.
  let codex = [];
  try {
    // Managed Codex chats launch in unique correlation directories. Only an exact,
    // unambiguous registry match grants a rollout the controlled chat identity.
    const codexChats = new Map();
    let managedChats = [];
    try { managedChats = chatsMod.loadChatsStrict(); } catch (_) {}
    for (const chat of managedChats) {
      if (chat.provider !== 'codex' || !chatsMod.NAME_RE.test(chat.name) || typeof chat.cwd !== 'string' || !chat.cwd) continue;
      codexChats.set(chat.cwd, codexChats.has(chat.cwd) ? null : chat.name);
    }
    const discovered = codexMod.activeTasks({ lightweight: true });
    const selectedRollouts = new Map();
    // Keep quiet managed sessions discoverable beyond the worker freshness window.
    for (const chat of managedChats.filter(c => c.provider === 'codex' && codexChats.get(c.cwd) === c.name)) {
      const file = codexRollout.correlatedRollout(chat);
      if (file) selectedRollouts.set(chat.name, file);
      if (file && !discovered.some(s => s.rolloutPath === file)) discovered.push({ id: codexMod.readMeta(file)?.id || 'codex-' + chat.name, cwd: chat.cwd, rolloutPath: file });
    }
    for (const name of _codexAttention.keys()) if (!managedChats.some(chat => chat.name === name)) _codexAttention.delete(name);
    const attentionFor = name => codexAttention(name) ? { kind: 'attention', title: 'Codex needs attention in Cockpit', options: [] } : null;
    // The liveness sample can predate a chat created moments ago; a settling chat's pane is alive.
    const live = name => (aliveChats?.has(name) ?? true) || chatsMod.isSettling(name);
    codex = discovered.map(s => {
      const candidate = codexChats.get(s.cwd);
      const name = candidate && selectedRollouts.get(candidate) === s.rolloutPath ? candidate : null;
      const chatAlive = name ? !managedChats.find(c => c.name === name)?.closed && live(name) : true;
      const r = codexRollout.readRollout(s.rolloutPath, { alive: chatAlive });
      const pending = name && chatAlive ? attentionFor(name) : null;
      if (name) chatsMod.reconcileStartup(name, { session: { sessionId: s.id, lastPrompt: r.lastPrompt, lastPromptAt: r.lastPromptAt, lastActivityAt: s.lastActivity || r.lastPromptAt } });
      return {
        sessionId: s.id, provider: 'codex',
        ...(name ? { chatName: name, chatAlive } : {}),
        state: pending ? 'needs_you' : r.state, live: chatAlive,
        cwd: s.cwd, client: s.client, originator: s.originator,
        rolloutPath: s.rolloutPath, promptCount: r.promptCount,
        lastPrompt: r.lastPrompt, lastPromptAt: r.lastPromptAt,
        lastAssistant: r.lastAssistant, completions: r.completions,
        completionSeq: r.completionSeq || 0, finishedPromptCount: r.finishedPromptCount,
        finishedAt: r.finishedAt, ...(pending ? { pending } : {}),
        prompts: s.prompts, touchedFiles: s.touchedFiles,
        lastActivityAt: s.lastActivity || r.lastPromptAt,
        ...(r.context ? { context: { ...r.context, model: r.model || null }, model: r.model || null } : {}),
        ...(() => { const p = purposeTitles.get(s.id); return p ? { purposeTitle: p.title, purposeSource: p.source } : {}; })(),
      };
    });
    // Registry identity can expose liveness/attention without granting transcript
    // authority. A missing or ambiguous rollout must never imply idle.
    for (const chat of managedChats) {
      if (chat.provider !== 'codex' || !chatsMod.NAME_RE.test(chat.name) || codex.some(s => s.chatName === chat.name)) continue;
      const chatAlive = !chat.closed && live(chat.name);
      const pending = chatAlive ? attentionFor(chat.name) : null;
      codex.push({ sessionId: 'codex-pending-' + chat.name, provider: 'codex', chatName: chat.name,
        chatAlive, live: chatAlive, cwd: chat.cwd, state: !chatAlive ? 'ended' : pending ? 'needs_you' : 'running',
        lastActivityAt: chat.createdAt || 0, ...(pending ? { pending } : {}) });
    }
  } catch (e) {}
  let antigravity = [];
  try { antigravity = antigravityMod.activeSessions().map(normalizeProviderSession); } catch (e) {}
  for (const [name, previous] of answered) if (Date.now() - previous.at >= 5000) answered.delete(name);
  return claude.concat(codex, ollamaSessions.map(normalizeProviderSession), antigravity).map(({ pending, ...s }) => ({
    ...s,
    ...(pending && pending.kind !== 'none' ? { pending: Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(pending)), { promptId: s.provider === 'codex' ? null : promptReader.promptId(pending) }) } : {}),
    questionCount: s.state !== 'needs_you' || !pending || pending.kind === 'none' ? 0 : pending.questions?.length || 1,
    ...(answered.has(s.chatName) ? { answered: answered.get(s.chatName) } : {}),
  }));
}

let _sessionsCache = { t: 0, value: null };
// A cached build is reused only while no session file changed since it was taken: the stream names a
// change as soon as a hook writes, and the refetch that change causes must not get the older build.
// One stamp for the stream and the cache: session files plus Codex attention.
const filesStamp = () => sessionFiles().map(file => file + '=' + fileStamp(file)).join() +
  JSON.stringify([..._codexAttention].map(([name, entry]) => [name, entry.dialog]));
const sessionsStamp = () => filesStamp() + JSON.stringify([..._unverifiedPanes]);
// Which waiting chats get a pane read, in warm-up and in the build alike: a cockpit chat name that the
// registry does not know to be closed or dead (an unknown one is read; tmux's answer is final).
const openChats = () => { try { return new Map(chatsMod.listChats().map(c => [c.name, !c.closed && c.alive !== false])); } catch (_) { return new Map(); } };
const paneReadable = (s, open) => s?.state === 'needs_you' && chatsMod.NAME_RE.test(s.chatName || '') && (open.get(s.chatName) ?? true);
function cachedSessions(maxAge, { retryOk = false } = {}) {
  return _sessionsCache.value && Date.now() - _sessionsCache.t < maxAge && (retryOk || !_sessionsCache.retry) &&
    _sessionsCache.stamp === sessionsStamp() ? _sessionsCache.value : null;
}
function buildSessions({ warm = null, maxAge = 1000 } = {}) {
  const hit = cachedSessions(maxAge, { retryOk: !warm });
  if (hit) return hit;
  // Files as they were before the build: a write that lands during it is never stamped as current.
  const files = filesStamp();
  const value = buildSessionsFresh({ warm });
  // A build that could not read a waiting chat's pane is retried by the next request; the request
  // that waited for it (await buildSessionsAsync(), then buildSessions()) still reuses it.
  const retry = _unverifiedPanes.size > 0;
  _sessionsCache = { t: Date.now(), value, stamp: files + JSON.stringify([..._unverifiedPanes]), retry };
  return value;
}
// A full build reads each needs-you Claude card's pane, and a _pendingCache miss captures it
// synchronously (tens of ms each under load). Capture them off the event loop first and hand the
// results to the build, which still checks each one against a fresh binding read.
let _warmingPendings = null;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function warmPendings() {
  if (_warmingPendings) return _warmingPendings;
  _warmingPendings = (async () => {
    const sessionsDir = path.join(STATE_DIR, 'sessions'), waiting = new Set();
    let names = [];
    try { names = fs.readdirSync(sessionsDir).filter(f => f.endsWith('.json')); } catch (_) {}
    // Every card the build would capture: needs_you with a cockpit chat name.
    const open = openChats();
    for (const name of names) {
      try { const s = readSessionFile(path.join(sessionsDir, name)); if (s && paneReadable(s, open)) waiting.add(s.chatName); } catch (_) {}
    }
    for (const name of _unverifiedPanes) if (!waiting.has(name)) _unverifiedPanes.delete(name);
    const warm = new Map(), captures = [];
    for (const name of waiting) {
      // Start each capture on its own turn: its binding reads and spawn are synchronous.
      await nextTurn();
      // Every completed result, stable or not, is what this build would have captured itself.
      captures.push(pendingCaptureAsync(name).then(result => { if (result.binding) warm.set(name, result); }, () => {}));
    }
    await Promise.all(captures);
    return warm;
  })().finally(() => { _warmingPendings = null; });
  return _warmingPendings;
}
async function buildSessionsAsync() {
  // Decide from one timestamp. Return a cached build only with 200 ms of its 1 s life left, so callers'
  // synchronous buildSessions() right after this await still hit it instead of building unwarmed.
  return cachedSessions(800) || buildSessions({ warm: await warmPendings(), maxAge: 800 });
}

// Reuse a current full build; otherwise build without per-card pane captures or transcript reads.
function statusSessions() {
  return cachedSessions(1000) || buildSessionsFresh({ lightweight: true });
}

// --- Phase 4b: Hermes activity ---
// Re-parsing the 256 KB tail on every activity poll stalled the server ~100 ms; parse once per change.
let _auditCallsCache = { key: '', calls: [] };
function hermesAuditCalls(file = path.join(STATE_DIR, 'audit.jsonl')) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd), key = [file, st.dev, st.ino, st.size, st.mtimeMs].join('\0');
    if (_auditCallsCache.key === key) return _auditCallsCache.calls.slice();
    const size = st.size, length = Math.min(size, 256 * 1024), start = size - length;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    let tail = buffer.subarray(0, read).toString('utf8');
    // A seek may land inside a JSON record or a UTF-8 sequence; discard that first fragment.
    if (start) { const newline = tail.indexOf('\n'); tail = newline < 0 ? '' : tail.slice(newline + 1); }
    const calls = [];
    for (const line of tail.split('\n')) {
      let row; try { row = JSON.parse(line); } catch (_) { continue; }
      if (!row || row.scope !== 'hermes' || typeof row.tool !== 'string' ||
          !(row.tool === 'unknown' || /^cockpit_[a-z_]{1,40}$/.test(row.tool)) ||
          typeof row.ts !== 'string' || !Number.isFinite(Date.parse(row.ts))) continue;
      const call = { ts: new Date(row.ts).toISOString(), tool: row.tool,
        status: ['ok', 'error', 'rate_limited', 'invalid', 'aborted'].includes(row.status) ? row.status : 'error',
        ms: Number.isFinite(row.ms) && row.ms >= 0 ? Math.round(row.ms) : 0 };
      if (typeof row.chat === 'string' && /^(?:(?:mini|laptop):)?ck-[a-z0-9-]{1,40}$/.test(row.chat)) call.chat = row.chat;
      if (row.tool === 'cockpit_auto_restart' && typeof row.reason === 'string') call.reason = row.reason.slice(0, 240);
      if (['mini', 'laptop'].includes(row.host)) call.host = row.host;
      if (['autonomous', 'operator_reply'].includes(row.basis)) call.basis = row.basis;
      calls.push(call);
      if (calls.length > 50) calls.shift();
    }
    _auditCallsCache = { key, calls };
    return calls.slice();
  } catch (_) { return []; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function hermesActivity() {
  const policy = hermesPolicy.get();
  const registry = chatsMod.listChats(), sessions = buildSessions();
  const liveChats = hermesLedger.liveChats().flatMap(entry => {
    if (!['mini', 'laptop'].includes(entry.host) || typeof entry.chat !== 'string' || !/^ck-h-[a-z0-9-]{1,38}$/.test(entry.chat)) return [];
    if (entry.host !== 'mini') return [{ id: entry.host + ':' + entry.chat, state: 'unknown' }];
    const chat = registry.find(row => row.name === entry.chat);
    if (!chat || chat.closed || !chat.alive) return [];
    const session = sessions.find(row => row.chatName === entry.chat);
    return [{ id: 'mini:' + entry.chat, state: ['idle', 'running', 'needs_you', 'ended', 'dead', 'stale'].includes(session?.state) ? session.state : 'unknown' }];
  });
  return { configured: !!policy, policy: policy ? {
    autonomous: policy.approvals?.autonomous || 'readonly', operatorReply: policy.approvals?.operatorReply || 'off',
    hideOperatorPrompts: policy.privacy?.hideOperatorPrompts !== false, operatorDevChats: policy.prompting?.operatorDevChats || 'refuse',
    createsPerDay: policy.caps.createsPerDay, liveHermesChats: policy.caps.liveHermesChats,
    weeklyUsageStopPct: policy.caps.weeklyUsageStopPct,
  } : null, weeklyUsagePct: require('./hermes-policy.js').weeklyUsagePct(usageMod.readCache() || {}),
  todayCreates: Math.max(hermesLedger.todayCreates(), countTodayCreates(registry)), calls: hermesAuditCalls(), liveChats,
  approvals: approvals.list().filter(entry => entry.requestedBy.scope === 'hermes' && ['pending', 'approving'].includes(entry.status))
    .map(entry => ({ id: entry.id, status: entry.status, requestedBy: { scope: 'hermes', id: entry.requestedBy.id } })),
  queue: hermesGateway.activityQueue() };
}
// --- end Phase 4b Hermes activity ---

// --- Phase 4b: Hermes adapters ---
const hermesPolicy = createPolicyStore({ stateDir: STATE_DIR });
// --- Phase 5b event delivery ---
const { EventSources } = require('./event-sources');
const { HermesPusher, loopbackTarget } = require('./events-push');
const { eventsExtraTool } = require('./mcp-events');
const { PeerEvents } = require('./peer-events');
const phase5bPeerOrigins = () => Object.fromEntries(require('./peers').loadPeerConfig(CONFIG, STATE_DIR, { readCredentials: false })
  .filter(peer => peer.url && peer.status !== 'disabled').map(peer => [peer.alias, peer.url]));
const phase5bHideOperatorPrompts = () => hermesPolicy.get()?.privacy?.hideOperatorPrompts !== false;
const phase5bExtraTools = [eventsExtraTool({ getEvents: () => hermesEvents, stateDir: STATE_DIR,
  localHost: () => CONFIG.hostId, pairHost: () => CONFIG.pairHost, peerOrigins: phase5bPeerOrigins,
  readMaxChars: () => hermesPolicy.get()?.readMaxChars || 12000 })];
let phase5bPeerEvents = null;
let hermesEvents = null;
let telegramService = null;
let phase5bSources = null, phase5bPusher = null, phase5bPushInitialized = false;
let phase5bLastPushAt = -Infinity, phase5bLastSeq = 0;
let phase5bHostWarning = false;
const phase5bErrors = new Set();
function phase5bError(code) {
  if (phase5bErrors.has(code)) return;
  phase5bErrors.add(code);
  console.error('Hermes event delivery failed:', code);
}
function phase5bHostValid() {
  if (CONFIG.hostId === 'mini' || CONFIG.hostId === 'laptop') return true;
  if (!phase5bHostWarning) {
    phase5bHostWarning = true;
    console.error('EVENTS_HOSTID_INVALID');
  }
  return false;
}
function phase5bReadEvents(params) {
  const args = { since: 0, limit: 50 };
  const seen = new Set();
  for (const [key, value] of params) {
    if (seen.has(key) || !['since', 'epoch', 'limit'].includes(key)) return { status: 400, body: { error: 'invalid events query' } };
    seen.add(key);
    if (key === 'epoch') {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(value)) return { status: 400, body: { error: 'invalid events query' } };
      args.epoch = value;
    } else {
      if (!/^(0|[1-9][0-9]{0,15})$/.test(value)) return { status: 400, body: { error: 'invalid events query' } };
      const n = Number(value);
      if (!Number.isSafeInteger(n) || (key === 'limit' && (n < 1 || n > 50))) return { status: 400, body: { error: 'invalid events query' } };
      args[key] = n;
    }
  }
  if (!hermesEvents) return { status: 503, body: { error: 'events unavailable' } };
  const epoch = hermesEvents.epoch(), latestSeq = hermesEvents.latestSeq();
  if ((args.epoch === undefined || args.epoch === epoch) && args.since > latestSeq) {
    return { status: 409, body: { error: 'cursor ahead', epoch, latestSeq } };
  }
  try { return { status: 200, body: { ...hermesEvents.read(args), epoch } }; }
  catch (_) { phase5bError('EVENTS_READ_FAILED'); return { status: 503, body: { error: 'events unavailable' } }; }
}
function phase5bPush(safety = false) {
  if (!hermesEvents || CONFIG.hostId !== 'mini') return;
  if (!phase5bPushInitialized) {
    phase5bPushInitialized = true;
    if (CONFIG.hermesPush) {
      try {
        const target = loopbackTarget(CONFIG.hermesPush.target);
        phase5bPusher = new HermesPusher({ events: hermesEvents, stateDir: STATE_DIR, target });
      } catch (_) { phase5bError('EVENTS_PUSH_TARGET_INVALID'); }
    }
  }
  if (!phase5bPusher) return;
  const seq = hermesEvents.latestSeq(), now = Date.now();
  if ((!safety && seq <= phase5bLastSeq) || now - phase5bLastPushAt < 5000) return;
  phase5bLastPushAt = now;
  phase5bLastSeq = seq;
  // No text from webhook errors is logged, and delivery never blocks observation.
  Promise.resolve().then(() => phase5bPusher.runOnce()).then(result => {
    if (result.error) phase5bError('EVENTS_PUSH_FAILED');
  }).catch(error => phase5bError(error.code === 'ENOENT' ? 'EVENTS_PUSH_SECRET_MISSING' : 'EVENTS_PUSH_FAILED'));
}
function phase5bSweep() {
  if (!hermesEvents) return;
  try {
    if (!phase5bSources) phase5bSources = phase5bCreateSources();
    phase5bSources.sweep();
  } catch (_) { phase5bError('EVENTS_SOURCES_FAILED'); }
  if (CONFIG.hostId === 'mini') {
    if (!phase5bPeerEvents) phase5bPeerEvents = new PeerEvents({ peers, events: hermesEvents, log: phase5bError,
      ownsChat: (host, chat) => [...hermesLedger.ownership().values()].some(row => row.host === host && row.chat === chat) });
    Promise.resolve(phase5bPeerEvents.tick()).catch(() => phase5bError('EVENTS_PEER_PULL_FAILED'));
  }
  try { phase5bPush(); } catch (_) { phase5bError('EVENTS_PUSH_FAILED'); }
}
// --- End Phase 5b event delivery ---

// Defer recovery writes until post-bind reconciliation, just like approval recovery.
const hermesLedger = new HermesLedger({ stateDir: STATE_DIR, deferRecovery: true });
function createHermesGateway(peers, ledger, getPolicy = () => null) {
  const { promptHash } = require('./hermes-ledger');
  const actor = requestedBy => {
    if (requestedBy?.scope !== 'hermes' || typeof requestedBy.id !== 'string' || !requestedBy.id) throw new Error('Hermes actor required');
    return { scope: 'hermes', id: requestedBy.id };
  };
  const terminal = status => ['failed', 'denied', 'expired', 'released', 'cancelled'].includes(status);
  function approvalOutcome(who, approvalId, response, readSelfId) {
    if (![200, 404].includes(response.status)) return;
    if (response.status === 404) {
      const current = peers.list().find(row => row.alias === 'laptop');
      if (!readSelfId || current?.status !== 'online' || current.selfId !== readSelfId ||
          response.body?.error !== 'approval not found') return;
      // Peer transport drops API headers, and missing/principal-mismatch replies
      // are indistinguishable. Only the approval's own lifetime bounds release.
      const pending = ledger.entries().findLast(row => row.host === 'laptop' && row.actorId === who.id &&
        row.kind === 'approval' && !row.accounting && row.approvalId === approvalId && row.status === 'pending') ||
        // Legacy rotations retained only merged accounting, with its original ts.
        ledger.accounting().find(row => row.host === 'laptop' && row.actorId === who.id && row.approvalId === approvalId);
      if (!pending || ledger.now() - pending.ts < require('./approvals').TTL_MS + 30 * 60 * 1000) return;
    }
    const known = ledger.accounting().find(row => row.host === 'laptop' && row.actorId === who.id && row.approvalId === approvalId);
    // Accounting survives retired ownership; settled approvals must never revive it.
    if (!known || known.chat || terminal(known.status)) return;
    const body = response.status === 404 ? { status: 'expired' } : response.body;
    const base = { actorId: who.id, host: 'laptop', approvalId,
      ...(known.queueId ? { queueId: known.queueId } : {}) };
    if (body?.status === 'approved' && /^ck-h-[a-z0-9-]{1,38}$/.test(body.chatName || '')) {
      ledger.append({ ...base, kind: 'create', chat: body.chatName, status: 'started' });
      // Approval settlement proves creation, not the asynchronous first-prompt delivery.
      if (known.promptHash) ledger.append({ ...base, kind: 'first_prompt', chat: body.chatName, promptHash: known.promptHash, status: 'pending' });
    } else if (['denied', 'expired', 'failed', 'cancelled'].includes(body?.status)) {
      ledger.append({ ...base, kind: 'approval', status: body.status === 'cancelled' ? 'released' : body.status });
    }
  }
  function queue({ requestedBy }) {
    const who = actor(requestedBy);
    const entries = ledger.entries(), accounts = ledger.accounting();
    const items = peers.queue.list({ alias: 'laptop', requestedBy: who });
    const present = new Set(items.map(item => item.id));
    const recordsById = new Map(), accountsById = new Map();
    for (const row of entries) {
      if (row.host !== 'laptop' || row.actorId !== who.id || !row.queueId) continue;
      if (!recordsById.has(row.queueId)) recordsById.set(row.queueId, []);
      recordsById.get(row.queueId).push(row);
    }
    for (const row of accounts) if (row.host === 'laptop' && row.actorId === who.id && row.queueId) accountsById.set(row.queueId, row);
    // 3b prunes old/overflow items. An absent transport record cannot keep a
    // reservation alive indefinitely; an already-delivered approval is separate.
    for (const account of accounts) {
      if (!peers.queue.lastError && ledger.now() - account.ts > 7 * 86400000 && account.host === 'laptop' && account.actorId === who.id && account.queueId &&
          !present.has(account.queueId) && !account.chat && !account.approvalId && !terminal(account.status)) {
        ledger.append({ actorId: who.id, host: 'laptop', kind: 'queued', queueId: account.queueId,
          status: 'expired', reason: 'queue record aged out' });
      }
    }
    return items.map(item => {
      const records = recordsById.get(item.id) || [];
      const recorded = records.at(-1);
      const account = accountsById.get(item.id);
      const settledCreate = item.kind === 'create' && account && (account.chat || account.approvalId || terminal(account.status));
      const result = item.result?.body || {};
      const model = records.find(row => row.reason?.startsWith('model:'))?.reason.slice(6);
      const error = item.status === 'failed' && String(item.lastError || result.error || '').toLowerCase().includes('model')
        ? 'model not available on laptop: ' + (model || 'unknown') : item.lastError || result.error;
      if (recorded && !settledCreate && ['delivered', 'failed', 'expired', 'cancelled'].includes(item.status) && recorded.status !== (item.status === 'cancelled' ? 'released' : item.status)) {
        const base = { actorId: who.id, host: 'laptop', queueId: item.id };
        const hash = records.find(row => row.promptHash)?.promptHash;
        if (item.status === 'delivered' && item.kind === 'create' && result.name) {
          ledger.append({ ...base, kind: 'create', chat: result.name, status: 'started' });
          // Queue results deliberately omit delivery flags. Creation alone never
          // proves that the asynchronous startup prompt reached the pane.
          if (hash) ledger.append({ ...base, kind: 'first_prompt',
            chat: result.name, promptHash: hash, status: 'pending' });
        } else if (item.status === 'delivered' && result.pendingApproval) {
          ledger.append({ ...base, kind: 'approval', approvalId: result.pendingApproval,
            ...(hash ? { promptHash: hash } : {}), status: 'pending' });
        }
        if (item.status === 'delivered' && item.kind === 'input' && item.chat && hash) {
          ledger.append({ ...base, kind: 'prompt', chat: item.chat, promptHash: hash, status: 'sent' });
        }
        ledger.append({ ...base, kind: 'queued', status: item.status === 'cancelled' ? 'released' : item.status });
      }
      return { id: item.id, status: item.status, age: item.ageMs, ...(error ? { error } : {}) };
    });
  }
  let reconciling, approvalCursor = 0;
  const approvalReads = new Map();
  async function reconcile() {
    if (reconciling) return reconciling;
    reconciling = (async () => {
      const actors = new Set([...ledger.entries(), ...ledger.accounting()].filter(row => row.host === 'laptop').map(row => row.actorId));
      for (const id of actors) queue({ requestedBy: { scope: 'hermes', id } });
      if (peers.list().find(row => row.alias === 'laptop')?.status !== 'online') return;
      const fleet = peers.fleet?.({ closed: true });
      if (fleet && !fleet.hosts?.find(row => row.alias === 'laptop')?.stale) {
        const current = new Map(fleet.chats.filter(row => row.host === 'laptop' && !row.stale).map(row => [row.name, row]));
        const latestMutation = new Map();
        for (const entry of ledger.entries()) {
          if (entry.host === 'laptop' && entry.chat &&
              (entry.kind === 'create' || entry.kind === 'owned_snapshot')) {
            latestMutation.set(entry.chat, Math.max(latestMutation.get(entry.chat) || 0, entry.ts));
          }
        }
        const pendingPrompts = new Map();
        for (const entry of ledger.entries()) {
          if (entry.host !== 'laptop' || !entry.chat || !entry.promptHash) continue;
          const key = JSON.stringify([entry.actorId, entry.chat, entry.promptHash]);
          if (entry.kind === 'first_prompt' && entry.status === 'pending') pendingPrompts.set(key, entry);
          else if ((entry.kind === 'prompt' && entry.status === 'sent') ||
              (entry.kind === 'first_prompt' && entry.status === 'failed')) pendingPrompts.delete(key);
        }
        for (const pending of pendingPrompts.values()) {
          const row = current.get(pending.chat);
          const snapshotAt = row?.[Symbol.for('cockpit.hermesFleetSnapshotAt')];
          if (!Number.isFinite(snapshotAt) || snapshotAt <= Math.max(latestMutation.get(pending.chat) || 0, pending.ts) + 1000) continue;
          if (row && (row.closed || row.alive === false || row.promptUndelivered)) {
            ledger.append({ actorId: pending.actorId, host: 'laptop', kind: 'first_prompt', chat: pending.chat,
              promptHash: pending.promptHash, status: 'failed' });
          } else if (row && !row.pendingPrompt && row.firstPromptSentAt) {
            ledger.append({ actorId: pending.actorId, host: 'laptop', kind: 'prompt', chat: pending.chat,
              promptHash: pending.promptHash, status: 'sent' });
          }
        }
        for (const owned of ledger.ownership().values()) {
          if (owned.host !== 'laptop') continue;
          const row = current.get(owned.chat);
          // Missing rows are not proof of closure. Only fresh, explicit liveness counts.
          if (!row || (!row.closed && typeof row.alive !== 'boolean')) continue;
          const snapshotAt = row[Symbol.for('cockpit.hermesFleetSnapshotAt')];
          if (!Number.isFinite(snapshotAt) || snapshotAt <= (latestMutation.get(owned.chat) || 0) + 1000) continue;
          const alive = !row.closed && row.alive !== false;
          if (alive !== (owned.status !== 'ended')) ledger.append({ actorId: owned.actorId,
            host: 'laptop', kind: 'create', chat: owned.chat, status: alive ? 'resumed' : 'ended' });
        }
      }
      const pending = ledger.accounting().filter(row => row.host === 'laptop' &&
        /^[a-f0-9-]{36}$/.test(row.approvalId || '') && !row.chat && !terminal(row.status));
      // Bound the caller's wait, never the transport timeout: a slow approval
      // read must not mark the laptop offline or divert later writes into its queue.
      const deadline = Date.now() + 1200;
      let visited = 0;
      for (; visited < Math.min(3, pending.length); visited++) {
        const state = peers.list().find(entry => entry.alias === 'laptop');
        if (!state?.selfId || state.status !== 'online' || Date.now() >= deadline) break;
        const row = pending[(approvalCursor + visited) % pending.length];
        const who = { scope: 'hermes', id: row.actorId };
        const key = JSON.stringify([state.selfId, who.id, row.approvalId]);
        let read = approvalReads.get(key);
        if (!read) {
          const request = peers.request || peers.forward;
          read = { ready: false };
          read.promise = Promise.resolve().then(() => request.call(peers, 'laptop', {
            method: 'GET', route: `/api/approvals/${row.approvalId}`, requestedBy: who,
          })).then(response => { read.ready = true; read.response = response; },
            () => { read.ready = true; });
          approvalReads.set(key, read);
        }
        let timer;
        try {
          if (!read.ready) await Promise.race([read.promise,
            new Promise(resolve => { timer = setTimeout(resolve, Math.min(400, Math.max(0, deadline - Date.now()))); })]);
          if (read.ready) {
            approvalReads.delete(key);
            const current = peers.list().find(entry => entry.alias === 'laptop');
            if (read.response && current?.status === 'online' && current.selfId === state.selfId)
              approvalOutcome(who, row.approvalId, read.response, state.selfId);
          }
        } finally { if (timer) clearTimeout(timer); }
      }
      approvalCursor = pending.length ? (approvalCursor + visited) % pending.length : 0;
      // Retain late results only while their reservation and principal remain current.
      const identity = peers.list().find(entry => entry.alias === 'laptop')?.selfId;
      const active = new Set(pending.map(row => JSON.stringify([identity, row.actorId, row.approvalId])));
      for (const key of approvalReads.keys()) if (!active.has(key)) approvalReads.delete(key);
    })();
    try { await reconciling; } finally { reconciling = undefined; }
  }
  function activityQueue() {
    const actors = new Set([...ledger.entries(), ...ledger.accounting()].filter(row => row.host === 'laptop' && row.queueId).map(row => row.actorId));
    return [...actors].flatMap(id => queue({ requestedBy: { scope: 'hermes', id } }).map(item => ({
      ...item, host: 'laptop', requestedBy: { scope: 'hermes', id },
    })));
  }
  return {
    status(alias) {
      const state = peers.list().find(row => row.alias === alias);
      return { status: !state ? 'not_configured' : state.status,
        lastSeenAt: state?.lastSeenAt || null };
    },
    rows(alias) {
      const fleet = peers.fleet({ closed: true });
      return { sessions: fleet.sessions.filter(row => row.host === alias), chats: fleet.chats.filter(row => row.host === alias) };
    },
    async forward(alias, method, route, body, { idempotencyKey, requestedBy, noQueue } = {}) {
      const who = actor(requestedBy);
      if (alias !== 'laptop') throw new Error('unknown host');
      // Reject before URL normalization can turn an identifier into another route.
      if (typeof route !== 'string' || !route.startsWith('/') || /\.\.|%2e|%2f|\\/i.test(route)) throw new Error('invalid gateway route');
      const url = new URL(route, 'http://cockpit.invalid');
      if (url.origin !== 'http://cockpit.invalid' || url.pathname !== route.split('?')[0]) throw new Error('invalid gateway route');
      // A separate paste or multiline approval must never become a queued launch.
      const nonqueueableCreate = method === 'POST' && url.pathname === '/api/chats' &&
        (body?.prompt === undefined || /[\r\n]/.test(body.prompt) || Buffer.byteLength(body.prompt, 'utf8') > 4096);
      if (nonqueueableCreate && peers.list().find(row => row.alias === alias)?.status === 'offline') {
        throw new Error(alias + " offline; multi-line or over 4096-byte prompts can't be queued");
      }
      const approve = method === 'POST' && /^\/api\/chats\/(ck-[a-z0-9-]{1,40})\/approve$/.exec(url.pathname);
      if (approve) {
        const evidence = await peers.forward(alias, { method: 'GET', route: `/api/chats/${approve[1]}/mcp`,
          query: { view: 'status', owned: ledger.owns(who.id, alias, approve[1]) ? '1' : '0', hide: '1',
            ...(getPolicy()?.approvals?.operatorReply === 'questions' ? { questions: '1' } : {}) }, requestedBy: who });
        if (evidence.status !== 200) return { status: evidence.status, body: [503, 504].includes(evidence.status)
          ? { error: alias + " offline; a permission prompt can't be re-verified" } : evidence.body };
        const pending = evidence.body?.pending;
        if (evidence.body?.state !== 'needs_you' || pending?.promptId !== body?.promptId ||
            !require('./approval-binding').sameApprovalBinding(pending?.approvalBinding, body?.approvalBinding)) {
          return { status: 409, body: { error: 'prompt changed' } };
        }
        // The laptop peer is read-only even when mini policy permits relaying the operator.
        // Writes must be answered by the operator directly on the laptop's phone UI.
        if (pending?.kind === 'question') {
          if (getPolicy()?.approvals?.operatorReply !== 'questions' || body?.basis !== 'operator_reply') {
            return { status: 403, body: { error: 'question relay requires operator reply and questions policy' } };
          }
        } else if (!pending || pending.kind === 'unparsed' || !pending.commandExact || !pending.autonomous?.eligible) {
          return { status: 403, body: { error: 'laptop peer approvals are read-only; answer directly on the laptop /m approval link' } };
        }
      }
      const readState = peers.list().find(row => row.alias === alias);
      const readSelfId = readState?.status === 'online' ? readState.selfId : undefined;
      const response = await peers.forward(alias, { method, route: url.pathname,
        ...(url.search ? { query: Object.fromEntries(url.searchParams) } : {}),
        body: approve ? { ...body, requestedBy: who } : body,
        ...(nonqueueableCreate || noQueue === true ? { noQueue: true } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}), requestedBy: who });
      if (response.queued) {
        // Store only metadata beside the existing durable 3b queue, never a prompt copy.
        ledger.append({ actorId: who.id, host: alias, kind: 'queued', queueId: response.queued,
          ...(body?.createdBy?.reservationId ? { reservationId: body.createdBy.reservationId } : {}),
          ...(route === '/api/chats' && body?.model ? { reason: 'model:' + body.model } : {}),
          ...(route === '/api/chats' && body?.prompt ? { promptHash: promptHash(body.prompt) } : {}),
          ...(url.pathname.endsWith('/input') && body?.text ? { promptHash: promptHash(body.text) } : {}), status: 'queued' });
        return { queued: response.queued };
      }
      if (method === 'GET' && url.pathname.startsWith('/api/approvals/')) {
        approvalOutcome(who, url.pathname.split('/').at(-1), response, readSelfId);
      }
      return { status: response.status, body: response.body };
    },
    queue, reconcile, activityQueue,
  };
}
const hermesGateway = createHermesGateway(peers, hermesLedger, () => hermesPolicy.get());
const hermesAdapters = {
  hermesPolicy: () => hermesPolicy.get(),
  peerWorkspaces: () => {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'config.json'), 'utf8'));
      return Object.fromEntries(Object.entries(config.peerPolicy?.workspaces || {})
        .filter(([alias, value]) => ['example-app', 'pixel-saas', 'cockpit', 'automation'].includes(alias) && typeof value === 'string')
        .map(([alias, value]) => [alias, { host: 'laptop', path: value.replace(/^~(?=\/|$)/, os.homedir()) }]));
    } catch (_) { return {}; }
  },
  listChats: () => {
    const chats = chatsMod.listChats();
    const recovery = new Map(chatsMod.loadChatsStrict().map(chat => [chat.name, chat.lastSubmitAt]));
    // Preserve public liveness semantics while supplying private recovery timing.
    return chats.map(chat => ({ ...chat, lastSubmitAt: recovery.get(chat.name) }));
  }, buildSessions: () => buildSessionsFresh({ lightweight: true }),
  pendingForRoute: name => pendingFor(name, { fresh: true, scope: 'hermes' }),
  pendingQuestionForRoute: name => pendingFor(name, { fresh: true, strictCapture: true, scope: 'peer' }),
  ...require('./mcp-read-cache').createTranscriptReads({
    knownTranscriptPaths, readTranscript: (file, opts) => transcriptMod.readMcpTranscript(file, opts), mediatedTurns,
    readCodexRollout: codexRollout.readRollout, correlatedCodexRollout: codexRollout.correlatedRollout,
  }),
  pendingFor: (name) => {
    const before = bindingContext(name);
    const pane = chatsMod.inputScreen(name, { joined: true });
    const dialogPane = segment(pane, before.session?.provider || 'claude').dialog?.rows.join('\n') || '';
    const value = promptReader.parsePrompt(dialogPane, { strict: true });
    const nativePending = promptReader.parsePrompt(dialogPane, { continuations: true });
    const after = bindingContext(name);
    Object.defineProperties(value, {
      nativePending: { value: nativePending },
      evidenceStable: { value: sameBindingContext(before, after) },
      bindingContext: { value: after },
    });
    return value;
  },
  pendingTool: (chat, session, captured) => {
    if (!captured?.evidenceStable) return null;
    session = captured.bindingContext.session;
    const file = session.transcriptPath;
    if (chat.mediated || (file && !knownTranscriptPaths().has(file))) return null;
    return pendingTool(session, { fullInput: true });
  },
  readUsage: () => usageMod.readCache(),
  todayCreates: () => Math.max(hermesLedger.todayCreates(), countTodayCreates(chatsMod.listChats())),
};
const hermesProjection = createProjection({ getPolicy: () => hermesPolicy.get(), adapters: hermesAdapters, ledger: hermesLedger });
const consumeHermesCall = createCallLimiter({ policy: hermesPolicy, audit: auditLog });
const hermesActions = createHermesActions({
  consumeCall: consumeHermesCall,
  actorActive: id => scopedTokens.read().some(row => row.id === id && row.scope === 'hermes' && row.revokedAt === null),
  policy: hermesPolicy, ledger: hermesLedger, gateway: hermesGateway, approvals,
  chats: () => chatsMod.listChats(), recoveryChats: () => chatsMod.loadChatsStrict(), readUsage: () => usageMod.readCache(),
  actions: { input: chatInputAction, approve: chatApproveAction, wrap: chatWrapAction,
    resume: chatResumeAction, kill: chatKillAction, create: chatCreateAction },
  readPending: async (name, actorId) => {
    const row = await hermesProjection.find(name);
    return { state: row.state, pending: await hermesProjection.pending(row, actorId) };
  },
});
const hermesTools = createTools({ policy: hermesPolicy, adapters: hermesAdapters,
  hermesActions, ledger: hermesLedger, gateway: hermesGateway, extraTools: phase5bExtraTools });
function recordHermesApprovalChanges(entries) {
  for (const entry of entries) {
    if (entry.requestedBy.scope !== 'hermes' || !['approved', 'denied', 'expired', 'failed'].includes(entry.status)) continue;
    const records = hermesLedger.entries().filter(row => row.host === 'mini' && row.actorId === entry.requestedBy.id && row.approvalId === entry.id);
    if (!records.length || records.at(-1).status === entry.status) continue;
    // A chat that started still consumes its cap if later delivery or persistence failed.
    if (entry.status === 'failed' && records.some(row => row.kind === 'create' && row.chat)) continue;
    hermesLedger.append({ actorId: entry.requestedBy.id, host: 'mini', kind: 'approval',
      approvalId: entry.id, status: entry.status, ...(entry.chatName ? { chat: entry.chatName } : {}) });
  }
}
approvals.onChange(recordHermesApprovalChanges);
// --- end Phase 4b Hermes adapters ---
const handleMcp = createMcpHandler({
  consumeCall: consumeHermesCall,
  authenticate: secret => scopedTokens.authenticate(secret), tools: hermesTools,
  policy: hermesPolicy, audit: auditLog,
  allowedOrigin: (origin, req) => {
    try {
      const url = new URL(origin);
      if (url.origin !== origin || url.username || url.password) return false;
      const originRequest = { headers: { host: url.host } };
      if (!allowedHost(originRequest)) return false;
      return isLocal(req)
        ? url.protocol === 'http:' && isLoopbackHost(originRequest) && url.port === String(PORT)
        : url.protocol === 'https:' && !isLoopbackHost(originRequest) && !url.port;
    } catch (_) { return false; }
  },
});

// Auto-shutdown after 30 min of no events unless the startup config opts into always-on.
let alwaysOn = false;
let lastActivity = Date.now();
function positiveMilliseconds(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const TIMEOUT = positiveMilliseconds(process.env.CK_IDLE_TIMEOUT_MS, 30 * 60 * 1000);
const IDLE_CHECK_MS = positiveMilliseconds(process.env.CK_IDLE_CHECK_MS, 60000);
let ownsPidFile = false;

function sessionsDirActive() {
  // Treat fresh session-file writes as activity even if nobody hit the HTTP API.
  try {
    const sessionsDir = path.join(STATE_DIR, 'sessions');
    let newest = 0;
    for (const f of fs.readdirSync(sessionsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const m = fs.statSync(path.join(sessionsDir, f)).mtimeMs;
        if (m > newest) newest = m;
      } catch (e) {}
    }
    return newest > 0 && Date.now() - newest < TIMEOUT;
  } catch (e) {
    return false;
  }
}

let activityCheck = null;

function cleanup() {
  changeStream.stop();
  telegramService?.stop();
  clearInterval(activityCheck);
  if (ownsPidFile) {
    try { fs.unlinkSync(PID_FILE); } catch (e) {}
  }
}

process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });

const eventsLog = require('./events-log').createEventsLog(EVENTS_FILE);
function getEvents(since) {
  return eventsLog.read(since);
}

function getWeeklyStats(events) {
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const dayAgo = now - 24 * 60 * 60 * 1000;

  const toolCalls = events.filter(e => e.type === 'tool_call');
  const weekCalls = toolCalls.filter(e => e.timestamp > weekAgo).length;
  const dayCalls = toolCalls.filter(e => e.timestamp > dayAgo).length;

  // Calculate day of week (0=Sun)
  const dayOfWeek = new Date().getDay();
  const daysIntoWeek = dayOfWeek === 0 ? 7 : dayOfWeek;

  return { weekCalls, dayCalls, daysIntoWeek };
}

function getTaskState(events, now) {
  return dashboardState.classifyTasks(dashboardState.reduceTasks(events), buildSessions(), now)
    .map(task => ({ ...task, relativeTime: dashboardState.relativeTime(task.lastEventAt, now) }));
}

function appendTaskUpdates(keys, status) {
  if (!['completed', 'abandoned'].includes(status)) throw new Error('invalid task status');
  if (!Array.isArray(keys) || !keys.length || keys.length > 1000) throw new Error('taskKeys must be a non-empty array');
  const known = new Set(dashboardState.reduceTasks(getEvents(0)).map(task => task.key));
  const now = Date.now();
  const lines = [];
  for (const raw of [...new Set(keys)]) {
    const key = String(raw || '');
    if (!/^[A-Za-z0-9._-]{1,100}:\d{1,5}$/.test(key) || !known.has(key)) throw new Error('unknown task key');
    const split = key.lastIndexOf(':');
    lines.push(JSON.stringify({
      type: 'task_update', taskKey: key, taskId: key.slice(split + 1), status,
      timestamp: now, sessionId: key.slice(0, split), source: 'cockpit',
    }));
  }
  fs.appendFileSync(EVENTS_FILE, lines.join('\n') + '\n');
  return lines.length;
}

const requestHandler = async (req, res) => {
  // Fail closed while Serve still targets the primary port, even for allowlisted hosts.
  if (req.socket.localPort === PORT && !isLoopbackHost(req)) {
    const message = 'This port is local-only. Point tailscale serve at the remote listener (see docs/onboarding/PAIRING.md).';
    if (Date.now() - lastLocalOnlyWarning >= 60000) {
      lastLocalOnlyWarning = Date.now();
      console.error(message);
    }
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(message);
  }
  if (req.socket.localPort !== PORT && isLoopbackHost(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Loopback Hosts are forbidden on the remote listener.');
  }
  // Lets a test harness prove it is talking to the server IT spawned, not a stray one on the same port.
  if (isLocal(req)) res.setHeader('X-Cockpit-Pid', String(process.pid));
  if (!allowedHost(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden host');
  }
  // CLI rotation atomically replaces the file; refresh before any authentication decision.
  reloadUiToken();
  lastActivity = Date.now();
  const parsed = new URL(req.url, `http://localhost:${PORT}`);

  // Resolve the bearer independently: a simultaneous UI header must not mask a
  // status credential and turn it into UI authority on another route.
  const bearerActor = req.headers.authorization ? securityMod.authScope(
    { ...req, headers: { ...req.headers, 'x-cockpit-token': undefined } }, TOKEN, scopedTokens) : null;
  // Without a UI header the bearer-only result is exactly authScope(req): reuse it.
  const bearerOnly = !!req.headers.authorization && req.headers['x-cockpit-token'] === undefined;
  const scopedActor = bearerOnly || bearerActor?.scope === 'status' ? bearerActor : authScope(req);
  if (parsed.pathname === '/api/status/summary' || scopedActor?.scope === 'status') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let status = 403, body = { error: 'forbidden' };
    const access = statusSummary.statusAccess(req, scopedActor, parsed.pathname, parsed.search);
    if (access !== 403) {
      if (access === 405) { status = 405; body = { error: 'method not allowed' }; res.setHeader('Allow', 'GET'); }
      else {
        const now = Date.now(), prior = (statusCalls.get(scopedActor.id) || []).filter(at => now - at < 60000);
        if (prior.length >= 30) { status = 429; body = { error: 'rate limited' }; res.setHeader('Retry-After', '60'); }
        else {
          prior.push(now); statusCalls.set(scopedActor.id, prior);
          try {
            const host = CONFIG.hostId || 'mini';
            // listChats() reads an unreadable registry as empty; that must not look like an all-clear.
            let chats = null;
            try { const registry = chatsMod.loadChatsStrict(), listed = chatsMod.listChats(); if (listed.length === registry.length) chats = listed; }
            catch (_) { /* Unknown registry. */ }
            // The shared session projection covers every provider. Ollama chats are mediated
            // (no pane, never waiting on a dialog), so their state is whether a reply is generating.
            const sessions = statusSessions().concat((chats || []).filter(chat => chat.provider === 'ollama').map(chat => ({
              chatName: chat.name, provider: 'ollama', state: ollamaChat.isBusy(chat.name) ? 'running' : 'idle' })));
            // The projection may be up to a second old. The capture grounds an outcome only for
            // the episode its own fresh binding read, so a stale projection stays unknown.
            const latest = statusSummary.latestByChat(sessions);
            const waiting = (chats || []).filter(chat => statusSummary.summaryChat(chat) && latest.get(chat.name)?.state === 'needs_you').map(chat => chat.name);
            const pending = new Map(await Promise.all(waiting.map(name =>
              pendingForAsync(name, { fresh: true, strictCapture: true, includeAnswered: true, scope: 'ui' })
                .then(value => [name, value], () => [name, undefined]))));
            const local = statusSummary.localSummary({ host, chats, sessions, approvals: approvals.entries, idKey: statusIdKey,
              resolvePending: (name, session) => statusSummary.sameEpisode(pending.get(name), session) ? pending.get(name) : undefined });
            body = statusSummary.combine(local, await statusSummary.remoteSummary({ host, config: CONFIG, stateDir: STATE_DIR }));
            status = 200;
          } catch (_) { status = 503; body = { error: 'status unavailable' }; }
        }
      }
    }
    return peerJson(res, status, body);
  }

  // A status bearer returned above, so scopedActor is this request's authScope(req).
  if (scopedActor?.scope === 'approver') {
    return approverRoutes(req, res, parsed.pathname, scopedActor);
  }

  // Phase 4a: ONLY /mcp accepts an unpaired Hermes bearer on the remote listener.
  // Keep this block separate from peer routing (Phase 3a). The MCP handler checks
  // scope itself; no UI-token or paired-device guard is relaxed for other paths.
  if (parsed.pathname === '/mcp') {
    return handleMcp(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      if (!res.writableEnded) res.end(JSON.stringify({ error: 'MCP request failed' }));
    });
  }
  const requestActor = scopedActor;
  const isPeer = requestActor && requestActor.scope === 'peer';

  // Record the final status, with no query string, body, header or pairing secret.
  // Peer reads and denials are audited too; other scopes retain the Phase 0 behavior.
  const mutationPaths = new Set(['/api/tasks/actions', '/api/duplicates/dismiss', '/api/sessions/save-kill',
    '/api/update', '/api/update/apply', '/api/update/check', '/api/update/config', '/api/autowrap',
    '/api/dispatch', '/api/dispatch/run', '/api/dispatch/kill', '/api/token/rotate', '/api/pair/start', '/api/pair/devices', '/api/pair/revoke']);
  // Phase 3b: audit federation mutations
  const isChatPath = parsed.pathname.startsWith('/api/chats');
  if (typeof res.once === 'function' && (isPeer || (['POST', 'DELETE'].includes(req.method) &&
      (mutationPaths.has(parsed.pathname) || isChatPath || parsed.pathname.startsWith('/api/approvals') || parsed.pathname.startsWith('/api/peers/'))) || (['GET', 'POST'].includes(req.method) && parsed.pathname === '/pair'))) {
    const actor = requestActor;
    const device = pairedDevice(req);
    const chatRoute = parsed.pathname.match(/^\/api\/chats(?:\/(ck-[a-z0-9-]{1,40})(?:\/(screen|cursor|frame|input|keys|approve|menu-key|answers|term|transcript|messages|commands|panel|files|file|ticket|upload|wrap|resume))?)?$/);
    const peerAuditPath = parsed.pathname.startsWith('/api/peers/') && !/^\/api\/peers\/(?:queue\/[0-9a-f-]{36}(?:\/release)?|[a-z][a-z0-9-]{0,15}\/(?:sessions|chats(?:\/ck-[a-z0-9-]{1,40}(?:\/[a-z-]+)?)?|approvals\/[0-9a-f-]{36}))$/.test(parsed.pathname)
      ? '/api/peers/:invalid' : parsed.pathname;
    const auditPath = isChatPath && !chatRoute ? '/api/chats/:invalid' : peerAuditPath;
    const hasCredentials = !!(req.headers['x-cockpit-token'] || req.headers.authorization ||
      /(?:^|;\s*)ck_device=/.test(req.headers.cookie || ''));
    let recorded = false;
    const record = () => {
      if (recorded || res.auditClosed) return;
      recorded = true;
      const paired = req.pairedActor || device;
      if (!hasCredentials && !paired) { auditLog.unauth(auditPath); return; }
      auditLog.append({ scope: actor === 'ui' ? 'ui' : actor ? actor.scope : paired ? 'ui' : null,
        actorId: actor && actor !== 'ui' ? actor.id : paired ? paired.id : null,
        method: req.method, path: auditPath, ...(chatRoute && chatRoute[1] ? { chat: chatRoute[1] } : {}),
        status: res.writableFinished ? res.statusCode : 'aborted' }).catch(() => {});
    };
    res.once('finish', record);
    res.once('close', record);
  }
  const deadline = tapDeadline(req, isPeer);
  const expired = () => { res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(EXPIRED_BODY); };
  // Phase 3a peer guard. Bearer peers use either listener without a paired-device cookie.
  // Never relax requireUiToken itself: that guard still protects all UI-only routes.
  if (isPeer) {
    res.setHeader('X-Cockpit-Peer-Api', '1'); // Phase 3b target version, including guard refusals.
    const route = peerRoute(req.method, parsed.pathname);
    if (!route) return peerJson(res, 403, { error: 'forbidden for peer' });
    if (route[2] === 'owned') {
      const denied = chatOwnershipError(parsed.pathname.split('/')[3], requestActor);
      if (denied) return peerJson(res, denied.status, denied.body);
    }
    if (req.method !== 'GET') {
      // Phase 3b fix-up 5: rotation retains the host mutation budget.
      const retry = peerLimit.take(requestActor.principal);
      if (retry) { res.setHeader('Retry-After', String(retry)); return peerJson(res, 429, { error: 'peer mutation rate limit exceeded' }); }
    }
    if (req.method === 'POST' && (parsed.pathname === '/api/chats' || /\/(input|approve)$/.test(parsed.pathname))) {
      try {
        const body = await new Promise((resolve, reject) => readBody(req, (value, error) => error ? reject(error) : resolve(value)));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return peerJson(res, 400, { error: 'expected a JSON object' });
        if (parsed.pathname === '/api/chats' && body.prompt !== undefined && typeof body.prompt !== 'string') {
          return peerJson(res, 400, { error: 'prompt must be a string' });
        }
        if (parsed.pathname === '/api/chats' && typeof body.prompt === 'string' && Buffer.byteLength(body.prompt, 'utf8') > 4096) {
          return peerJson(res, 413, { error: 'peer prompt exceeds 4 KB' });
        }
        if (parsed.pathname === '/api/chats' && typeof body.prompt === 'string') {
          try { require('./hermes-actions').validateAutomationText(body.prompt, { scope: 'peer' }); }
          catch (error) { return peerJson(res, 400, { error: error.message }); }
        }
        if (parsed.pathname === '/api/chats') {
          for (const [field, limit] of Object.entries({ title: 200, model: 64, effort: 64, provider: 64 })) {
            if (body[field] !== undefined && (typeof body[field] !== 'string' || body[field].length > limit)) {
              return peerJson(res, 400, { error: `${field} must be a string of at most ${limit} characters` });
            }
          }
        }
        // Phase 3b: peers cannot append to an existing draft.
        if (parsed.pathname.endsWith('/input') && body.forceAppend === true) return peerJson(res, 400, { error: 'forceAppend is not allowed for peer' });
        req.peerBody = body; // The existing input route consumes the original body, including mode.
        const key = req.headers['idempotency-key'];
        if (key !== undefined) {
          // Phase 3b fix-up 5: deduplication and its per-actor cap use the host principal.
          const entry = await peerIdempotency.begin(requestActor.principal, key, req.method, parsed.pathname, body, { firstAttemptAt: req.headers['x-cockpit-first-attempt-at'] });
          if (entry.replay) {
            res.writeHead(entry.replay.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end(entry.replay.body);
          }
          let finished = false;
          res.once('close', () => { if (!finished) peerIdempotency.fail(entry.id); });
          res.peerComplete = (status, body) => {
            if (!finished) {
              finished = true;
              try {
                // Phase 3b: an explicit pre-side-effect refusal is safe to retry with the same key.
                if (peerTarget.preSideEffectRefusal(parsed.pathname, status, body)) peerIdempotency.release(entry.id, { status, body });
                else peerIdempotency.finish(entry.id, { status, body });
              }
              catch (error) {
                peerIdempotency.fail(entry.id);
                console.error('Peer result persistence failed:', error.message);
                // The durable reservation remains: a retry cannot repeat the side effect.
                return { status: 503, body: JSON.stringify({ error: 'request outcome unknown; inspect the chat before retrying' }) };
              }
            }
            return { status, body };
          };
        }
        if (parsed.pathname === '/api/chats') {
          const resolved = peerTarget.workspaceBody(STATE_DIR, body);
          if (body.provider === 'codex') {
            if (body.profile && body.profile !== 'dev') return peerJson(res, 400, { error: 'codex supports only the dev permission profile' });
            if (body.createdBy?.scope === 'hermes') {
              const error = require('./hermes-policy').checkCodex(hermesPolicy.get(), body.model, body.effort);
              if (error) return peerJson(res, 400, { error });
            }
          }
          if (body.profile === undefined || body.profile === 'dev') {
            const entry = approvals.create({ ...body, profile: 'dev', namePrefix: 'ck-h-' }, requestActor);
            return peerJson(res, 202, { pendingApproval: entry.id });
          }
          if (!['nondev', 'dispatch'].includes(body.profile)) return peerJson(res, 400, { error: 'unknown permission profile' });
          req.peerBody = resolved;
        }
      } catch (error) { return peerJson(res, error.statusCode || 400, { error: error.message }); }
    }
  }

  // --- Phase 4b: peer MCP projection ---
  const mcpProjectionRoute = parsed.pathname.match(/^\/api\/chats\/(ck-[a-z0-9-]{1,40})\/mcp$/);
  if (mcpProjectionRoute) {
    if (!isPeer) return peerJson(res, 403, { error: 'peer scope required' });
    if (req.method !== 'GET') return peerJson(res, 405, { error: 'method not allowed' });
    try {
      const body = await require('./mcp-projection').projectPeer(mcpProjectionRoute[1], parsed.searchParams, hermesAdapters);
      return peerJson(res, 200, body);
    } catch (error) {
      return peerJson(res, error.statusCode || (error.message === 'chat not found' ? 404 : 500), { error: error.statusCode === 400 ? error.message : 'unable to project chat' });
    }
  }
  // --- end Phase 4b peer MCP projection ---
  // --- Phase 5b peer event source route ---
  if (parsed.pathname === '/api/events-hermes') {
    if (!isPeer) return peerJson(res, 403, { error: 'peer scope required' });
    const result = phase5bReadEvents(parsed.searchParams);
    return peerJson(res, result.status, result.body);
  }
  // --- End Phase 5b peer event source route ---

  // Phase 3a approval inbox: only the requester can poll a peer request, only UI can decide it.
  if (parsed.pathname === '/api/approvals' || parsed.pathname.startsWith('/api/approvals/')) {
    if (!isPeer && !requireUiToken(req, res, true)) return;
    const match = parsed.pathname.match(/^\/api\/approvals(?:\/([a-f0-9-]{36})(?:\/(approve|deny))?)?$/);
    if (!match) return peerJson(res, 404, { error: 'approval not found' });
    const [, id, action] = match;
    try {
      if (req.method === 'GET' && !id) return peerJson(res, 200, { approvals: approvals.list().map(publicApproval) });
      if (req.method === 'GET' && id && !action) {
        const entry = approvals.get(id);
        // Phase 3b fix-up 5: approval ownership survives same-label rotation.
        if (!entry || (isPeer && (entry.requestedBy.scope !== 'peer' || !(entry.requestedBy.principal === requestActor.principal || entry.requestedBy.id === requestActor.id)))) return peerJson(res, 404, { error: 'approval not found' });
        return peerJson(res, 200, publicApproval(entry));
      }
      // Phase 3b fix-up 5: only the requesting peer can cancel a pending launch.
      if (req.method === 'DELETE' && id && !action && isPeer) {
        const entry = approvals.get(id);
        if (!entry || entry.requestedBy.scope !== 'peer' || !(entry.requestedBy.principal === requestActor.principal || entry.requestedBy.id === requestActor.id)) {
          return peerJson(res, 404, { error: 'approval not found' });
        }
        return peerJson(res, 200, publicApproval(approvals.cancel(id)));
      }
      if (req.method === 'POST' && id && action && !isPeer) {
        // The decision is an instant tap; the chat launch it triggers runs without a deadline.
        if (!assertLive(deadline)) return peerJson(res, 409, { error: 'request expired' });
        // Dev approvals resolve on this host, by the original requester's scope.
        const entry = await decideApprovalAction(id, action);
        return peerJson(res, 200, publicApproval(entry));
      }
      return peerJson(res, 405, { error: 'method not allowed' });
    } catch (error) { return peerJson(res, error.statusCode || 400, { error: error.message }); }
  }

  // Ledger maintenance requires the primary local listener and its UI token.
  if (parsed.pathname === '/api/peers/ledger' || parsed.pathname === '/api/peers/ledger/clear-completed') {
    if (!isLocal(req)) return peerJson(res, 403, { error: 'local UI token required' });
    if (!requireUiToken(req, res, true)) return;
    try {
      if (parsed.pathname === '/api/peers/ledger') {
        if (req.method !== 'GET') return peerJson(res, 405, { error: 'method not allowed' });
        return peerJson(res, 200, peerIdempotency.inspect());
      }
      if (req.method !== 'POST') return peerJson(res, 405, { error: 'method not allowed' });
      const body = await new Promise((resolve, reject) => readBody(req, (value, error) => error ? reject(error) : resolve(value)));
      if (typeof body?.principal !== 'string' || !body.principal.trim()) return peerJson(res, 400, { error: 'principal is required' });
      return peerJson(res, 200, peerIdempotency.clearCompleted(body.principal));
    } catch (error) { return peerJson(res, error.statusCode || 503, { error: 'peer ledger unavailable' }); }
  }

  // ---- Phase 3b federation (client side) ----
  if (parsed.pathname === '/api/fleet' || parsed.pathname === '/api/peers' || parsed.pathname.startsWith('/api/peers/')) {
    if (await peersHttp.handle(req, res, parsed, { peers, requireUiToken: requireFederationAuth, readBody, warmSessions: buildSessionsAsync, deadline })) return;
  }
  // ---- end Phase 3b ----

  if (parsed.pathname === '/api/whoami') {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    const actor = requestActor;
    const device = actor ? null : pairedDevice(req);
    // Phase 3b fix-up 5: principal is internal; preserve the whoami response.
    const identity = actor === 'ui' ? { scope: 'ui' } : (actor && { scope: actor.scope, id: actor.id, label: actor.label }) || (device && { scope: 'ui', id: device.id, label: device.label });
    res.writeHead(identity ? 200 : 401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(identity || { error: 'unauthorized' }));
  }

  // --- Phase 4b: Hermes activity route ---
  if (parsed.pathname === '/api/hermes/activity') {
    res.setHeader('Cache-Control', 'no-store');
    // A scoped bearer must never gain UI authority by accompanying a paired cookie.
    if (req.headers.authorization) {
      return peerJson(res, requestActor && requestActor !== 'ui' ? 403 : 401, { error: 'UI token required' });
    }
    if (!requireUiToken(req, res, true)) return;
    if (req.method !== 'GET') return peerJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    await buildSessionsAsync();
    return peerJson(res, 200, hermesActivity());
  }
  // --- end Phase 4b Hermes activity route ---

  // Both primary listener identity and a loopback Host are required for locality.
  // All formerly public data reads are private. Existing x-cockpit-token routes retain their guard.
  const privateReads = new Set(['/api/token', '/api/sessions', '/api/events', '/api/duplicates',
    '/api/notify', '/api/usage', '/api/models', '/api/providers/ollama/models', '/api/watchers',
    '/api/workers', '/api/new-chat-defaults', '/api/stream']);
  const privatePages = new Set(['/', '/live', '/m', '/chat', '/classic', '/index.html', '/new', '/home']);
  if (privateReads.has(parsed.pathname) || privatePages.has(parsed.pathname)) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isPeer && !isLocal(req) && !isPairedDevice(req)) {
      if (privateReads.has(parsed.pathname)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'pair this device' }));
      }
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pair this device · Cockpit</title><body style="font:17px system-ui;background:#101218;color:#eee;margin:0;padding:12vh 24px"><main style="max-width:520px;margin:auto"><img src="/falaq-logo.png" alt="Falaq" width="64"><h1>This device isn't paired</h1><p>You do this once for each Mac. This page is from ${/^[a-z][a-z0-9-]{0,15}$/.test(CONFIG.hostId || '') ? `<strong>${CONFIG.hostId}</strong>` : 'a Mac you have not paired yet'}.</p><p>At that Mac, open Cockpit at localhost:${PORT}/live and choose <strong>Pair a device</strong>. Then open the new pairing link on this device.</p><p>Pairing links expire after 10 minutes and work once.</p><p>Is this device already paired? Coming from another address can hide that. Tap the button to check again.</p><p><a id="reopen" href="" style="display:inline-block;font-weight:600;border-radius:8px;padding:14px 22px;background:#bde6d2;color:#12251c;text-decoration:none">Open this page again</a></p></main><script>
// The browser sends this device's cookie only when the page is opened from this same site. Opening the address it
// already has would just scroll to the #chat part, so the page steps off that address first.
document.getElementById('reopen').addEventListener('click', event => {
  event.preventDefault();
  const here = location.href;
  history.replaceState(null, '', '/help');
  location.replace(here);
});
</script></body></html>`);
    }
  }

  if (parsed.pathname === '/pair') {
    res.setHeader('Cache-Control', 'no-store');
    // same-origin, NOT no-referrer: under no-referrer browsers serialize a form POST's Origin as "null"
    // (Fetch spec), so the Origin check below rejected every real "Pair this browser" tap. same-origin still
    // never sends the code-bearing URL to another site.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const page = (status, content) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pair this browser · Cockpit</title><body style="font:17px system-ui;background:#101218;color:#eee;margin:0;padding:12vh 24px"><main style="max-width:520px;margin:auto"><p style="color:#aaa;letter-spacing:.12em;font-size:13px">FALAQ COCKPIT</p>${content}</main></body></html>`);
    };
    const expired = () => page(403, '<h1>Pairing link expired</h1><p>Make a new one at the Mac you are pairing with.</p>');
    if (req.method === 'GET') {
      const code = parsed.searchParams.get('code');
      if (!pairing.valid(code)) return expired();
      // Codes are generated from a fixed base32 alphabet, and only stored codes reach this template.
      return page(200, `<h1>Pair this browser</h1><p>Connect this browser to your Cockpit. Only continue if you generated this link from your Cockpit.</p><form method="post" action="/pair"><input type="hidden" name="code" value="${code}"><button type="submit" style="font:inherit;font-weight:600;border:0;border-radius:8px;padding:14px 22px;background:#bde6d2;color:#12251c;cursor:pointer">Pair this browser</button></form><p style="color:#aaa;font-size:14px;line-height:1.6">Links expire after 10 minutes and can pair one browser. Opening this page does not use the link.</p>`);
    }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    // Local pages use HTTP; the remote listener is behind Serve's HTTPS endpoint.
    // Match scheme and Host exactly; forwarded headers never establish locality.
    const expectedOrigin = `${isLocal(req) ? 'http' : 'https'}://${req.headers.host}`;
    if (req.headers.origin !== expectedOrigin ||
        String(req.headers['content-type'] || '').split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
      res.writeHead(403); return res.end('forbidden origin or form');
    }
    let body = '', bytes = 0;
    req.on('data', chunk => { bytes += chunk.length; if (bytes <= 1024) body += chunk.toString('utf8'); });
    req.on('end', () => {
      if (bytes > 1024) { res.writeHead(413); return res.end(); }
      const codes = new URLSearchParams(body).getAll('code');
      const result = codes.length === 1 ? pairing.consume(codes[0]) : null;
      if (!result) return expired();
      req.pairedActor = result.device;
      res.writeHead(302, { Location: '/', 'Set-Cookie': `ck_device=${result.secret}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=31536000` });
      res.end();
    });
    return;
  }
  if (['/api/pair/start', '/api/pair/devices', '/api/pair/revoke'].includes(parsed.pathname)) {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLocal(req)) { res.writeHead(403); return res.end('forbidden'); }
    if (!requireUiToken(req, res)) return;
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (parsed.pathname === '/api/pair/devices' && req.method === 'GET') return json(200, pairing.list());
    if (req.method !== 'POST' || parsed.pathname === '/api/pair/devices') { res.writeHead(405); return res.end(); }
    return readBody(req, (body, error) => {
      if (error || !body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'invalid JSON body' });
      if (parsed.pathname === '/api/pair/start') return json(200, pairing.start(body.label));
      const ok = pairing.revoke(body.id);
      return json(ok ? 200 : 404, { ok });
    });
  }

  if (parsed.pathname === '/api/token/rotate') {
    if (!isLocal(req)) { res.writeHead(403); return res.end('forbidden'); }
    if (!requireUiToken(req, res)) return;
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    rotateUiToken();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // CORS
  res.setHeader('Access-Control-Allow-Origin', `http://localhost:${PORT}`);

  if (parsed.pathname === '/api/stream') {
    if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); return res.end(); }
    return changeStream.handle(req, res);
  }

  if (parsed.pathname === '/api/events') {
    await buildSessionsAsync();
    const since = parseInt(parsed.searchParams.get('since')) || 0;
    const allEvents = getEvents(0);
    const newEvents = since ? allEvents.filter(e => e.timestamp > since) : allEvents;
    const stats = getWeeklyStats(allEvents);

    // Get active agents from recent events
    const activeAgents = {};
    const agentNow = Date.now();
    const liveSessionIds = new Set(buildSessions()
      .filter(s => s && dashboardState.isSessionLive(s, agentNow))
      .map(s => String(s.sessionId)));
    const agentEvents = allEvents.filter(e => e.type === 'agent_spawn').reverse();
    for (const evt of agentEvents) {
      if (!activeAgents[evt.agent] && evt.agent !== 'Unknown' && liveSessionIds.has(String(evt.sessionId)) && agentNow - Number(evt.timestamp || 0) < 30 * 60 * 1000) {
        activeAgents[evt.agent] = evt;
      }
    }

    const tasks = getTaskState(allEvents, Date.now());

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      events: newEvents.slice(-100),
      agents: activeAgents,
      tasks,
      stats: stats,
      serverTime: Date.now()
    }));
    return;
  }

  if (parsed.pathname === '/api/tasks/actions') {
    if (!requireUiToken(req, res)) return;
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    return readBody(req, body => {
      if (!assertLive(deadline)) return expired();
      try {
        const updated = appendTaskUpdates(body.taskKeys, body.status);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, updated }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  }

  if (parsed.pathname === '/api/duplicates') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(duplicateSnapshot));
  }

  if (parsed.pathname === '/api/notify') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(notifier.getStatus()));
  }

  if (parsed.pathname === '/api/duplicates/dismiss') {
    if (!requireUiToken(req, res)) return;
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    return readBody(req, body => {
      if (!assertLive(deadline)) return expired();
      const ok = duplicateDetector.dismiss(body.pairKey);
      if (ok) duplicateSnapshot = { ...duplicateSnapshot, pairs: duplicateDetector.pairs };
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? { ok: true } : { error: 'unknown duplicate pair' }));
    });
  }

  if (parsed.pathname === '/api/sessions/save-kill') {
    if (!requireUiToken(req, res)) return;
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    return readBody(req, body => {
      try {
        // Deliberately BYPASSES the 1s buildSessions cache. This route kills a real process, and the
        // re-pairing below is its ground-truth check that the banner isn't stale — a cached snapshot
        // populated by an unrelated poll a moment earlier would undermine exactly that guarantee.
        const freshSessions = buildSessionsFresh();
        // Synchronous structural re-pairing at kill time closes the stale-banner race (the
        // snapshot refreshes only every 60s). Mirrors refreshDuplicates()'s input construction.
        const killNow = Date.now();
        const freshPairs = duplicatesMod.structuralPairs(freshSessions
          .filter(session => dashboardState.isSessionLive(session, killNow))
          .map(session => duplicatesMod.enrichSession({ ...session, live: true }, killNow)));
        if (!assertLive(deadline)) return expired();
        const result = duplicatesMod.saveKillSession({
          sessionId: body.sessionId,
          pairs: duplicateSnapshot.pairs,
          freshPairs,
          sessions: freshSessions,
          stateDir: STATE_DIR,
          transcriptMod,
          chatsMod,
          now: new Date(),
        });
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        try { fs.appendFileSync(path.join(DIR, 'error.log'), new Date().toISOString() + ' save-kill: ' + (e && e.stack || e) + '\n'); } catch (e2) {}
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'save-kill failed' }));
        } else {
          try { res.end(); } catch (e2) {}
        }
      }
    });
  }

  if (parsed.pathname === '/api/token') {
    if (!/^[0-9a-f]{48}$/.test(TOKEN)) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end('UI token unavailable');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(TOKEN);
  }

  if (parsed.pathname === '/api/update' || parsed.pathname === '/api/update/apply' ||
      parsed.pathname === '/api/update/check' || parsed.pathname === '/api/update/config') {
    if (!requireUiToken(req, res)) return;
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const updateState = () => {
      let state = {};
      try { state = updater.getState() || {}; } catch (e) { state = { error: e.message }; }
      let autoEnabled = true, checkEnabled = true;
      try { const uc = readUpdateConfig(); autoEnabled = uc.auto; checkEnabled = uc.check; } catch (e) {}
      return { ...state, autoEnabled, checkEnabled };
    };
    if (parsed.pathname === '/api/update' && req.method === 'GET') {
      return json(200, updateState());
    }
    if (parsed.pathname === '/api/update/check' && req.method === 'POST') {
      try { if (!readUpdateConfig().check) return json(409, { reason: 'updates-disabled' }); } catch (e) {}
      return Promise.resolve()
        .then(() => updater.check())
        .then(() => json(200, updateState()))
        .catch(e => json(500, { ...updateState(), error: e.message }));
    }
    if (parsed.pathname === '/api/update/config' && req.method === 'POST') {
      return readBody(req, body => {
        try {
          mergeConfigSection('update', update => {
            if (typeof body.auto === 'boolean') update.auto = body.auto;
            if (typeof body.check === 'boolean') update.check = body.check;
          });
        } catch (e) {}
        json(200, updateState());
      });
    }
    if (parsed.pathname === '/api/update/apply' && req.method === 'POST') {
      // the kill switch gates applying too — a disabled updater must not act on stale state
      try { if (!readUpdateConfig().check) return json(409, { reason: 'updates-disabled' }); } catch (e) {}
      return Promise.resolve()
        .then(() => updater.applyUpdate())
        .then(result => {
          const state = result || {};
          if (state.error || state.status === 'error') return json(500, { ...state, reason: 'update-failed' });
          const reason = state.blocked || (state.status && state.status !== 'started' ? state.status : '');
          if (reason) return json(409, { ...state, reason: String(reason) });
          return json(202, state);
        })
        .catch(e => json(500, { reason: 'update-failed', error: e.message }));
    }
    res.writeHead(405); return res.end();
  }

  if (parsed.pathname === '/api/usage') {
    let cache = {};
    try {
      cache = usageMod.readCache() || {};
      const now = Date.now();
      // Decide the "This Week" tile mode here (request time = fresh `now` for the staleness/week-boundary
      // check), so the browser renders a pre-computed, unit-tested decision instead of its own logic.
      cache.weekTile = usageMod.weekTileMode(cache, now);
      cache.weekProjection = usageMod.weeklyProjection(cache, now);
      const framing = usageMod.weeklyFraming(cache, now);
      if (framing) cache.framing = framing;
      else delete cache.framing;
    } catch (e) { cache = {}; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(cache));
  }
  // Model catalog for every provider (sync read of the warm registry — never spawns a CLI here).
  // ?refresh=1 kicks a busy-guarded, 60s-throttled background refresh and returns the current catalog immediately.
  if (parsed.pathname === '/api/models') {
    if (parsed.searchParams.get('refresh') === '1') {
      try { modelsMod.requestRefresh(); } catch (e) {}
    }
    let catalog = {};
    try { catalog = modelsMod.getCatalog(); } catch (e) { catalog = {}; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(catalog));
  }
  if (parsed.pathname === '/api/providers/ollama/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return Promise.resolve(ollamaMod.listModels())
      .then(models => res.end(JSON.stringify(models)))
      .catch(() => res.end(JSON.stringify([...ollamaMod.FALLBACK_MODELS])));
  }
  if (parsed.pathname === '/api/watchers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(watchersMod.readAll()));
  }
  if (parsed.pathname === '/api/workers') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    try { return res.end(JSON.stringify({ codex: codexMod.activeTasks() })); }
    catch (e) { return res.end(JSON.stringify({ codex: [] })); }
  }
  if (parsed.pathname === '/api/new-chat-defaults') {
    let defaults = {};
    try { defaults = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'new-chat-defaults.json'), 'utf8')); } catch (e) { defaults = {}; }
    // Claude and Codex chats always open on the registry default (latest Opus / Astra), so their last-used
    // model is not served. Elsewhere a saved model that is no longer offered falls back to the default.
    try {
      if (defaults && typeof defaults === 'object' && typeof defaults.model === 'string') {
        const provider = ['claude', 'codex', 'ollama', 'agy'].includes(defaults.provider) ? defaults.provider : 'claude';
        const followsLatest = provider === 'claude' || provider === 'codex';
        const keepSaved = !followsLatest && modelsMod.isAllowedModel(provider, defaults.model);
        const model = (!keepSaved && modelsMod.defaultModel(provider)) || defaults.model;
        // Model still offered but the saved effort isn't valid for it (or the model was swapped): repair.
        if (modelsMod.isAllowedModel(provider, model)) {
          const efforts = modelsMod.effortsFor(provider, model);
          if (efforts.length && !efforts.includes(defaults.effort)) defaults.effort = modelsMod.defaultEffort(provider, model);
        }
        if (followsLatest) delete defaults.model;
        else defaults.model = model;
      }
    } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(defaults));
  }
  if (parsed.pathname === '/falaq-logo.png') {
    const p = path.join(DIR, 'falaq-icon-1024.png');
    if (fs.existsSync(p)) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(fs.readFileSync(p)); }
    res.writeHead(404); return res.end();
  }

  if (parsed.pathname.startsWith('/api/chats')) {
    const jm = parsed.pathname.match(/^\/api\/chats(?:\/(ck-[a-z0-9-]{1,40})(?:\/(screen|cursor|frame|input|keys|approve|menu-key|answers|term|transcript|messages|commands|panel|files|file|ticket|upload|wrap|resume))?)?$/);
    const ticketed = !isPeer && jm && jm[2] === 'file' && req.method === 'GET' && (isLocal(req) || isPairedDevice(req))
      && chatFilesMod.ticketValid(jm[1], parsed.searchParams);
    if (!isPeer && !ticketed && !requireUiToken(req, res, true)) return;
    if (!jm) { res.writeHead(404); return res.end(); }
    const name = jm[1], action = jm[2];
    const json = (code, obj, headers) => {
      if (isPeer && obj?.pending) obj = { ...obj, pending: projectPending(obj.pending, 'peer') };
      if (isPeer && Array.isArray(obj?.options)) obj = { ...obj, options: promptReader.projectedOptions(obj.options) };
      if (res.peerComplete) return peerJson(res, code, obj, headers);
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json', ...(headers || {}) });
      res.end(body);
    };
    // A phone tap carries the server-clock deadline it gave up at; a request that reaches us
    // later (frozen server, flaky link) must not act after the phone said it may have failed.
    if (!assertLive(deadline)) return json(409, { error: 'request expired' });
    const tapActor = () => deadline == null ? chatActionActor(requestActor) : { ...chatActionActor(requestActor), deadline };
    try {
      // Closed (archived) chats are opt-in: only /chat's history section asks for them, so /live
      // and /m keep their existing open-chats view untouched.
      if (req.method === 'GET' && !name) {
        const withClosed = parsed.searchParams.get('closed') === '1';
        return json(200, chatsMod.listChats().filter(c => withClosed || !c.closed));
      }
      if (req.method === 'POST' && !name) {
        return readBody(req, async body => {
          const r = await chatCreateOnce(req.headers['idempotency-key'], body, chatActionActor(requestActor));
          return json(r.status, r.body);
        });
      }
      if (req.method === 'POST' && name && action === 'resume') {
        // Relaunch a chat whose pane died (Mac restart) with `claude --resume`, same name/cwd/model.
        const r = await chatResumeAction(name, chatActionActor(requestActor));
        return json(r.status, r.body);
      }
      if (req.method === 'GET' && name && action === 'screen') {
        // pane is now 200 rows tall — capture the whole virtual frame so the panel can scroll it
        return chatsMod.screenAsync(name, 300).then(text => {
          // The screen a user watches is also evidence that a startup dialog was answered there.
          try { chatsMod.reconcileStartup(name, { pane: text }); } catch (_) {}
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(text);
        }, e => json(400, { error: e.message }));
      }
      if (req.method === 'GET' && name && action === 'cursor') {
        return chatsMod.cursorAsync(name).catch(() => '').then(c => {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(c);
        });
      }
      if (req.method === 'GET' && name && action === 'frame') {
        // One request + one tmux spawn per terminal repaint: { screen, cursor: "cy cx paneH" }.
        return chatsMod.frameAsync(name, 300).then(f => json(200, f), e => json(400, { error: e.message }));
      }
      if (req.method === 'GET' && name && action === 'transcript') {
        // Read-only "whole session" view. The client passes the correlated session's transcriptPath;
        // we only serve it if it's a known session transcript (whitelist) AND under ~/.claude/projects.
        const p = parsed.searchParams.get('path') || '';
        const text = (p && knownTranscriptPaths().has(p)) ? transcriptMod.readTranscript(p) : '';
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(text);
      }
      if (name && action === 'panel') {
        if (!['GET', 'POST'].includes(req.method)) return json(405, { error: 'method not allowed' });
        if (isPeer || req.headers.authorization !== undefined) return json(403, { error: 'human UI actor required' });
        if (req.method === 'GET') { const panel = openPanel(name); return json(200, { panel: panel && panelFor({ scope: 'ui' }, panel) }); }
        return readBody(req, async () => {
          try { const r = await chatPanelCloseAction(name, deadline); json(r.status, r.body); }
          catch (e) { if (!res.headersSent) json(e.expired ? 409 : 500, { error: e.expired ? 'request expired' : 'close failed' }); }
        });
      }
      if (name && action === 'commands') {
        if (req.method !== 'GET') return json(405, { error: 'method not allowed' });
        if (isPeer || req.headers.authorization !== undefined) return json(403, { error: 'human UI actor required' });
        const chat = controlledChat(name);
        if (!chat || chat.mediated || (chat.provider || 'claude') !== 'claude') return json(200, []);
        return json(200, require('./slash-commands').listCommands(chat.cwd));
      }
      if (req.method === 'GET' && name && action === 'messages') {
        const chat = controlledChat(name);
        if (chat && chat.mediated) return json(200, mediatedTurns(name));
        // Structured turns for the /chat bubble view. Same gate as /transcript: only a transcript
        // the dashboard already tracks may be read, and parseTranscript re-jails to ~/.claude/projects.
        const p = parsed.searchParams.get('path') || '';
        const turns = (p && knownTranscriptPaths().has(p)) ? transcriptMod.parseTranscript(p) : [];
        return json(200, turns);
      }
      if (req.method === 'GET' && name && ['files', 'file', 'ticket'].includes(action)) {
        const safeHeaders = { 'X-Content-Type-Options': 'nosniff' };
        const chat = controlledChat(name);
        if (chat && chat.mediated) return action === 'files' ? json(200, [], safeHeaders) : json(404, { error: 'file not found' }, safeHeaders);
        const p = parsed.searchParams.get('path') || '';
        // A chat keeps its transcript pointer after its session file is pruned; only its own transcript counts.
        const session = trackedTranscript(p) || (chat && chat.transcriptPath === p ? chat : null);
        if (!session || !transcriptMod.isAllowed(p)) return json(404, { error: 'transcript not found' }, safeHeaders);
        // No recorded cwd means no project root: never fall back to the server's own directory.
        const cwd = session.cwd || (chat && chat.cwd) || '';
        const roots = chatFilesMod.extraRoots(CONFIG);
        // A chat's uploads belong to its own transcript only: another chat's route cannot borrow them.
        const ownsTranscript = (chat && chat.transcriptPath === p) || session.chatName === name;
        const uploadsDir = ownsTranscript ? path.join(STATE_DIR, 'uploads', name) : '';
        if (action === 'files') {
          const { files, total } = await chatFilesMod.listChatFiles(p, cwd, roots, uploadsDir);
          // Only a cut list says how many there were; the count includes paths that were then omitted.
          return json(200, files, total > chatFilesMod.LIST_CAP ? { ...safeHeaders, 'X-Files-Total': String(total) } : safeHeaders);
        }
        const file = parsed.searchParams.get('file') || '';
        if (action === 'ticket') {
          const ticket = await chatFilesMod.mintTicket(name, p, cwd, roots, file, uploadsDir);
          return ticket ? json(200, { ticket }, safeHeaders) : json(404, { error: 'file not found' }, safeHeaders);
        }
        const r = await chatFilesMod.readChatFile(p, cwd, roots, file, parsed.searchParams.get('download') === '1', { uploadsDir, range: req.headers.range });
        if (r.error) return json(r.status, { error: r.error }, { ...safeHeaders, ...r.headers });
        res.writeHead(r.status, r.headers);
        if (!r.stream) return res.end(r.data);
        res.on('close', () => r.stream.destroy());
        r.stream.on('error', () => res.destroy());
        return r.stream.pipe(res);
      }
      if (req.method === 'POST' && name && action === 'input') {
        return readBody(req, async (body, bodyError) => {
          if (bodyError) return json(bodyError.message === 'request body is too large' ? 413 : 400,
            { error: bodyError.message === 'request body is too large' ? 'too long' : bodyError.message });
          const r = await chatInputAction(name, body, tapActor());
          return json(r.status, r.body);
        }, 256 * 1024); // A valid 32 KB prompt can expand sixfold when JSON-escaped.
      }
      if (req.method === 'POST' && name && action === 'wrap') {
        const r = await chatWrapAction(name, tapActor());
        return json(r.status, r.body);
      }
      if (req.method === 'POST' && name && action === 'approve') {
        return readBody(req, (body, error) => {
          if (error) return json(400, { error: error.message });
          const r = chatApproveAction(name, body, tapActor());
          return json(r.status, r.body);
        });
      }
      if (req.method === 'POST' && name && action === 'menu-key') {
        // A bearer request cannot borrow UI authority from an accompanying UI token.
        if (!isPeer && req.headers.authorization !== undefined) return json(403, { error: 'human UI actor required' });
        return readBody(req, async (body, error) => {
          try {
            if (error) return json(400, { error: error.message });
            const actor = tapActor();
            if (actor.scope === 'ui') actor.id = pairedDevice(req)?.id || null;
            const r = await chatMenuKeyAction(name, body, actor);
            return json(r.status, r.body);
          } catch (_) { if (!res.headersSent) json(500, { error: 'menu key failed' }); }
        });
      }
      if (req.method === 'POST' && name && action === 'answers') {
        if (isPeer || req.headers.authorization !== undefined) return json(403, { error: 'human UI actor required' });
        return readBody(req, async (body, error) => {
          try {
            if (error) return json(400, { error: error.message });
            const actor = tapActor();
            if (actor.scope === 'ui') actor.id = pairedDevice(req)?.id || null;
            const r = await chatAnswersAction(name, body, actor);
            res.auditClosed = actor.audited === true; // its own closing row replaces the request row
            return json(r.status, r.body);
          } catch (_) { if (!res.headersSent) json(500, { error: 'answers failed' }); }
        });
      }
      if (req.method === 'POST' && name && action === 'keys') {
        return readBody(req, body => {
          if (!assertLive(deadline)) return json(409, { error: 'request expired' });
          try {
            if (!(authScope(req) === 'ui' && body.force === true)) {
              const conflict = inputCheck(name, authScope(req), false);
              if (conflict) return json(409, conflict);
            }
            if (answeringChats.has(name)) return json(409, { error: 'answers in progress' });
            chatsMod.sendKey(name, String(body.key || '')); _pendingCache.delete(name); json(200, { ok: true });
          }
          catch (e) { json(400, { error: e.message }); }
        });
      }
      if (req.method === 'POST' && name && action === 'term') {
        return readBody(req, body => {
          if (!assertLive(deadline)) return json(409, { error: 'request expired' });
          if (answeringChats.has(name)) return json(409, { error: 'answers in progress' });
          // The deadline is checked again when this key's turn in the per-chat chain comes up.
          chatsMod.sendTermKeyAsync(name, { t: body && body.t, v: body && body.v }, { deadline }) // body may be JSON null
            .then(() => json(200, { ok: true }), e => json(e.expired ? 409 : 400, { error: e.message }));
        });
      }
      if (req.method === 'POST' && name && action === 'upload') {
        // Base64 expands a 15 MB file to roughly 20 MB. Keep the ordinary JSON
        // routes on their small limit while allowing enough room to parse and
        // explicitly reject a just-over-limit decoded upload.
        return readBody(req, (body, bodyError) => {
          if (bodyError) return json(400, { error: bodyError.message });
          try {
            const savedPath = chatsMod.saveUpload(STATE_DIR, name, body.filename, body.dataBase64);
            json(200, { path: savedPath });
          } catch (e) { json(400, { error: e.message }); }
        }, 24 * 1024 * 1024);
      }
      if (req.method === 'DELETE' && name && !action) {
        const r = chatKillAction(name, tapActor());
        return json(r.status, r.body);
      }
      if (name && ['files', 'file', 'ticket'].includes(action)) {
        return json(405, { error: 'method not allowed' }, { 'X-Content-Type-Options': 'nosniff' });
      }
      res.writeHead(405); return res.end();
    } catch (e) {
      const safeHeaders = action === 'files' || action === 'file' ? { 'X-Content-Type-Options': 'nosniff' } : undefined;
      return json(400, { error: e.message }, safeHeaders);
    }
  }

  if (parsed.pathname === '/api/autowrap') {
    if (!requireUiToken(req, res)) return;
    const json = obj => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET') return json(autowrapMod.readConfig());
    if (req.method === 'POST') {
      return readBody(req, body => {
        try {
          mergeConfigSection('autoWrap', autoWrap => {
            if (typeof body.enabled === 'boolean') autoWrap.enabled = body.enabled;
            if (typeof body.autoRestart === 'boolean') autoWrap.autoRestart = body.autoRestart;
            if (typeof body.thresholdPct === 'number' && Number.isFinite(body.thresholdPct) && body.thresholdPct > 0 && body.thresholdPct <= 1) autoWrap.thresholdPct = body.thresholdPct;
          });
        } catch (e) {}
        json(autowrapMod.readConfig());
      });
    }
    res.writeHead(405); return res.end();
  }

  if (parsed.pathname === '/api/dispatch' || parsed.pathname === '/api/dispatch/run' || parsed.pathname === '/api/dispatch/kill') {
    if (!requireUiToken(req, res)) return;
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const mergeDispatchConfig = body => mergeConfigSection('dispatch', dispatch => {
      if (typeof body.enabled === 'boolean') dispatch.enabled = body.enabled;
      if (Number.isInteger(body.concurrency) && body.concurrency > 0) dispatch.concurrency = body.concurrency;
      if (typeof body.dryRun === 'boolean') dispatch.dryRun = body.dryRun;
      if (body.caps && typeof body.caps === 'object' && !Array.isArray(body.caps)) dispatch.caps = { ...(dispatch.caps || {}), ...body.caps };
      if (typeof body.slackChannelId === 'string') dispatch.slackChannelId = body.slackChannelId;
      if (Array.isArray(body.slackTriggerUserIds)) dispatch.slackTriggerUserIds = body.slackTriggerUserIds;
    });
    if (parsed.pathname === '/api/dispatch' && req.method === 'GET') return json(200, { config: dispatchMod.readConfig(), state: dispatchMod.loadState() });
    if (parsed.pathname === '/api/dispatch' && req.method === 'POST') return readBody(req, body => {
      try { mergeDispatchConfig(body); } catch (e) {}
      json(200, { config: dispatchMod.readConfig(), state: dispatchMod.loadState() });
    });
    if (parsed.pathname === '/api/dispatch/run' && req.method === 'POST') return readBody(req, body => {
      if (!Array.isArray(body.tasks)) return json(400, { error: 'tasks must be an array' });
      try {
        const file = dispatchMod._queueFile();
        fs.writeFileSync(file + '.tmp', JSON.stringify({ tasks: body.tasks }, null, 2));
        fs.renameSync(file + '.tmp', file);
        dispatchMod.tick(buildSessions(), undefined, Date.now()).catch(() => {});
        return json(200, { ok: true });
      } catch (e) { return json(400, { error: e.message }); }
    });
    if (parsed.pathname === '/api/dispatch/kill' && req.method === 'POST') return readBody(req, () => {
      try {
        mergeDispatchConfig({ enabled: false });
        const state = dispatchMod.loadState();
        for (const run of Object.values(state.runs || {})) {
          if (run && (run.phase === 'running' || run.phase === 'spawning') && run.chatName) chatsMod.killChat(run.chatName);
        }
      } catch (e) {}
      json(200, { config: dispatchMod.readConfig(), state: dispatchMod.loadState() });
    });
    res.writeHead(405); return res.end();
  }

  if (parsed.pathname === '/api/sessions') {
    const sessions = (await buildSessionsAsync()).map(session => {
      if (!isPeer || !session.pending) return session;
      const pending = session.pending;
      return { ...session, pending: projectPending(pending, 'peer') };
    });
    if (!isPeer) return sendRevalidated(req, res, JSON.stringify(sessions));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(sessions));
  }

  if (parsed.pathname === '/live') {
    const liveFile = path.join(DIR, 'live.html');
    try {
      const html = fs.readFileSync(liveFile);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (e) {
      res.writeHead(404);
      return res.end('live.html not installed');
    }
  }

  if (parsed.pathname === '/m') {
    const mobileFile = path.join(DIR, 'mobile.html');
    try {
      const page = mobilePage(fs.readFileSync(mobileFile));
      const headers = { 'Content-Type': 'text/html', 'Cache-Control': 'private, no-cache', ETag: page.etag, Vary: 'Accept-Encoding' };
      if (etagMatches(req, page.etag)) { res.writeHead(304, headers); return res.end(); }
      const gzip = acceptsGzip(req) && await page.gzip;
      res.writeHead(200, gzip ? { ...headers, 'Content-Encoding': 'gzip' } : headers);
      return res.end(gzip || page.html);
    } catch (e) {
      res.writeHead(404);
      return res.end('mobile.html not installed');
    }
  }

  if (parsed.pathname === '/chat') {
    const chatFile = path.join(DIR, 'chat.html');
    try {
      const html = fs.readFileSync(chatFile);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (e) {
      res.writeHead(404);
      return res.end('chat.html not installed');
    }
  }

  // The one-page Cockpit's first address. The browser carries its #/chats/... part over to /.
  if (parsed.pathname === '/new') {
    res.writeHead(302, { Location: '/' });
    return res.end();
  }

  if (parsed.pathname === '/') {
    try {
      const html = fs.readFileSync(path.join(DIR, 'new.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (e) {
      res.writeHead(404);
      return res.end('new.html not installed');
    }
  }

  const sharedAsset = SHARED_ASSETS[parsed.pathname];
  if (sharedAsset) {
    try {
      const body = fs.readFileSync(path.join(DIR, sharedAsset[0]));
      res.writeHead(200, { 'Content-Type': sharedAsset[1] + '; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(body);
    } catch (e) {
      res.writeHead(404);
      return res.end(sharedAsset[0] + ' not installed');
    }
  }

  if (parsed.pathname === '/logo.svg') {
    try {
      const svg = fs.readFileSync(path.join(DIR, 'logo.svg'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(svg);
    } catch (e) {
      res.writeHead(404);
      res.end('Logo not found');
    }
    return;
  }

  if (parsed.pathname === '/home') {
    try {
      const html = fs.readFileSync(HOME_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500);
      res.end('Home page not found. Run the installer first.');
    }
    return;
  }

  if (parsed.pathname === '/help') {
    try {
      const html = fs.readFileSync(HELP_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(404);
      res.end('help.html not installed');
    }
    return;
  }

  if (parsed.pathname === '/classic' || parsed.pathname === '/index.html') {
    try {
      const html = fs.readFileSync(INDEX_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500);
      res.end('Dashboard not found. Run the installer first.');
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
};
const server = http.createServer(requestHandler);
let remoteServer;

// A losing racer exits 0 when a healthy Cockpit owns the port, so launchd SuccessfulExit:false
// does not respawn it every 10 seconds. Unknown listeners still fail. The probe uses the existing
// X-Cockpit-Pid identity header; /api/whoami correctly returns 401 without credentials.
function exitAfterBindLoss() {
  let done = false;
  let probe;
  const finish = code => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    if (probe) probe.destroy();
    process.exit(code);
  };
  const deadline = setTimeout(() => finish(1), 5000);
  probe = http.get({ hostname: '127.0.0.1', port: PORT, path: '/api/whoami', agent: false }, res => {
    const pid = res.headers['x-cockpit-pid'];
    const healthy = (res.statusCode === 200 || res.statusCode === 401) &&
      typeof pid === 'string' && /^[1-9][0-9]*$/.test(pid) && pid !== String(process.pid);
    res.resume();
    finish(healthy ? 0 : 1);
  });
  probe.on('error', () => finish(1));
}

// Listen failures must not unlink the winner's PID file: only the listen callback claims it.
server.on('error', (e) => {
  try { fs.appendFileSync(path.join(DIR, 'error.log'), new Date().toISOString() + ' listen ' + ((e && (e.code || e.stack)) || e) + '\n'); } catch (_) {}
  // Exit only on a listen-phase failure (EADDRINUSE etc.): a server that never bound must die so it
  // can't linger. A post-listen error (server.listening === true) is logged but must NOT kill the
  // healthy winner or leave a stale pid — same "keep serving" stance as the uncaughtException guard.
  if (!server.listening) {
    if (e && e.code === 'EADDRINUSE') exitAfterBindLoss();
    else process.exit(1);
  }
});
server.listen(PORT, '127.0.0.1', () => {
  // Load every persistent peer snapshot under its lock before transport, timers,
  // or the event loop can dispatch peer mutations. A bind loser never reaches this.
  try { initializeConfig(); scopedTokens.initialize(); peerIdempotency.initialize(); approvals.initialize(); statusIdKey = statusSummary.loadStatusIdKey(STATE_DIR); peers.start(); }
  catch (error) { console.error('Peer state initialization failed:', error.message); process.exit(1); return; }
  initializeUiToken();
  // Only the process that wins the bind reaches here — so it alone owns the pid file. This keeps the
  // invariant `server.pid == the process actually listening on :PORT` true even under a deploy race.
  try { fs.writeFileSync(PID_FILE, String(process.pid)); ownsPidFile = true; } catch (_) {}
  if (REMOTE_PORT) {
    remoteServer = http.createServer(requestHandler);
    remoteServer.on('error', error => {
      const message = `REMOTE LISTENER FAILED on 127.0.0.1:${REMOTE_PORT}: ${error.code || error.message}; local listener remains available on ${PORT}`;
      console.error(message);
      try { fs.appendFileSync(path.join(DIR, 'error.log'), new Date().toISOString() + ' ' + message + '\n'); } catch (_) {}
    });
    remoteServer.listen(REMOTE_PORT, '127.0.0.1');
  }
  startBackgroundWork();
});

// Shared source construction keeps production and gated E2E observation aligned.
function phase5bCreateSources() {
  return new EventSources({ stateDir: STATE_DIR, approvals, events: hermesEvents, pairHost: CONFIG.pairHost,
    peers: CONFIG.hostId === 'mini' ? peers : undefined, hideOperatorPrompts: phase5bHideOperatorPrompts,
    hermesActorIds: () => {
      try { return scopedTokens.snapshot().filter(row => row.scope === 'hermes').map(row => row.id); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    }, log: phase5bError, ...phase5bTestOptions });
}

// Only the primary bind winner may initialize state, recover chats, run external work,
// or schedule recurring mutations. A bind loser never gets an opportunity to touch them.
function startBackgroundWork() {
  try {
  telegramService = require('./telegram-service').createTelegramService({ config: CONFIG, stateDir: STATE_DIR, approvals,
    getChatPending: approverPendingView, decide: decideApprovalAction, approveChat: chatApproveAction,
    listChats: () => {
      peers.touch();
      return [...buildSessionsFresh({ lightweight: true }), ...peers.fleet().chats.filter(row => row.host && row.host !== CONFIG.hostId)];
    },
    listPeers: () => peers.list(),
    listRemoteApprovals: () => hermesLedger.accounting().filter(row => row.host !== CONFIG.hostId && row.approvalId && !row.chat && ['pending', 'approving'].includes(row.status))
      .map(row => ({ host: row.host, kind: 'approval', approvalId: row.approvalId })),
    audit: row => auditLog.append(row),
    logger: code => { try { fs.appendFileSync(path.join(STATE_DIR, 'error.log'), new Date().toISOString() + ' ' + code + '\n'); } catch (_) {} },
  });
  telegramService.start();
  } catch (_) {
    telegramService = null;
    try { fs.appendFileSync(path.join(STATE_DIR, 'error.log'), new Date().toISOString() + ' [telegram-approvals] startup_failed\n'); } catch (_) {}
  }
  activityCheck = alwaysOn ? null : setInterval(() => {
    if (Date.now() - lastActivity > TIMEOUT && !sessionsDirActive()) {
      cleanup();
      process.exit(0);
    }
  }, IDLE_CHECK_MS);

  // A restart kills every in-memory settle loop: records still carrying pendingPrompt will never be
  // typed — flag them undelivered now so the badge, /wrap and dispatch reflect reality.
  try { chatsMod.reconcilePendingPrompts(); } catch (e) {}

  // --- Hermes local event observation (Phase 5a) ---
  // The bind winner alone owns the log. Observe the same durable session files
  // written by session-hook, without adding network delivery or scoped routes.
  // A one-second sweep also flushes quiet-hour/rate digests with no UI connected.
  // Append-only completion files preserve short turns and tolerate stale state writes.
  let eventRetryAt = 0, eventRetryDelay = 500;
  const eventErrorCodes = new Set();
  const eventPromptCache = new Map();
  let observingEvents = false;
  async function observeHermesEvents() {
    if (observingEvents || Date.now() < eventRetryAt) return;
    observingEvents = true;
    try {
      if (!hermesEvents) {
        if (!phase5bHostValid()) return;
        hermesEvents = new HermesEvents({ stateDir: STATE_DIR, host: CONFIG.hostId, config: CONFIG,
          onSourceEvent: event => telegramService?.handleEvent(event),
          hideOperatorPrompts: phase5bHideOperatorPrompts, peerOrigins: phase5bPeerOrigins,
          ...(phase5bTestOptions.now ? { now: phase5bTestOptions.now } : {}) });
      }
      // Preinitialize only for E2E overrides; production retains the original
      // lazy sweep construction. Keep this seam outside the shared 4b adapters.
      if (!phase5bSources && Object.keys(phase5bTestOptions).length) {
        phase5bSources = phase5bCreateSources();
      }
      const sessionsDir = path.join(STATE_DIR, 'sessions');
      let names = [];
      try { names = fs.readdirSync(sessionsDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const sessions = [], captures = [];
      const sessionIds = new Set(names.map(name => name.match(/^([A-Za-z0-9_-]{1,100})(?:\.json$|\.completions\.jsonl(?:$|\.retired-))/)?.[1]).filter(Boolean));
      for (const sessionId of sessionIds) {
        let session;
        try { session = readSessionFile(path.join(sessionsDir, sessionId + '.json')); }
        catch (_) { session = { sessionId, completionLog: true }; }
        if (!session || !session.sessionId) continue;
        const title = purposeTitles.get(session.sessionId);
        if (title) session.purposeTitle = title.title;
        if (session.state === 'needs_you' && session.needsYou?.notification_type !== 'idle_prompt' && /^ck-/.test(session.chatName || '')) {
          try {
            const key = JSON.stringify(bindingContext(session.chatName));
            const cached = eventPromptCache.get(session.sessionId);
            if (!cached || cached.key !== key || (!cached.pending?.promptId && Date.now() - cached.at >= 2000)) {
              captures.push({ session, entry: { key, at: Date.now(), pending: null } });
            } else attachEventPrompt(session, cached);
          } catch (_) { eventPromptCache.delete(session.sessionId); }
        }
        if (session.transcriptPath) session.completionOutput = completedAt => {
          const turns = transcriptMod.parseTranscript(session.transcriptPath);
          const last = [...turns].reverse().find(turn => turn.role === 'claude' && (!turn.ts || Date.parse(turn.ts) <= completedAt));
          return last ? last.blocks.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 1500) : '';
        };
        if (session.finishedPromptCount > 0 && typeof session.lastAssistant !== 'string' && session.transcriptPath) {
          // Only read output if observe discovers a new completion. Re-reading all
          // historical transcripts each second would thrash the bounded parser cache.
          Object.defineProperty(session, 'lastAssistant', { get() {
            const turns = transcriptMod.parseTranscript(session.transcriptPath);
            const last = [...turns].reverse().find(turn => turn.role === 'claude' &&
              (!session.finishedAt || !turn.ts || Date.parse(turn.ts) <= session.finishedAt));
            return last ? last.blocks.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 1500) : '';
          } });
        }
        sessions.push(session);
      }
      // Handled where each capture is created: a rejection must not go unhandled across the awaits below.
      const capturing = new Map(), FAILED_CAPTURE = {};
      for (const { session } of captures) {
        // Session files sharing a chat bind to the same latest session: capture it once, each
        // capture starting on its own turn because its binding reads and spawn are synchronous.
        if (capturing.has(session.chatName) || !chatsMod.liveSessionNames()?.has(session.chatName)) continue;
        await nextTurn();
        capturing.set(session.chatName, pendingCaptureAsync(session.chatName, { fresh: true, scope: 'hermes' }).catch(() => FAILED_CAPTURE));
      }
      const results = await Promise.all(captures.map(async ({ session, entry }) => {
        try {
          if (!capturing.has(session.chatName)) return { gen: null };
          const result = await capturing.get(session.chatName);
          if (result === FAILED_CAPTURE) throw new Error('capture failed');
          // A capture read under a newer binding than entry.key is a retry marker, not this key's prompt.
          entry.pending = result.binding === '[' + entry.key + ',"hermes"]' ? result.val : null;
          return { gen: result.gen };
        } catch (_) { return { failed: true }; }
      }));
      // Checked once every capture has landed, right before observing: a chat answered while any
      // capture was pending must not be announced.
      captures.forEach(({ session, entry }, i) => {
        if (results[i].failed) return eventPromptCache.delete(session.sessionId);
        if (results[i].gen !== null && _pendingCache.invalidatedSince?.(session.chatName, results[i].gen)) entry.pending = null;
        // Empty or unbound redraws are retry markers, never an episode-long binding.
        if (!entry.pending?.options?.length || !entry.pending.promptId || entry.pending.evidenceStable === false) entry.pending = null;
        eventPromptCache.set(session.sessionId, entry);
        attachEventPrompt(session, entry);
      });
      let chats;
      try { chats = chatsMod.loadChatsStrict(); } catch (_) { return; } // Unbindable tick; retry next sweep.
      sessions.push(...buildSessionsFresh({ lightweight: true }).filter(s => s.provider === 'codex' && s.chatName));
      hermesEvents.observe(sessions, chats);
      hermesEvents.flush();
      eventRetryDelay = 500;
      eventErrorCodes.clear();
      for (const [id, cached] of eventPromptCache) if (Date.now() - cached.at > 48 * 3600000) eventPromptCache.delete(id);
    } catch (error) {
      // Do not include session-derived text in operational errors.
      const code = error.code || error.name;
      if (!eventErrorCodes.has(code)) {
        eventErrorCodes.add(code);
        console.error('Hermes event observation failed:', code);
      }
      eventRetryAt = Date.now() + (eventRetryDelay = Math.min(eventRetryDelay * 2, 60000));
    } finally { observingEvents = false; }
  }
  function attachEventPrompt(session, cached) {
    if (cached.pending?.options?.length && cached.pending.approvalScope?.[0] === session.sessionId) session.pending = cached.pending;
  }
  observeHermesEvents();
  setInterval(observeHermesEvents, 1000).unref();
  setInterval(settlePrompts, SETTLE_LOOK_MS).unref();
  // --- End Hermes local event observation ---

  // --- Phase 5b sweep ---
  phase5bSweep();
  setInterval(phase5bSweep, 1000).unref();
  setInterval(() => { try { phase5bPush(true); } catch (_) { phase5bError('EVENTS_PUSH_FAILED'); } }, 60000).unref();
  // --- End Phase 5b sweep ---

  try { usageMod.refreshPreserving(); } catch (e) {}
  setInterval(() => { try { usageMod.refreshPreserving(); } catch (e) {} }, 60000).unref();
  // Model registry: immediate + interval background refresh (no-op when CK_MODELS_DISABLE_REFRESH=1, as in tests).
  try { modelsMod.start(); } catch (e) {}
  refreshOllamaSessions();
  setInterval(refreshOllamaSessions, 2500).unref();
  // Polls never wait for tmux, so take the first liveness sample now rather than on the first poll.
  chatsMod.refreshLiveSessions();
  setInterval(async () => {
    let sessions;
    try { sessions = await buildSessionsAsync(); } catch (_) { return; }
    try { autowrapMod.tick(sessions, { ...autowrapMod.realDeps(), sendInput: (name, text) => sendWrap(name, text) }, Date.now(), async (chat, opts) => {
      try { return await hermesActions.restart(chat, opts); }
      catch (error) {
        auditLog.appendTool({ actorId: chat.createdBy.id, tool: 'cockpit_auto_restart', status: 'error', chat: chat.name,
          reason: (error.chat ? 'Auto-restart started, first prompt not delivered: ' : 'Auto-restart refused: ') + error.message });
        throw error;
      }
    }); } catch (e) {}
    notifier.tick(sessions.concat(notifyMod.approvalSessions(approvals.list()))).catch(() => {});
  }, 30000).unref();
  setInterval(() => { buildSessionsAsync().then(sessions => dispatchMod.tick(sessions, undefined, Date.now())).catch(() => {}); }, 60000).unref();

  // Updating is deliberately best-effort: git/network/deploy failures are recorded by Updater and
  // must never interrupt the cockpit. Config is re-read for every run so the kill switch takes effect
  // without requiring a restart.
  async function runUpdateCheck() {
    try {
      const config = readUpdateConfig();
      if (!config.check) return;
      const state = await updater.check();
      if (config.auto && state && state.behind > 0 && !state.dirty && !state.aheadOrDiverged && !state.blocked && !state.error) {
        await updater.applyUpdate();
      }
    } catch (e) {}
  }
  setTimeout(runUpdateCheck, 60 * 1000).unref();
  setInterval(runUpdateCheck, 6 * 60 * 60 * 1000).unref();

  let purposeRefreshRunning = false;
  function refreshPurposeTitles() {
    if (purposeRefreshRunning) return;
    purposeRefreshRunning = true;
    buildSessionsAsync().then(sessions => purposeTitles.refresh(sessions, Date.now())).catch(() => {}).finally(() => { purposeRefreshRunning = false; });
  }
  setTimeout(refreshPurposeTitles, 250).unref();
  setInterval(refreshPurposeTitles, 60000).unref();

  let duplicateRefreshRunning = false;
  // git metadata is fetched asynchronously first and each session is enriched in its own
  // event-loop turn: a sweep of every live transcript in one tick stalled the server.
  async function refreshDuplicates() {
    if (duplicateRefreshRunning) return;
    duplicateRefreshRunning = true;
    try {
      const now = Date.now();
      const live = (await buildSessionsAsync()).filter(session => dashboardState.isSessionLive(session, now));
      await Promise.all([...new Set(live.map(session => session.cwd))].map(cwd => duplicatesMod.gitMetadataAsync(cwd)));
      const sessions = [];
      for (const session of live) {
        await new Promise(resolve => setImmediate(resolve));
        sessions.push(duplicatesMod.enrichSession({ ...session, live: true }, now));
      }
      duplicateSnapshot = { updatedAt: Date.now(), pairs: await duplicateDetector.refresh(sessions, now) };
    } catch (_) {} finally { duplicateRefreshRunning = false; }
  }
  setTimeout(refreshDuplicates, 500).unref();
  setInterval(refreshDuplicates, 60000).unref();

  function pollDispatchTrigger() {
    try {
      const config = dispatchMod.readConfig();
      if (!config.enabled || !config.slackChannelId) return;
      dispatchTrigger.pollTrigger({ config }, () => {});
    } catch (e) {}
  }
  setInterval(pollDispatchTrigger, 45000).unref();

  // Flush any watcher notifications that were gated (no webhook configured yet) —
  // once a webhook shows up, deliver the pending message and clear the flag.
  // Defensive: never throw, never block the event loop (sync reads of small state files only).
  function flushPendingNotifies() {
    try {
      const wdir = path.join(STATE_DIR, 'watchers');
      let hasWebhook = false;
      try {
        const whFile = process.env.CK_WEBHOOK_FILE || path.join(STATE_DIR, '.slack-webhook');
        hasWebhook = !!fs.readFileSync(whFile, 'utf8').trim();
      } catch (e) { hasWebhook = false; }
      if (!hasWebhook) return;
      let files = [];
      try { files = fs.readdirSync(wdir).filter(f => f.endsWith('.json')); } catch (e) { return; }
      for (const f of files) {
        try {
          const p = path.join(wdir, f);
          const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (!rec.pendingNotify) continue;
          const text = rec.pendingNotify;
          delete rec.pendingNotify;
          watchersMod.notify(text, () => {});
          fs.writeFileSync(p, JSON.stringify(rec, null, 2));
        } catch (e) {}
      }
    } catch (e) {}
  }

  function runWatchers() {
    try {
      watchersMod.runAll(buildChecks(), () => { try { flushPendingNotifies(); } catch (e) {} });
    } catch (e) {}
  }
  runWatchers();
  setInterval(runWatchers, 10 * 60 * 1000).unref();

  // morning brief: once/day, only when the local hour is >= 9 and not already sent today
  function maybeBrief() {
    try {
      const stamp = path.join(STATE_DIR, 'brief-sent.json');
      // Local date and local hour: a UTC date would send twice or skip a day east or west of UTC.
      const now = new Date(), pad = n => String(n).padStart(2, '0');
      const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      let sent = ''; try { sent = JSON.parse(fs.readFileSync(stamp, 'utf8')).date; } catch (e) {}
      if (sent === today) return;
      if (now.getHours() < 9) return;
      const ws = watchersMod.readAll();
      // red/error PLUS stale — a stale watcher is holding a value its latest check couldn't confirm
      // (e.g. an expired gmailx token silently sitting on an old hash). Surface it once a day so a
      // silently-broken watcher reaches Slack instead of only the UI border.
      const attn = ws.filter(w => w.state === 'red' || w.state === 'error' || w.stale);
      const label = w => w.name + (w.stale && w.state !== 'error' && w.state !== 'red' ? ' (stale)' : '');
      const dispatchState = dispatchMod.loadState();
      const dispatchLine = dispatchMod.dispatchBriefLine(dispatchState);
      const text = `☀️ *Morning brief* — ${today}\n${ws.length} watchers · ${attn.length} need attention${attn.length ? ': ' + attn.map(label).join(', ') : ''}.${dispatchLine ? '\n' + dispatchLine : ''}`;
      watchersMod.notify(text, () => {});
      if (dispatchLine && Object.values(dispatchState.runs || {}).some(r => r && ['done', 'stuck', 'failed'].includes(r.phase))) dispatchTrigger.spawnBridge('report');
      fs.writeFileSync(stamp, JSON.stringify({ date: today }));
    } catch (e) {}
  }
  maybeBrief();
  setInterval(maybeBrief, 30 * 60 * 1000).unref();
}
