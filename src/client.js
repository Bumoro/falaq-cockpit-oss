// Shared, dependency-free client for the Cockpit HTTP API (Node >= 20).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');

class CockpitError extends Error {
  constructor(code, message, status = null) { super(message); this.name = 'CockpitError'; this.code = code; this.status = status; }
}
class ApprovalError extends CockpitError {
  constructor(message, options = []) {
    super('conflict', `${message}. Options: ${options.length ? options.map(o => `${o.key}: ${o.label}`).join('; ') : '(none)'}`);
    this.name = 'ApprovalError'; this.options = options;
  }
}
function validUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { throw new CockpitError('bad_request', 'Invalid host URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new CockpitError('bad_request', 'Host URL must be HTTP(S) without credentials');
  return url;
}
function isLoopback(value) { return ['localhost', '127.0.0.1', '[::1]'].includes(validUrl(value).hostname.toLowerCase()); }
function expandHome(file, home = os.homedir()) { return file.startsWith('~/') ? path.join(home, file.slice(2)) : file; }
function loadConfig({ env = process.env, home = os.homedir() } = {}) {
  const file = env.CK_CONFIG || path.join(home, '.config/ck/hosts.json');
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return { default: 'local', hosts: { local: { url: 'http://127.0.0.1:3847' } } };
    throw new CockpitError('bad_request', 'Cannot read hosts configuration');
  }
  if (!config || typeof config.default !== 'string' || !config.hosts || Array.isArray(config.hosts) || typeof config.hosts !== 'object') throw new CockpitError('bad_request', 'Invalid hosts configuration');
  for (const host of Object.values(config.hosts)) {
    if (!host || typeof host.url !== 'string' || (host.tokenFile !== undefined && typeof host.tokenFile !== 'string')) throw new CockpitError('bad_request', 'Invalid host configuration');
    validUrl(host.url);
  }
  return config;
}
function resolveHost(name, { config = loadConfig(), env = process.env } = {}) {
  const selected = name || env.CK_HOST || config.default;
  if (config.hosts[selected]) return { ...config.hosts[selected], name: selected };
  if (/^https?:\/\//.test(selected)) { validUrl(selected); return { name: selected, url: selected }; }
  throw new CockpitError('bad_request', `Unknown host: ${selected}`);
}
async function request(baseUrl, token, route, { method = 'GET', body, timeoutMs = 15000, text = false, onResponse, bearer, headers: extraHeaders = {}, rawStatus = false, fetchImpl = fetch } = {}) {
  const headers = bearer ? { Authorization: `Bearer ${bearer}` } : token ? { 'x-cockpit-token': token } : {};
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (key.toLowerCase() === 'idempotency-key') headers['Idempotency-Key'] = value;
    if (key.toLowerCase() === 'x-cockpit-first-attempt-at') headers['X-Cockpit-First-Attempt-At'] = value;
    if (key.toLowerCase() === 'x-ck-deadline-target') headers['X-Ck-Deadline-Target'] = value;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response, content;
  const signal = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)));
  try {
    response = await fetchImpl(new URL(route, baseUrl), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, redirect: 'error' });
    content = await response.text();
  } catch (_) {
    const error = new CockpitError('offline', 'Cockpit is unreachable or the request timed out');
    if (signal.aborted) error.timeout = true;
    throw error;
  }
  if (onResponse) onResponse(response);
  let data;
  try { data = JSON.parse(content); } catch (_) {}
  if (rawStatus) return { status: response.status, headers: Object.fromEntries(response.headers), body: data === undefined ? content : data };
  if (!response.ok) {
    let message = `Cockpit returned HTTP ${response.status}`;
    try { const data = JSON.parse(content); if (typeof data.error === 'string') message = data.error; if (data.detail) message += '; ' + data.detail; } catch (_) {}
    if (bearer) message = message.split(bearer).join('[redacted]');
    const code = response.status === 503 && typeof data?.host === 'string' ? 'offline' : response.status === 401 || response.status === 403 ? 'auth' : response.status === 404 ? 'not_found' : response.status === 409 ? 'conflict' : response.status >= 500 ? 'server' : 'bad_request';
    throw new CockpitError(code, message, response.status);
  }
  if (text) return content;
  try { return JSON.parse(content); } catch (_) { throw new CockpitError('server', 'Cockpit returned invalid JSON', response.status); }
}
async function resolveToken(host, { token, env = process.env, home = os.homedir(), timeoutMs = 15000, config } = {}) {
  if (typeof host === 'string') host = /^https?:\/\//.test(host) ? { url: host } : resolveHost(host, { config: config || loadConfig({ env, home }), env });
  if (!host || !host.url) throw new CockpitError('bad_request', 'Missing host URL');
  validUrl(host.url);
  if (token) return token;
  if (env.CK_TOKEN && (isLoopback(host.url) || (env.CK_TOKEN_HOST && env.CK_TOKEN_HOST === (host.name || host.url)))) return env.CK_TOKEN;
  async function readToken(file) {
    try { return (await fs.promises.readFile(expandHome(file, home), 'utf8')).trim(); }
    catch (e) { if (e.code === 'ENOENT') return ''; throw new CockpitError('auth', 'Cannot read token file'); }
  }
  if (host.tokenFile) { const value = await readToken(host.tokenFile); if (value) return value; }
  if (isLoopback(host.url)) {
    const value = await readToken(path.join(env.COCKPIT_DIR || path.join(home, '.claude/agent-dashboard'), '.token'));
    if (value) return value;
    const discovered = (await request(host.url, null, '/api/token', { text: true, timeoutMs })).trim();
    if (discovered) return discovered;
  }
  throw new CockpitError('auth', 'No Cockpit token available for this host; configure tokenFile, provide an explicit token, or set CK_TOKEN_HOST to the selected host name');
}
function timestamp(value) { return typeof value === 'number' ? value : Date.parse(value) || 0; }
function newestSession(sessions, name) {
  return sessions.filter(s => s.chatName === name).sort((a, b) => timestamp(b.lastActivityAt || b.startedAt) - timestamp(a.lastActivityAt || a.startedAt))[0] || null;
}
function mergeChat(record, session) { return { ...record, ...(session || {}), name: record.name, session }; }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function createClient({ baseUrl = 'http://127.0.0.1:3847', token, bearer, peer, timeoutMs = peer ? 35000 : 15000 } = {}) {
  validUrl(baseUrl);
  if (peer !== undefined && !/^[a-z][a-z0-9-]{0,15}$/.test(peer)) throw new CockpitError('bad_request', 'Invalid peer alias');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new CockpitError('bad_request', 'timeoutMs must be positive');
  const get = (route, opts) => request(baseUrl, token, peer && /^\/api\/(sessions|chats|approvals)(?:[/?]|$)/.test(route) ? route.replace('/api/', `/api/peers/${peer}/`) : route, { timeoutMs, bearer, ...opts });
  const chatPath = name => {
    if (!/^ck-[a-z0-9-]{1,40}$/.test(name)) throw new CockpitError('bad_request', 'Invalid chat name');
    return `/api/chats/${name}`;
  };
  const keyHeaders = idempotencyKey => idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey };
  const post = (name, action, body = {}, idempotencyKey) => get(`${chatPath(name)}/${action}`, { method: 'POST', body, headers: keyHeaders(idempotencyKey) });
  const client = {
    sessions: () => get('/api/sessions'),
    chats: ({ closed = false } = {}) => get(`/api/chats${closed ? '?closed=1' : ''}`),
    async chat(name) {
      chatPath(name);
      const [records, sessions] = await Promise.all([client.chats({ closed: true }), client.sessions()]);
      const record = records.find(c => c.name === name);
      if (!record) throw new CockpitError('not_found', `Chat not found: ${name}`, 404);
      return mergeChat(record, newestSession(sessions, name));
    },
    create: (opts = {}, { idempotencyKey = opts.idempotencyKey } = {}) => { const { idempotencyKey: ignored, ...body } = opts; return get('/api/chats', { method: 'POST', body, headers: keyHeaders(idempotencyKey) }); },
    inputReady: (name, { timeoutMs: limit = timeoutMs } = {}) => get(`${chatPath(name)}/input`, { method: 'POST', body: { checkOnly: true, mode: 'paste' }, timeoutMs: limit }),
    say: (name, text, { paste = false, forceAppend = false, queue = false, idempotencyKey } = {}) => post(name, 'input', { text, ...(paste || forceAppend ? { mode: 'paste' } : {}), ...(forceAppend ? { forceAppend: true } : {}), ...(queue ? { queue: true } : {}) }, idempotencyKey),
    async screen(name, { lines } = {}) {
      if (lines !== undefined && (!Number.isInteger(lines) || lines < 0)) throw new CockpitError('bad_request', 'lines must be a nonnegative integer');
      const text = stripVTControlCharacters(await get(`${chatPath(name)}/screen`, { text: true }));
      return lines === undefined ? text : lines === 0 ? '' : text.trimEnd().split('\n').slice(-lines).join('\n');
    },
    async messages(name, { last } = {}) {
      if (last !== undefined && (!Number.isInteger(last) || last < 0)) throw new CockpitError('bad_request', 'last must be a nonnegative integer');
      const chat = await client.chat(name);
      const turns = await get(`${chatPath(name)}/messages?path=${encodeURIComponent(chat.transcriptPath || '')}`);
      return last === undefined ? turns : last === 0 ? [] : turns.slice(-last);
    },
    keys: (name, key) => post(name, 'keys', { key }),
    async approve(name, choice, { promptId, idempotencyKey } = {}) {
      chatPath(name);
      if (promptId !== undefined) return post(name, 'approve', { choice: String(choice ?? ''), promptId }, idempotencyKey);
      const session = newestSession(await client.sessions(), name);
      const options = Array.isArray(session?.pending?.options) ? session.pending.options : [];
      if (session?.answered && (session.state !== 'needs_you' || !options.length)) return post(name, 'approve', { choice: String(choice ?? ''), promptId: session.answered.promptId }, idempotencyKey);
      if (session?.state !== 'needs_you' || !options.length) throw new ApprovalError('Chat has no actionable approval', options);
      if (typeof session.pending.promptId !== 'string' || !session.pending.promptId) throw new ApprovalError('Prompt not bindable; open the chat to answer this one', options);
      const selected = String(choice ?? '');
      const exact = options.filter(o => String(o.key) === selected);
      const labels = options.filter(o => String(o.label).toLowerCase() === selected.toLowerCase());
      const matches = exact.length ? exact : labels.length ? labels : selected ? options.filter(o => String(o.label).toLowerCase().startsWith(selected.toLowerCase())) : [];
      if (matches.length !== 1) throw new ApprovalError('Choice must match one option key, exact label, or unique label prefix', options);
      return post(name, 'approve', { choice: String(matches[0].key), promptId: session.pending.promptId }, idempotencyKey);
    },
    wrap: name => post(name, 'wrap'),
    resume: name => post(name, 'resume'),
    kill: name => get(chatPath(name), { method: 'DELETE' }),
    async wait(name, { until = ['idle', 'needs_you', 'ended'], timeoutMs: waitTimeout = 30 * 60 * 1000, pollMs = 2000, startupGraceMs = 120000 } = {}) {
      chatPath(name);
      if (!Array.isArray(until) || !until.length || until.some(s => !['running', 'idle', 'needs_you', 'ended'].includes(s)) || !Number.isFinite(waitTimeout) || waitTimeout <= 0 || !Number.isFinite(pollMs) || pollMs <= 0 || !Number.isFinite(startupGraceMs) || startupGraceMs < 0) throw new CockpitError('bad_request', 'Invalid wait options');
      const started = Date.now();
      let sawRunning = false, delay = pollMs, baseline = null, firstPoll = true, missingSince = null, deadPolls = 0;
      const timedOut = () => new CockpitError('conflict', `Timed out waiting for ${name}`);
      while (Date.now() - started < waitTimeout) {
        let rows;
        try {
          rows = await get('/api/sessions');
          if (!newestSession(rows, name)) {
            deadPolls = 0;
            const records = await get('/api/chats?closed=1');
            const record = records.find(c => c.name === name);
            missingSince ??= Date.now();
            if (Date.now() - started >= waitTimeout) throw timedOut();
            if (!record || record.closed || record.alive === false || Date.now() - missingSince >= startupGraceMs) {
              return { done: true, state: 'ended', pending: null, waitedMs: Date.now() - started };
            }
            await pause(Math.max(0, Math.min(delay, waitTimeout - (Date.now() - started), startupGraceMs - (Date.now() - missingSince))));
            delay = Math.min(5000, delay * 1.25);
            continue;
          }
        } catch (error) {
          if (Date.now() - started >= waitTimeout) throw timedOut();
          throw error;
        }
        if (Date.now() - started >= waitTimeout) throw timedOut();
        const session = newestSession(rows, name);
        missingSince = null;
        // A single failed liveness sample must not terminate a live chat's wait.
        deadPolls = session.chatAlive === false || session.alive === false ? deadPolls + 1 : 0;
        if (session.state === 'ended') return { done: true, state: 'ended', pending: null, waitedMs: Date.now() - started };
        if (deadPolls >= 2) {
          // /sessions can repeat a cached false sample; confirm against a new chat read.
          const records = await get('/api/chats?closed=1');
          if (Date.now() - started >= waitTimeout) throw timedOut();
          const record = records.find(c => c.name === name);
          if (record && (record.closed || record.alive === false)) return { done: true, state: 'ended', pending: null, waitedMs: Date.now() - started };
          deadPolls = 0;
        }
        // Compare session timestamps only: HTTP Date loses subsecond precision.
        if (firstPoll) baseline = timestamp(session.lastActivityAt);
        if (session?.state === 'running') sawRunning = true;
        if ((firstPoll && session.state === 'needs_you') || (until.includes(session.state) && (sawRunning || (baseline !== null && timestamp(session.lastActivityAt) > baseline)))) return { done: true, state: session.state, pending: session.pending || null, waitedMs: Date.now() - started };
        firstPoll = false;
        await pause(Math.max(0, Math.min(delay, waitTimeout - (Date.now() - started))));
        delay = Math.min(5000, delay * 1.25);
      }
      throw timedOut();
    },
  };
  return client;
}
module.exports = { createClient, request, resolveToken, CockpitError, ApprovalError, loadConfig, resolveHost, newestSession, mergeChat };
