// Transport-independent pull tool. Phase 4/5b supplies authentication and wrapping.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const queues = new Map();

function validate(args, ctx) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k => !['since', 'ack', 'limit'].includes(k))) throw new TypeError('invalid events arguments');
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50)) throw new TypeError('limit must be 1–50');
  if (args.ack !== undefined && (typeof args.ack !== 'string' || args.ack.length > 512)) throw new TypeError('invalid cursor');
  if (args.since !== undefined && (typeof args.since !== 'string' || args.since.length > 512)) throw new TypeError('invalid cursor');
  if (!ctx || typeof ctx.wrap !== 'function') throw new TypeError('events require a redacting untrusted wrapper');
  if (typeof ctx.tokenId !== 'string' || !ctx.tokenId || ctx.tokenId.length > 256) throw new TypeError('authenticated tokenId required');
  if (typeof ctx.stateDir !== 'string' || !ctx.stateDir || !ctx.events ||
      typeof ctx.events.read !== 'function' || typeof ctx.events.latestSeq !== 'function') throw new TypeError('invalid events context');
}
function readStore(file) {
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (store.v !== 1 || !/^[a-f0-9]{64}$/.test(store.key) || !store.cursors ||
        typeof store.cursors !== 'object' || Array.isArray(store.cursors) ||
        Object.entries(store.cursors).some(([k, v]) => !/^[a-f0-9]{64}$/.test(k) || !(Number.isSafeInteger(v) && v >= 0) && !(v && typeof v.epoch === 'string' && Number.isSafeInteger(v.seq) && v.seq >= 0))) throw new Error('invalid events cursor store');
    fs.chmodSync(file, 0o600);
    return store;
  } catch (err) {
    if (err.code === 'ENOENT') return { v: 1, key: crypto.randomBytes(32).toString('hex'), cursors: {} };
    throw err;
  }
}
function signature(body, key) { return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(body).digest('base64url'); }
function encode(seq, epoch, token, key) {
  const body = Buffer.from(JSON.stringify({ v: 1, token, seq, epoch })).toString('base64url');
  return `${body}.${signature(body, key)}`;
}
function decode(cursor, token, key) {
  const [body, mac, extra] = cursor.split('.');
  const expected = signature(body || '', key);
  if (extra !== undefined || typeof mac !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(mac) || mac.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw new TypeError('invalid cursor');
  let value;
  try { value = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch (_) { throw new TypeError('invalid cursor'); }
  if (value.v !== 1 || value.token !== token || !Number.isSafeInteger(value.seq) || value.seq < 0 || typeof value.epoch !== 'string') throw new TypeError('invalid cursor');
  return { seq: value.seq, epoch: value.epoch };
}
function writeStore(file, store) {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(store) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch (_) {} }
}
async function pull(args, ctx, file) {
  const store = readStore(file);
  const token = crypto.createHash('sha256').update(ctx.tokenId).digest('hex');
  const epoch = ctx.events.epoch?.() || 'legacy';
  const saved = store.cursors[token];
  let acked = typeof saved === 'number' ? { seq: saved, epoch } : (saved || { seq: 0, epoch });
  if (args.ack !== undefined) {
    const ack = decode(args.ack, token, store.key);
    if (ack.epoch === epoch) {
      if (ack.seq > ctx.events.latestSeq()) throw new TypeError('cursor is beyond the event log');
      if (acked.epoch !== epoch || ack.seq > acked.seq) acked = ack;
      store.cursors[token] = acked;
      writeStore(file, store); // Delivery ACK is independent of wrapping the next lease.
    }
  }
  const position = args.since === undefined ? acked : decode(args.since, token, store.key);
  if (position.epoch === epoch && position.seq > ctx.events.latestSeq()) throw new TypeError('cursor is beyond the event log');
  const result = await ctx.events.read({ since: position.seq, epoch: position.epoch, limit: args.limit ?? 50 });
  const events = [];
  for (const event of result.events) events.push({ ...event, data: await ctx.wrap(event.data, event) });
  if (!Number.isSafeInteger(result.cursor) || result.cursor < (position.epoch === epoch ? position.seq : 0)) throw new Error('invalid event reader cursor');
  const cursor = encode(result.cursor, epoch, token, store.key);
  writeStore(file, store);
  return { events, cursor, ...(result.gap === undefined ? {} : { gap: result.gap }) };
}
async function eventsTool(args = {}, ctx) {
  validate(args, ctx);
  const file = path.join(path.resolve(ctx.stateDir), 'events-hermes-cursors.json');
  // One Cockpit process owns a state directory. Serialize all tokens to avoid
  // lost updates, including wrappers which complete asynchronously.
  const previous = queues.get(file) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => pull(args, ctx, file));
  queues.set(file, pending);
  try { return await pending; }
  finally { if (queues.get(file) === pending) queues.delete(file); }
}
module.exports = { eventsTool };
