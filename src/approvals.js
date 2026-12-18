'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Phase 3b fix-up 5: approval budgets and ownership use stable peer principals.
const { principalOf, withStoreLock } = require('./security');

const TTL_MS = 24 * 60 * 60 * 1000;
const TERMINAL_TTL_MS = 7 * TTL_MS;
const MAX_PENDING_PER_ACTOR = 10;
const MAX_RETAINED_BYTES = 2 * 1024 * 1024;
const MAX_TERMINAL = 200;
const TERMINAL = new Set(['denied', 'expired', 'approved', 'failed', 'cancelled']);
function serialize(entries) { return JSON.stringify(entries, null, 2) + '\n'; }
// Store only launch parameters, never transport credentials or arbitrary peer metadata.
const BODY_FIELDS = ['title', 'prompt', 'cwd', 'provider', 'model', 'effort'];
function sanitizeBody(body) {
  const clean = {};
  for (const key of BODY_FIELDS) if (typeof body[key] === 'string') clean[key] = body[key];
  if (body.provider === 'codex' && body.createdBy?.scope === 'hermes' && typeof body.createdBy.id === 'string' && body.createdBy.id.length <= 200) clean.createdBy = { scope: 'hermes', id: body.createdBy.id };
  if (typeof body.ultracode === 'boolean') clean.ultracode = body.ultracode;
  return { ...clean, profile: 'dev', namePrefix: 'ck-h-' };
}
function problem(statusCode, message) { return Object.assign(new Error(message), { statusCode }); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }

class ApprovalsStore {
  constructor({ stateDir, now = Date.now }) {
    this.file = path.join(stateDir, 'approvals.json');
    this.now = now;
    this.entries = [];
    this.listeners = new Set();
    this.dirty = false;
    this.initialized = false;
  }

  initialize() {
    if (this.initialized) return;
    return withStoreLock(this.file, () => {
      try {
        this.entries = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!Array.isArray(this.entries) || this.entries.some(entry => !entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.body || !entry.requestedBy || !['peer', 'hermes'].includes(entry.requestedBy.scope) || !Number.isFinite(entry.createdAt) || !['pending', 'approving', ...TERMINAL].includes(entry.status))) throw new Error('invalid approvals file');
      } catch (error) {
        if (error.code !== 'ENOENT') {
          console.error('[approvals] Cannot read approvals.json; quarantining and starting empty:', error.message);
          this.corrupt = true;
          this.dirty = true;
        }
        this.entries = [];
      }
      // A process crash during launch has an unknown result. Never automatically launch it again.
      for (const entry of this.entries) if (entry.status === 'approving') {
        entry.status = 'failed';
        entry.terminalAt = this.now();
        entry.error = 'Cockpit restarted during approval; check existing chats before requesting again';
        this.dirty = true;
      }
      // This snapshot belongs to the bind winner. Only that process mutates approvals;
      // its asynchronous decisions keep their live entry references until completion.
      this.initialized = true;
    });
  }

  onChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  save() {
    return withStoreLock(this.file, () => this.saveLocked());
  }

  saveLocked() {
    this.dirty = true;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // Defer quarantine until the first post-bind operation, just like crash recovery.
    if (this.corrupt) {
      try { fs.renameSync(this.file, this.file + '.corrupt-' + this.now() + '-' + crypto.randomUUID()); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      this.corrupt = false;
    }
    const tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, serialize(this.entries), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, this.file);
      this.dirty = false;
      for (const listener of this.listeners) { try { listener(clone(this.entries)); } catch (_) {} }
    } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
  }

  prune() {
    const terminalTime = entry => entry.terminalAt ?? entry.decidedAt ?? (entry.status === 'expired' ? entry.createdAt + TTL_MS : entry.createdAt);
    const retained = this.entries.filter(entry => !TERMINAL.has(entry.status) || this.now() - terminalTime(entry) <= TERMINAL_TTL_MS);
    const terminal = retained.filter(entry => TERMINAL.has(entry.status)).reverse().sort((a, b) => terminalTime(b) - terminalTime(a));
    const keep = new Set(terminal.slice(0, MAX_TERMINAL));
    let next = retained.filter(entry => !TERMINAL.has(entry.status) || keep.has(entry));
    // Legacy stores may already exceed the budget: discard oldest terminal history first.
    const oldest = terminal.slice(0, MAX_TERMINAL).reverse();
    while (oldest.length && Buffer.byteLength(serialize(next), 'utf8') > MAX_RETAINED_BYTES) {
      const remove = oldest.shift();
      next = next.filter(entry => entry !== remove);
    }
    if (next.length !== this.entries.length) { this.entries = next; this.dirty = true; }
  }

  expire() {
    this.initialize();
    for (const entry of this.entries) if (entry.status === 'pending' && this.now() - entry.createdAt >= TTL_MS) {
      entry.status = 'expired';
      entry.terminalAt = entry.createdAt + TTL_MS;
      this.dirty = true;
    }
    this.prune();
    // Retain dirty state when persistence fails: subsequent reads/decisions must retry,
    // rather than silently treating an in-memory expiry/recovery as durable.
    if (this.dirty) this.save();
  }

  create(body, requestedBy, { id = crypto.randomUUID() } = {}) {
    this.expire();
    if (!['peer', 'hermes'].includes(requestedBy?.scope)) throw problem(400, 'invalid requester scope');
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || this.entries.some(entry => entry.id === id)) throw problem(400, 'invalid approval id');
    const entry = {
      id,
      requestedBy: { scope: requestedBy.scope, id: String(requestedBy.id), label: (requestedBy.scope === 'hermes' ? 'Hermes · ' : '') + String(requestedBy.label || requestedBy.id),
        ...(requestedBy.scope === 'peer' && principalOf(requestedBy) ? { principal: principalOf(requestedBy) } : {}) },
      body: sanitizeBody(body), createdAt: this.now(), status: 'pending',
    };
    if (this.entries.filter(row => ['pending', 'approving'].includes(row.status) && row.requestedBy.scope === entry.requestedBy.scope && (row.requestedBy.principal && row.requestedBy.principal === entry.requestedBy.principal || row.requestedBy.id === entry.requestedBy.id)).length >= MAX_PENDING_PER_ACTOR) throw problem(429, 'too many pending approvals');
    if (Buffer.byteLength(serialize([...this.entries, entry]), 'utf8') > MAX_RETAINED_BYTES) throw problem(429, 'approval storage limit reached');
    this.entries.push(entry);
    try { this.save(); } catch (error) { this.entries.pop(); throw error; }
    return clone(entry);
  }

  list() { this.expire(); return clone(this.entries); }
  get(id) { this.expire(); const entry = this.entries.find(entry => entry.id === id); return entry ? clone(entry) : null; }

  // Phase 3b fix-up 5: durable, repeat-safe cancellation before approval begins.
  cancel(id) {
    this.expire();
    const entry = this.entries.find(entry => entry.id === id);
    if (!entry) throw problem(404, 'approval not found');
    if (entry.status === 'cancelled') return clone(entry);
    if (entry.status !== 'pending') throw problem(409, 'approval is ' + entry.status);
    entry.status = 'cancelled';
    entry.terminalAt = this.now();
    try { this.save(); } catch (error) { entry.status = 'pending'; delete entry.terminalAt; throw error; }
    return clone(entry);
  }

  async decide(id, action, createChat) {
    this.expire();
    const entry = this.entries.find(entry => entry.id === id);
    if (!entry) throw problem(404, 'approval not found');
    if (action !== 'approve' && action !== 'deny') throw problem(400, 'invalid approval action');
    if (entry.status !== 'pending') throw problem(409, 'approval is ' + entry.status);
    entry.status = action === 'deny' ? 'denied' : 'approving';
    entry.decidedAt = this.now();
    try { this.save(); } catch (error) { entry.status = 'pending'; delete entry.decidedAt; throw error; }
    if (action === 'deny') { this.prune(); if (this.dirty) this.save(); return clone(entry); }
    try {
      const chat = await createChat(clone(entry.body), clone(entry.requestedBy));
      entry.status = 'approved';
      entry.chatName = chat.name;
      if (Number.isSafeInteger(chat.createdAt) && chat.createdAt > 0) entry.chatCreatedAt = chat.createdAt;
      entry.terminalAt = this.now();
      this.prune();
      this.save();
      return clone(entry);
    } catch (error) {
      entry.status = 'failed';
      entry.terminalAt = this.now();
      entry.error = 'Chat creation failed; check existing chats before requesting again';
      this.prune();
      this.save();
      throw error;
    }
  }
}

module.exports = { ApprovalsStore, sanitizeBody, TTL_MS, TERMINAL_TTL_MS, MAX_PENDING_PER_ACTOR, MAX_RETAINED_BYTES, MAX_TERMINAL };
