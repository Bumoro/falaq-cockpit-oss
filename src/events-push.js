// Optional local webhook delivery. Instantiation/registration is deferred to 5b.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function loopbackTarget(target) {
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.hash) throw new TypeError('webhook target must be a literal loopback URL');
  return url.href;
}
function signPayload(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}
class HermesPusher {
  constructor({ events, stateDir, target, now = Date.now, fetch: fetchFn = fetch,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxAttempts = 3, baseDelayMs = 1000, timeoutMs = 5000 }) {
    this.target = loopbackTarget(target);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10 || !Number.isFinite(baseDelayMs) || baseDelayMs < 0 ||
        !Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('invalid push retry settings');
    Object.assign(this, { events, stateDir, now, fetchFn, sleep, maxAttempts, baseDelayMs, timeoutMs });
    this.file = path.join(stateDir, 'events-hermes-push.json');
    this.pending = null;
  }
  runOnce() {
    if (!this.pending) this.pending = this._run().finally(() => { this.pending = null; });
    return this.pending;
  }
  async _run() {
    let since = 0;
    const epoch = this.events.epoch?.() || 'legacy';
    try {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (state.v !== 1 || !Number.isSafeInteger(state.lastPushedSeq) || state.lastPushedSeq < 0) throw new Error('invalid push cursor');
      since = state.epoch === epoch ? state.lastPushedSeq : 0;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (since > this.events.latestSeq()) throw new Error('push cursor beyond event log');
    const result = await this.events.read({ since, limit: 50 });
    if (!result.events.length) return { delivered: 0, cursor: since, ...(result.gap ? { gap: result.gap } : {}) };
    const secretPath = path.join(this.stateDir, 'hermes-webhook.secret');
    const stat = fs.lstatSync(secretPath);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('webhook secret must be a regular 0600 file');
    const secret = fs.readFileSync(secretPath, 'utf8').trim();
    if (secret.length < 32) throw new Error('webhook secret must contain at least 32 characters');
    const body = JSON.stringify({ event_type: 'cockpit.events', host: this.events.host || result.events[0].host,
      latest_seq: result.cursor, count: result.events.length });
    const deliveryId = 'cockpit-' + crypto.createHash('sha256').update(epoch + ':' + body).digest('hex');
    let error;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (attempt) await this.sleep(Math.min(this.baseDelayMs * 2 ** (attempt - 1), 60000));
      const timestamp = String(Math.floor(this.now() / 1000));
      try {
        const response = await this.fetchFn(this.target, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': deliveryId,
            'X-Webhook-Timestamp': timestamp, 'X-Webhook-Signature-V2': signPayload(secret, timestamp, body) }, body });
        if (!response.ok) throw new Error(`webhook HTTP ${response.status}`);
        const accepted = await response.json();
        if (!['accepted', 'duplicate', 'coalesced', 'triggered'].includes(accepted.status)) throw new Error('webhook did not accept event');
        const temporary = `${this.file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
          fs.writeFileSync(temporary, JSON.stringify({ v: 1, epoch, lastPushedSeq: result.cursor }) + '\n', { mode: 0o600, flag: 'wx' });
          fs.renameSync(temporary, this.file);
        } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
        return { delivered: result.events.length, cursor: result.cursor, attempts: attempt + 1, ...(result.gap ? { gap: result.gap } : {}) };
      } catch (err) { error = err; }
    }
    return { delivered: 0, cursor: since, attempts: this.maxAttempts, error: error.message, ...(result.gap ? { gap: result.gap } : {}) };
  }
}
module.exports = { HermesPusher, loopbackTarget, signPayload };
