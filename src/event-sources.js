'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const APPROVAL_INTERVAL_MS = 30000;
const RETAIN_MS = 48 * 60 * 60 * 1000;
const DECIDED = new Set(['approved', 'denied', 'expired', 'failed']);
const STATUSES = new Set(['pending', 'approving', ...DECIDED]);

function publicOrigin(pairHost) {
  if (typeof pairHost !== 'string' || pairHost.length > 253 || !pairHost.length) return null;
  const host = pairHost.toLowerCase();
  if (!host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  if (host === 'localhost' || host.endsWith('.localhost')) return null;
  // URL canonicalization also rejects shorthand/encoded IP spellings such as 127.1.
  try {
    const url = new URL('https://' + host);
    if (url.hostname !== host || host.startsWith('127.') || host === '0.0.0.0') return null;
    return url.origin;
  } catch (_) { return null; }
}

function firstLine(value) {
  if (typeof value !== 'string') return '';
  let end = Math.min(value.length, 200);
  for (const delimiter of ['\n', '\r']) {
    const index = value.indexOf(delimiter);
    if (index !== -1) end = Math.min(end, index);
  }
  return value.slice(0, end);
}

class EventSources {
  constructor({ stateDir, approvals, events, pairHost, now = Date.now, peers, hermesActorIds = () => [], hideOperatorPrompts = true, peerDebounceMs = 600000, log = console.error }) {
    this.log = log;
    this.loggedErrors = new Set();
    this.file = path.join(stateDir, 'events-hermes-sources.json');
    this.approvals = approvals;
    this.peers = peers;
    this.hermesActorIds = hermesActorIds;
    this.hideOperatorPrompts = hideOperatorPrompts;
    this.peerDebounceMs = peerDebounceMs;
    this.peersDirty = true;
    this.unsubscribers = [];
    this.events = events;
    this.now = now;
    this.origin = publicOrigin(pairHost);
    this.approvalsDirty = true;
    this.lastApprovalSweep = null;
    this.state = { approvals: {}, approvalSeen: {}, approvalsInitialized: false };
    this.initialized = false;
    try {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!state || !state.approvals || typeof state.approvals !== 'object' || Array.isArray(state.approvals) ||
          !state.approvalSeen || typeof state.approvalSeen !== 'object' || Array.isArray(state.approvalSeen) ||
          Object.entries(state.approvals).some(([id, status]) => !STATUSES.has(status) || !Number.isFinite(state.approvalSeen[id]))) {
        throw new Error('invalid event source state');
      }
      this.state = state;
      // Stage 1 snapshots predate the explicit flag and already contain a
      // completed approvals baseline. New combined snapshots may have only
      // persisted peers/queue before a crash.
      this.initialized = state.approvalsInitialized !== false;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (approvals.onChange) this.unsubscribers.push(approvals.onChange(() => { this.approvalsDirty = true; }));
    if (peers) for (const type of ['status', 'queue']) this.unsubscribers.push(peers.on(type, () => { this.peersDirty = true; }));
  }

  close() { for (const off of this.unsubscribers) if (typeof off === 'function') off(); }

  // Stage 2 onChange listeners call only this method; no reads, writes or emits.
  markApprovalsDirty() { this.approvalsDirty = true; }

  _save(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
    } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
  }

  _sweepPeers() {
    if (!this.peers) return;
    const now = this.now();
    // Always examine durable projections: notifications are only hints, and a
    // candidate can mature without another notification.
    const next = { ...this.state, peers: { ...this.state.peers } };
    for (const peer of this.peers.list()) {
      const value = peer.status === 'online' ? 'online' : 'offline';
      const old = Object.hasOwn(next.peers, peer.alias) ? next.peers[peer.alias] : null;
      if (!old) next.peers[peer.alias] = { announced: value, candidate: null };
      else if (old.announced === value) next.peers[peer.alias] = { announced: value, candidate: null };
      else {
        // Debounce availability, not its diagnostic label: offline reasons can
        // change throughout one uninterrupted outage. Persist the latest reason.
        const candidate = old.candidate?.state === value
          ? { ...old.candidate, reason: peer.status } : { state: value, reason: peer.status, since: now };
        next.peers[peer.alias] = { announced: old.announced, candidate };
        if (now - candidate.since > this.peerDebounceMs) {
          this.events.emit('peer.' + value, { data: { peer: peer.alias, ...(value === 'offline' ? { reason: peer.status } : {}) } });
          next.peers[peer.alias] = { announced: value, candidate: null };
        }
      }
    }
    // Commit the availability diff before any queue/token reads can fail.
    // Emit-before-save retains the existing at-least-once crash semantics.
    if (JSON.stringify(next) !== JSON.stringify(this.state)) {
      this._save(next);
      this.state = next;
    }
    this.peersDirty = false;
  }

  _sweepQueue() {
    if (!this.peers) return;
    const now = this.now();
    const next = { ...this.state, queue: { ...this.state.queue } };
    const baseline = !this.state.queue;
    const seen = new Set();
    for (const id of new Set(this.hermesActorIds())) {
      if (typeof id !== 'string' || !id) continue;
      for (const item of this.peers.queue.list({ requestedBy: { scope: 'hermes', id } })) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (!baseline && next.queue[item.id]?.status !== item.status && ['delivered', 'failed', 'expired', 'cancelled'].includes(item.status)) {
          const reason = ['expired', 'cancelled'].includes(item.status) ? item.status : item.lastError;
          this.events.emit(item.status === 'delivered' ? 'queue.delivered' : 'queue.failed', { data: {
            id: item.id, title: item.chat || item.kind,
            ...(item.status !== 'delivered' && reason !== undefined ? { reason } : {}),
          } });
        }
        Object.defineProperty(next.queue, item.id, { value: { status: item.status, seen: now }, enumerable: true, configurable: true, writable: true });
      }
    }
    for (const [id, item] of Object.entries(next.queue)) if (!seen.has(id) && now - item.seen > RETAIN_MS) delete next.queue[id];
    if (JSON.stringify(next) !== JSON.stringify(this.state)) {
      this._save(next);
      this.state = next;
    }
    this.peersDirty = false;
  }

  sweep() {
    for (const [kind, step] of [
      ['EVENTS_PEERS_SOURCE_FAILED', () => this._sweepPeers()],
      ['EVENTS_QUEUE_SOURCE_FAILED', () => this._sweepQueue()],
      ['EVENTS_APPROVALS_SOURCE_FAILED', () => this._sweepApprovals()],
    ]) {
      try { step(); } catch (_) {
        // Keep urgent approvals independent of peer/queue/token read failures.
        // Fixed error kinds also avoid leaking source data into diagnostics.
        if (!this.loggedErrors.has(kind)) {
          this.loggedErrors.add(kind);
          this.log(kind);
        }
      }
    }
  }

  _sweepApprovals() {
    const now = this.now();
    if (!this.approvalsDirty && this.lastApprovalSweep !== null && now - this.lastApprovalSweep < APPROVAL_INTERVAL_MS) return;
    // A failed emit/save leaves both the dirty flag and old snapshot intact for retry.
    this.approvalsDirty = true;
    const entries = this.approvals.list();
    const next = { ...this.state, approvals: { ...this.state.approvals }, approvalSeen: { ...this.state.approvalSeen } };
    const present = new Set();
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !STATUSES.has(entry.status)) continue;
      present.add(entry.id);
      const previous = this.state.approvals[entry.id];
      if (this.initialized && previous !== entry.status) {
        if (entry.status === 'pending' && previous === undefined) {
          const body = entry.body || {};
          const hide = typeof this.hideOperatorPrompts === 'function' ? this.hideOperatorPrompts() : this.hideOperatorPrompts;
          // Forwarded UI creates and Hermes creates share the target peer principal.
          // Only a local Hermes requester proves the prompt belongs to Hermes.
          const prompt = hide !== false && entry.requestedBy?.scope !== 'hermes'
            ? 'Dev approval requested' : firstLine(typeof body.prompt === 'string' ? body.prompt : body.title);
          const data = { id: entry.id, prompt };
          if (this.origin && /^[a-f0-9-]{36}$/.test(entry.id)) data.url = this.origin + '/m#approval-' + entry.id;
          this.events.emit('approval.pending', { owner: entry.requestedBy?.scope === 'hermes' ? 'hermes' : 'other', data });
        } else if (DECIDED.has(entry.status)) {
          // An approval may be created and decided entirely between sweeps. Report
          // its outcome without a synthetic pending event: no action remains to take.
          // The initialized guard still suppresses all first-run baseline records.
          this.events.emit('approval.decided', {
            ...(entry.status === 'approved' && typeof entry.chatName === 'string' && /^ck-[a-z0-9-]{1,40}$/.test(entry.chatName) ? {
              chat: entry.chatName,
              ...(Number.isSafeInteger(entry.chatCreatedAt) && entry.chatCreatedAt > 0 ? { chatCreatedAt: entry.chatCreatedAt } : {}),
            } : {}),
            data: { id: entry.id, decision: entry.status },
          });
        }
      }
      Object.defineProperty(next.approvals, entry.id, { value: entry.status, enumerable: true, configurable: true, writable: true });
      Object.defineProperty(next.approvalSeen, entry.id, { value: now, enumerable: true, configurable: true, writable: true });
    }
    for (const id of Object.keys(next.approvals)) {
      if (!present.has(id) && now - next.approvalSeen[id] > RETAIN_MS) {
        delete next.approvals[id];
        delete next.approvalSeen[id];
      }
    }
    // Persist completion with the baseline itself, never with an earlier
    // peers/queue save. A crash before this point must still baseline approvals.
    next.approvalsInitialized = true;
    // Emit-before-save deliberately provides at-least-once source delivery.
    this._save(next);
    this.state = next;
    this.initialized = true;
    this.approvalsDirty = false;
    this.lastApprovalSweep = now;
  }
}

module.exports = { EventSources };
