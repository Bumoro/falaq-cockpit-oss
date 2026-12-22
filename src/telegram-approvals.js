'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readPrivateFile, decodeBase32, verifyReauth } = require('./telegram-totp');
const { sanitizeUntrusted } = require('./mcp-output');
const { persistentOption } = require('./readonly-classifier');
const { reviewText, REVIEW_MARKER } = require('./telegram-composition');
const DAY = 86400000;

function validateConfig(config, { hostId = 'mini' } = {}) {
  if (hostId !== 'mini') throw new Error('host_not_mini');
  if (!config || config.enabled !== true) throw new Error('disabled');
  if (!Number.isSafeInteger(config.userId) || config.userId <= 0 || !Number.isSafeInteger(config.chatId) || config.chatId <= 0) throw new Error('invalid_identity');
  const reauthHours = config.reauthHours ?? 12;
  if (!Number.isFinite(reauthHours) || reauthHours <= 0) throw new Error('invalid_reauth_hours');
  let botToken, totpSecret;
  try { botToken = readPrivateFile(config.botTokenFile).toString().trim(); totpSecret = readPrivateFile(config.totpSecretFile).toString().trim(); } catch { throw new Error('invalid_credential_file'); }
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new Error('invalid_bot_token');
  try { if (decodeBase32(totpSecret).length !== 20) throw new Error(); } catch { throw new Error('invalid_totp_secret'); }
  return { config: { ...config, reauthHours }, botToken, totpSecret };
}

function createTelegramApprovals(deps) {
  const { hostId, stateDir, getPending, compose, act, subscribe, now = Date.now, logger = () => {}, fetch: request = globalThis.fetch } = deps;
  let validated;
  try { validated = validateConfig(deps.config, { hostId }); } catch (error) {
    if (error.message !== 'host_not_mini') logger(`[telegram-approvals] off: ${error.message}`);
    return { enabled: false, start() {}, stop() {}, async handleEvent() {}, async handleUpdate() {}, async sendPending() {} };
  }
  const { config, botToken, totpSecret } = validated;
  let base;
  try { base = new URL(deps.baseUrl || 'https://api.telegram.org'); } catch {}
  if (!base || base.username || base.password || base.search || base.hash || !(base.origin === 'https://api.telegram.org' || deps.baseUrl && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) && ['http:', 'https:'].includes(base.protocol))) {
    logger('[telegram-approvals] off: invalid_api_origin');
    return { enabled: false, start() {}, stop() {}, async handleEvent() {}, async handleUpdate() {}, async sendPending() {} };
  }
  const file = path.join(stateDir, 'telegram-approvals-state.json');
  const identity = crypto.createHash('sha256').update(JSON.stringify([hostId, config.chatId, config.userId, botToken, totpSecret])).digest('hex');
  let state = { identity, offset: 0, tokens: {}, messages: {}, lastVerifiedAt: 0, lastUsedStep: null, failedAttempts: 0, lockedUntil: 0, parked: null };
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let saved;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || process.getuid && stat.uid !== process.getuid() || stat.size > 16 * 1024 * 1024) throw new Error('invalid_state');
      saved = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
    const record = value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
    const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
    const refValid = ref => record(ref) && typeof ref.host === 'string' && (ref.kind === 'approval' ? typeof ref.approvalId === 'string' : ref.kind === 'chat' && typeof ref.chat === 'string' && typeof ref.promptId === 'string');
    if (!record(saved) || !nonnegative(saved.offset) || !record(saved.tokens) || !record(saved.messages)
      || !nonnegative(saved.lastVerifiedAt) || !nonnegative(saved.lockedUntil) || !nonnegative(saved.failedAttempts) || saved.failedAttempts > 5
      || saved.lastUsedStep !== null && !nonnegative(saved.lastUsedStep)
      || saved.parked !== null && (!record(saved.parked) || typeof saved.parked.token !== 'string' || !nonnegative(saved.parked.expiresAt))
      || !Object.entries(saved.tokens).every(([token, value]) => /^[A-Za-z0-9_-]{22}$/.test(token) && refValid(value) && nonnegative(value.createdAt) && typeof value.used === 'boolean' && typeof value.key === 'string')
      || !Object.values(saved.messages).every(value => record(value) && Number.isSafeInteger(value.messageId) && value.messageId > 0 && typeof value.text === 'string' && refValid(value.ref))) throw new Error('invalid_state');
    // A changed bot, authenticator, or recipient starts a new authorization domain.
    if (saved.identity === identity) state = { ...state, ...saved };

  } catch (error) {
    if (error.code !== 'ENOENT') {
      logger('[telegram-approvals] off: invalid_state_file');
      return { enabled: false, start() {}, stop() {}, async handleEvent() {}, async handleUpdate() {}, async sendPending() {} };
    }
  }
  let running = false, unsubscribe, loop, abort, cancelRetry, chain = Promise.resolve(), ignored = 0, auditAt = 0;
  const logTimes = new Map();
  function logFailure(code) {
    const previous = logTimes.get(code);
    if (previous === undefined || now() - previous >= 60000) { logTimes.set(code, now()); logger(`[telegram-approvals] ${code}`); }
  }
  function persist() {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try { fs.writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, file); } finally { try { fs.unlinkSync(temp); } catch {} }
  }
  function enqueue(fn) { const result = chain.then(fn); chain = result.catch(() => { logFailure('operation_failed'); }); return result; }
  async function api(method, body) {
    const controller = new AbortController();
    if (method === 'getUpdates') abort = controller;
    const timer = setTimeout(() => controller.abort(), method === 'getUpdates' ? 45000 : 15000);
    try {
      const response = await request(`${base.origin}/bot${botToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: controller.signal });
      let result;
      try { result = await response.json(); } catch { result = null; }
      if (!response.ok || !result?.ok) {
        const error = new Error('telegram_api_error');
        error.status = result?.error_code || response.status;
        const retryAfter = result?.parameters?.retry_after;
        if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter * 1000;
        throw error;
      }
      return result.result;
    } finally { clearTimeout(timer); }
  }
  async function bestEffort(method, body) {
    try { return await api(method, body); } catch { logFailure(`${method}_failed`); }
  }
  const clean = value => sanitizeUntrusted(String(value ?? ''));
  const keyOf = ref => ref.kind === 'approval' ? `${ref.host}:approval:${ref.approvalId}` : `${ref.host}:chat:${ref.chat}:${ref.promptId}`;
  const optionsOf = pending => pending.options || pending.pending?.options || [];
  const reviewOnlyMessage = message => !!message && !message.finished && (message.reviewOnly ?? message.text.includes(REVIEW_MARKER));
  function offered(ref, pending) {
    if (!pending) return false;
    if (ref.kind === 'approval') return pending.status === 'pending';
    if (pending.provider === 'codex' || pending.pending?.provider === 'codex') return false;
    if (Object.hasOwn(pending, 'pending') && !pending.pending) return false;
    const view = pending.pending || pending;
    if (typeof view.promptId !== 'string' || !view.promptId || view.promptId !== ref.promptId) return false;
    return !ref.optionKey || optionsOf(pending).some(option => String(option.key) === ref.optionKey && !persistentOption(option.label) && !option.persistent);
  }
  function invalidate(key) { for (const token of Object.values(state.tokens)) if (token.key === key) token.used = true; }
  async function edit(key, outcome) {
    const message = state.messages[key];
    invalidate(key); persist();
    if (!message) return;
    message.finished = true; message.finishedAt = now(); persist();
    await api('editMessageText', { chat_id: config.chatId, message_id: message.messageId, text: clean(`${message.text}\n\n${outcome}`).slice(0, 4096), reply_markup: { inline_keyboard: [] } });
  }
  async function send(ref, replace = false, pending) {
    if (state.messages[keyOf(ref)] && !replace) return;
    if (arguments.length < 3) pending = await getPending(ref);
    if (ref.kind === 'chat' && pending) ref = { ...ref, promptId: (pending.pending || pending).promptId };
    const key = keyOf(ref);
    if (state.messages[key] && !replace) return;
    if (!offered(ref, pending)) return;
    const content = await compose(ref, pending);
    const fallback = content.url && /^https?:\/\//.test(content.url) ? `\n\nOpen in Cockpit: ${clean(content.url).slice(0, 500)}` : '';
    const rendered = reviewText(content.text, 4096 - fallback.length);
    const text = rendered.text + fallback;
    const reviewOnly = !!(content.truncated || rendered.truncated);
    const previous = state.messages[key];
    if (replace && reviewOnlyMessage(previous) && reviewOnly) return;
    const options = reviewOnly ? [] : ref.kind === 'approval' ? [{ key: 'approve', label: '✅ Approve' }, { key: 'deny', label: '❌ Deny' }] : (content.options || optionsOf(pending)).filter(option => !option.persistent && !persistentOption(option.label));
    if (!options.length && !reviewOnly) return;
    invalidate(key);
    const keyboard = options.map(option => {
      const token = crypto.randomBytes(16).toString('base64url');
      state.tokens[token] = { ...ref, ...(ref.kind === 'approval' ? { decision: option.key } : { optionKey: String(option.key) }), createdAt: now(), key, used: false };
      return [{ text: clean(option.label).slice(0, 64), callback_data: token }];
    });
    if (content.url && /^https?:\/\//.test(content.url)) keyboard.push([{ text: 'Open in Cockpit', url: content.url }]);
    persist();
    const message = await api(previous && replace ? 'editMessageText' : 'sendMessage', { chat_id: config.chatId, ...(previous && replace ? { message_id: previous.messageId } : {}), text, reply_markup: { inline_keyboard: keyboard } });
    state.messages[key] = { messageId: message.message_id, text, ref, reviewOnly, createdAt: now() }; persist();
  }
  async function answer(id, text) { await bestEffort('answerCallbackQuery', { callback_query_id: id, text }); }
  async function execute(token, callbackId) {
    const ref = state.tokens[token];
    if (!ref || ref.used || now() - ref.createdAt >= DAY) {
      if (callbackId) await answer(callbackId, 'Expired — open Cockpit');
      return;
    }
    const pending = await getPending(ref);
    if (!offered(ref, pending)) {
      if (callbackId) await answer(callbackId, 'Changed — not applied');
      await edit(ref.key, 'Changed — not applied');
      if (ref.kind === 'chat' && pending?.pending?.promptId && pending.pending.options?.length) await send({ ...ref, promptId: pending.pending.promptId, optionKey: undefined }, true);
      return;
    }
    // All sibling buttons become unusable before the side effect, including across restart.
    invalidate(ref.key); persist();
    let applied = false;
    try { await act(ref, { actor: { scope: 'telegram', id: 'operator' }, auditBasis: 'telegram_totp' }); applied = true; }
    catch { logFailure('action_failed'); }
    const time = new Date(now()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const outcome = applied ? (ref.decision === 'deny' ? '❌ Denied' : `✅ Approved by you · ${time}`) : 'Error — open Cockpit';
    try { await edit(ref.key, outcome); } catch { logFailure('editMessageText_failed'); }
    if (callbackId) await answer(callbackId, applied ? 'Applied' : 'Error — open Cockpit');
  }
  function authorized(from, chat) {
    if (from?.id === config.userId && chat?.id === config.chatId && chat?.type === 'private') return true;
    ignored++;
    if (now() - auditAt >= 60000) { logger(`[telegram-approvals] ignored_updates=${ignored}`); ignored = 0; auditAt = now(); }
    return false;
  }
  async function update(update) {
    const callback = update.callback_query;
    if (callback) {
      if (!authorized(callback.from, callback.message?.chat)) return;
      const token = typeof callback.data === 'string' && Object.hasOwn(state.tokens, callback.data) ? state.tokens[callback.data] : null;
      if (!token || token.used || token.createdAt > now() || now() - token.createdAt >= DAY) { await answer(callback.id, 'Expired — open Cockpit'); return; }
      // A token can only be used on the original bot message.
      if (state.messages[token.key]?.messageId !== callback.message.message_id) { await answer(callback.id, 'Expired — open Cockpit'); return; }
      if (!state.lastVerifiedAt || state.lastVerifiedAt > now() || now() - state.lastVerifiedAt > config.reauthHours * 3600000) {
        if (state.lockedUntil > now()) { await answer(callback.id, 'Locked — try again later'); return; }
        state.parked = { token: callback.data, expiresAt: now() + 300000 }; persist();
        await answer(callback.id, 'Authenticator code required');
        await api('sendMessage', { chat_id: config.chatId, text: '🔐 Send your 6-digit authenticator code', reply_markup: { force_reply: true, selective: true } });
      } else await execute(callback.data, callback.id);
      return;
    }
    const message = update.message;
    if (!message || !authorized(message.from, message.chat)) return;
    if (!state.parked) return;
    // Never retain or echo any user's response to the authenticator prompt.
    await bestEffort('deleteMessage', { chat_id: config.chatId, message_id: message.message_id });
    if (state.parked.expiresAt <= now()) { state.parked = null; persist(); return; }
    const result = verifyReauth(state, totpSecret, message.text || '', { now: now() });
    persist();
    if (!result.ok) { await api('sendMessage', { chat_id: config.chatId, text: state.lockedUntil > now() ? 'Locked for 15 minutes — open Cockpit' : 'Invalid code — try again' }); return; }
    const parked = state.parked; state.parked = null; persist();
    if (state.tokens[parked.token]) await execute(parked.token);
    else await api('sendMessage', { chat_id: config.chatId, text: 'Verified — tap the button again' });
  }
  async function sendPending(ref, context) {
    if (state.messages[keyOf(ref)] && !reviewOnlyMessage(state.messages[keyOf(ref)])) return;
    let pending = await getPending(ref, context);
    if (pending && ref.kind === 'chat' && context?.notification) {
      const view = pending.pending || pending;
      if (ref.promptId === view.promptId) pending = { ...pending, pending: { ...view,
        message: view.message || context.notification.message,
        tool: view.tool || context.notification.tool } };
    }
    return enqueue(() => send(ref, reviewOnlyMessage(state.messages[keyOf(ref)]), pending));
  }
  async function event(event) {
    const ref = event.ref || (event.data ? { host: event.host, kind: event.type.startsWith('approval.') ? 'approval' : 'chat', approvalId: event.data.id, chat: event.chat || event.data.chat, promptId: event.data.pending?.promptId || event.data.promptId } : event);
    if (event.type === 'approval.pending' || event.type === 'chat.needs_you') {
      if (ref.kind === 'chat' && (event.data?.provider === 'codex' || event.provider === 'codex')) return;
      if (ref.host !== hostId && ref.kind === 'chat' && !optionsOf(event.data || event).length) return;
      return sendPending(ref, { background: true, deadline: Date.now() + 3000,
        notification: { message: event.data?.pending?.message, tool: event.data?.pending?.tool } });
    }
    if (event.type === 'approval.decided' && !state.messages[keyOf(ref)]?.finished) return enqueue(() => edit(keyOf(ref), 'Decided elsewhere'));
    if (event.type === 'chat.changed' || event.type === 'chat.prompt_changed') return reconcile({ filter: message => message.ref.kind === 'chat' && message.ref.host === ref.host && message.ref.chat === ref.chat });
  }
  let reconcileCursor = 0;
  async function reconcile(context = {}) {
    const background = { background: true, deadline: Date.now() + 3000, ...context };
    const entries = Object.entries(state.messages);
    const start = entries.length ? reconcileCursor % entries.length : 0;
    reconcileCursor += 4;
    const ordered = [...entries.slice(start), ...entries.slice(0, start)].sort((a, b) => Number(a[1].ref.host !== hostId) - Number(b[1].ref.host !== hostId));
    for (const [key, message] of ordered) {
      if (message.finished || context.filter && !context.filter(message)) continue;
      try {
        const pending = await getPending(message.ref, background);
        if (!offered(message.ref, pending)) await enqueue(() => {
          if (state.messages[key] === message && !message.finished) return edit(key, message.ref.kind === 'approval' ? 'Decided elsewhere' : 'Changed — not applied');
        });
        else if (reviewOnlyMessage(message)) await enqueue(() => {
          if (state.messages[key] === message && reviewOnlyMessage(message)) return send(message.ref, true, pending);
        });
      } catch (_) { /* Unavailable peers are retried within the next bounded sweep. */ }
    }
    await enqueue(() => {
      for (const [key, message] of Object.entries(state.messages)) {
        if (!message.finished) continue;
        const finishedAt = message.finishedAt ?? message.createdAt;
        if (finishedAt === undefined) message.finishedAt = now();
        else if (now() - finishedAt >= DAY) delete state.messages[key];
      }
      for (const [token, value] of Object.entries(state.tokens)) if (now() - value.createdAt >= DAY) delete state.tokens[token];
      persist();
    });
  }
  async function poll() {
    let failures = 0, timeouts = 0, timeoutLoggedAt;
    while (running) {
      try {
        const updates = await api('getUpdates', { offset: state.offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
        failures = 0; timeouts = 0;
        for (const item of updates) {
          if (!running) break;
          if (!Number.isSafeInteger(item.update_id) || item.update_id < state.offset) continue;
          await enqueue(async () => {
            try { await update(item); } catch { logFailure('update_failed'); }
            finally { state.offset = item.update_id + 1; persist(); }
          });
        }
      } catch (error) {
        if (running) {
          const code = error.code || error.cause?.code;
          if (['AbortError', 'TimeoutError'].includes(error.name) || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) {
            timeouts++;
            if (timeoutLoggedAt === undefined || now() - timeoutLoggedAt >= 600000) {
              timeoutLoggedAt = now(); logger(`[telegram-approvals] poll_timeout consecutive=${timeouts}`);
            }
            continue;
          }
          timeouts = 0;
          const diagnostic = String(error.status || code || error.name || 'Error');
          logFailure(`poll_failed:${/^[\w:-]{1,64}$/.test(diagnostic) ? diagnostic : 'Error'}`);
          const cap = Math.min(60000, 1000 * 2 ** Math.min(failures++, 6));
          const jitter = (deps.random || Math.random)();
          const delay = Math.max(Math.min(60000, cap * (1 + 0.2 * jitter)), error.status === 409 ? 60000 : 0, error.retryAfter || 0);
          if (deps.sleep) await deps.sleep(delay);
          else await new Promise(resolve => {
            const timer = setTimeout(() => { cancelRetry = null; resolve(); }, delay);
            cancelRetry = () => { clearTimeout(timer); cancelRetry = null; resolve(); };
            timer.unref?.();
          });
        }
      }
    }
  }
  return {
    enabled: true, state,
    start() { if (running) return; running = true; if (subscribe) unsubscribe = subscribe(value => { event(value).catch(() => {}); }); loop = poll(); },
    async stop() { running = false; unsubscribe?.(); abort?.abort(); cancelRetry?.(); await loop; await chain; },
    handleEvent: event,
    handleUpdate: value => enqueue(() => update(value)),
    sendPending,
    reconcile,
  };
}
module.exports = { createTelegramApprovals, validateConfig };
