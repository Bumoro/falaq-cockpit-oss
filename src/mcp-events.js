'use strict';
const { pendingMetadata } = require('./events-hermes');
const { eventsTool } = require('./events-tool');
const { cappedWrap } = require('./mcp-tools');
const { UNTRUSTED_INSTRUCTIONS } = require('./mcp-output');
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value) ? value : null;
const integer = value => Number.isSafeInteger(value) && value >= 0;
// Configuration only: no request headers or event text can establish an origin.
function localOrigin(host) {
  if (typeof host !== 'string' || host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  try {
    const url = new URL('https://' + host);
    if (url.hostname !== host.toLowerCase() || url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.startsWith('127.') || url.hostname === '0.0.0.0') return null;
    return url.origin;
  } catch { return null; }
}
function eventsExtraTool({ getEvents, stateDir, localHost, pairHost, peerOrigins = {}, readMaxChars = 6000 }) {
  return {
    definition: { name: 'cockpit_events', description: 'Lease minimized events; only the watcher acknowledges delivered batches. ' + UNTRUSTED_INSTRUCTIONS,
      inputSchema: { type: 'object', properties: { since: { type: 'string', maxLength: 512 }, ack: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
    async call(args, ctx) {
      const events = getEvents();
      if (!events) throw new Error('events unavailable; try again later');
      const hostId = typeof localHost === 'function' ? localHost() : localHost;
      const publicHost = typeof pairHost === 'function' ? pairHost() : pairHost;
      const origins = typeof peerOrigins === 'function' ? peerOrigins() : peerOrigins;
      const cap = typeof readMaxChars === 'function' ? readMaxChars() : readMaxChars;
      let dropped = 0;
      function envelope(event, data) {
        const host = event.host === hostId || Object.hasOwn(origins || {}, event.host) ? event.host : 'unknown';
        const chat = typeof event.chat === 'string' && /^ck-[a-z0-9-]{1,40}$/.test(event.chat) ? event.chat : undefined;
        return Object.fromEntries(Object.entries({ v: event.v === 1 ? 1 : undefined, seq: integer(event.seq) ? event.seq : undefined,
          ts: typeof event.ts === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(event.ts) ? event.ts : undefined,
          host, type: event.type, chat, owner: ['hermes', 'other'].includes(event.owner) ? event.owner : undefined,
          chatCreatedAt: chat && event.type === 'approval.decided' && event.data?.decision === 'approved' && integer(event.chatCreatedAt) && event.chatCreatedAt > 0 ? event.chatCreatedAt : undefined,
          origin: event.origin && typeof event.origin.epoch === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(event.origin.epoch) && integer(event.origin.seq) ? { epoch: event.origin.epoch, seq: event.origin.seq } : undefined,
          ...(chat ? { chatId: `${host}:${chat}` } : {}), data }).filter(([, value]) => value !== undefined));
      }
      function record(event, depth = 0) {
        if (!event || typeof event !== 'object' || depth > 16) { dropped++; return null; }
        const data = wrap(event.data, event, depth);
        if (data === null) return null;
        // Explicit envelope selection prevents legacy extra fields crossing delivery.
        return envelope(event, data);
      }
      function wrap(input, event, depth = 0) {
        const data = input && typeof input === 'object' ? input : {};
        const safe = envelope(event, null);
        const text = value => cappedWrap(`${safe.host}:${safe.chat || 'ck-events'}`, typeof value === 'string' ? value : '', cap);
        switch (event.type) {
          case 'chat.needs_you': return { title: text(data.title), pending: {
            kind: ['permission', 'plan', 'question', 'attention'].includes(data.pending?.kind) ? data.pending.kind : 'attention',
            ...pendingMetadata(data.pending),
            promptId: typeof data.pending?.promptId === 'string' && /^[a-f0-9]{16}$/.test(data.pending.promptId) ? data.pending.promptId : null,
            options: (Array.isArray(data.pending?.options) ? data.pending.options : []).map(option => ({ key: typeof option?.key === 'string' && /^[1-9]$/.test(option.key) ? option.key : '', label: text(option?.label), ...(option?.persistent === true ? { persistent: true } : {}) })),
          } };
          case 'local.waiting': {
            const count = integer(data.count) ? data.count : 0;
            return { count, message: `${count} Claude session${count === 1 ? '' : 's'} on ${safe.host} ${count === 1 ? 'is' : 'are'} waiting at the screen` };
          }
          case 'chat.finished': return { title: text(data.title), output: text(data.output), ...(typeof data.gap === 'boolean' ? { gap: data.gap } : {}), ...(integer(data.missed) ? { missed: data.missed } : {}) };
          case 'chat.cleared': case 'chat.ended': case 'chat.prompt_undelivered': return { title: text(data.title) };
          case 'approval.pending': {
            const id = uuid(data.id), raw = typeof data.prompt === 'string' ? data.prompt : '';
            let end = Math.min(raw.length, 200);
            for (const delimiter of ['\r', '\n']) { const at = raw.indexOf(delimiter); if (at !== -1) end = Math.min(end, at); }
            const prompt = raw.slice(0, end);
            const origin = event.host === hostId ? localOrigin(publicHost) : Object.hasOwn(origins || {}, event.host) ? origins[event.host] : null;
            return { ...(id ? { id } : {}), prompt: text(prompt), ...(id && origin && data.url === `${origin}/m#approval-${id}` ? { url: data.url } : {}) };
          }
          case 'approval.decided': return { ...(uuid(data.id) ? { id: data.id } : {}), ...(['approved', 'denied', 'expired', 'failed'].includes(data.decision) ? { decision: data.decision } : {}) };
          case 'peer.online': case 'peer.offline': return { ...(Object.hasOwn(origins || {}, data.peer) ? { peer: data.peer } : {}), ...(['offline', 'auth_error', 'version_mismatch', 'disabled'].includes(data.reason) ? { reason: data.reason } : {}), ...(typeof data.gap === 'boolean' ? { gap: data.gap } : {}) };
          case 'queue.delivered': case 'queue.failed': return { ...(uuid(data.id) ? { id: data.id } : {}), title: text(data.title), reason: text(data.reason) };
          case 'digest': {
            const result = {};
            for (const key of ['count', 'overflow', 'overflowUnavailable']) if (integer(data[key])) result[key] = data[key];
            for (const key of ['events', 'overflowEvents']) result[key] = (Array.isArray(data[key]) ? data[key] : []).map(entry => record(entry, depth + 1)).filter(Boolean);
            return result;
          }
          default: dropped++; return null;
        }
      }
      const result = await eventsTool(args, { events, stateDir, tokenId: ctx.actorId, wrap });
      // Data has already been wrapped by eventsTool. Unknown events advance the
      // lease cursor but are never delivered as untrusted, untyped payloads.
      return { ...result, events: result.events.filter(event => event.data !== null).map(event => envelope(event, event.data)), dropped };
    },
  };
}
module.exports = { eventsExtraTool };
