'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// One linear normalization pass; hash only, never persist prompt text.
function promptHash(value, { transcript = false } = {}) {
  let text = String(value);
  if (text.length > 1024 * 1024) return null;
  if (transcript) {
    // Claude 2.1.292 stores a bracketed paste inside this exact envelope.
    // Only transcript comparisons unwrap it; ledger request hashes stay literal.
    const opening = /^\n\n<pasted_content id="([a-f0-9]{4})">\n/.exec(text);
    if (opening) {
      const closing = '\n</pasted_content id="' + opening[1] + '">\n';
      if (text.endsWith(closing)) {
        const content = text.slice(opening[0].length, -closing.length);
        // Multiple/nested pastes or extra text must never inherit one prompt's provenance.
        if (!content.includes('<pasted_content') && !content.includes('</pasted_content')) text = content;
      }
    }
  }
  const lines = []; let line = '', trailing = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r' && text[i + 1] === '\n') continue;
    if (ch === '\n') { lines.push(line); line = ''; trailing = ''; continue; }
    if (ch.trim() === '') trailing += ch;
    else { line += trailing + ch; trailing = ''; }
  }
  lines.push(line);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16);
}
const RESERVATION_TTL_MS = 10 * 60 * 1000;
const key = row => JSON.stringify([row.actorId, row.host, row.chat]);
const failed = status => ['failed', 'denied', 'expired', 'released', 'cancelled'].includes(status);
class HermesLedger {
  constructor({ stateDir, now = Date.now, maxBytes = 2 * 1024 * 1024, keep = 2, deferRecovery = false }) {
    this.file = path.join(stateDir, 'hermes-ledger.jsonl');
    this.now = now; this.maxBytes = maxBytes; this.keep = keep; this._rows = [];
    // Only reservations created by this instance can still be in flight after a read.
    // Keep this provenance in memory so disk-loaded rows are immediately recoverable.
    this._createdReservations = new Set();
    for (let n = keep; n >= 0; n--) {
      try {
        const file = this.file + (n ? '.' + n : '');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error('Hermes ledger must be a regular 0600 file');
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          let row; try { row = JSON.parse(line); } catch (_) { continue; }
          if (row.v === 1 && typeof row.actorId === 'string' && Number.isFinite(row.ts)) this._rows.push(row);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!deferRecovery) this.recoverReservations();
  }
  // A registry read failure must never be mistaken for proof that a launch did not start.
  recoverReservations(chats, active = new Set(), approvals) {
    if (!chats) {
      try { chats = JSON.parse(fs.readFileSync(path.join(path.dirname(this.file), 'chats.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; chats = []; }
      if (!Array.isArray(chats)) throw new Error('chats.json is not an array');
    }
    if (!approvals) {
      try { approvals = JSON.parse(fs.readFileSync(path.join(path.dirname(this.file), 'approvals.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; approvals = []; }
      if (!Array.isArray(approvals)) throw new Error('approvals.json is not an array');
    }
    for (const row of this.accounting()) {
      if (typeof row.reservationId !== 'string' || row.chat || row.queueId || active.has(row.reservationId)) continue;
      const chat = chats.find(chat => (chat.host || 'mini') === row.host && chat.name?.startsWith('ck-h-') &&
        chat.createdBy?.scope === 'hermes' && chat.createdBy.id === row.actorId && chat.createdBy.reservationId === row.reservationId);
      if (chat) this.append({ actorId: row.actorId, host: row.host, kind: 'create', reservationId: row.reservationId, chat: chat.name, status: 'started' });
      else if (row.status !== 'reserved') continue;
      else if (row.approvalId && approvals.some(entry => entry.id === row.approvalId && entry.requestedBy?.scope === 'hermes' && entry.requestedBy.id === row.actorId && ['pending', 'approving'].includes(entry.status))) this.append({ actorId: row.actorId, host: row.host, kind: 'approval', reservationId: row.reservationId, approvalId: row.approvalId, status: 'pending' });
      else if (!this._createdReservations.has(row.reservationId) || this.now() - row.ts >= RESERVATION_TTL_MS) this.append({ actorId: row.actorId, host: row.host, kind: 'create', reservationId: row.reservationId, status: 'released', reason: 'interrupted' });
    }
  }
  entries() { return this._rows.map(row => ({ ...row, ...(row.promptHashes ? { promptHashes: [...row.promptHashes] } : {}) })); }
  ownership() {
    const owned = new Map();
    for (const row of this._rows) {
      if (!row.chat) continue;
      const id = key(row);
      if ((row.kind === 'create' && !row.accounting && !failed(row.status) && row.status !== 'reserved') || (row.kind === 'owned_snapshot' && !row.accounting)) {
        const prior = owned.get(id);
        owned.set(id, { actorId: row.actorId, host: row.host, chat: row.chat, status: row.status || 'started', promptHashes: row.promptHashes || prior?.promptHashes || [] });
      }
      const item = owned.get(id);
      if (item && row.kind === 'prompt' && row.promptHash && row.status === 'sent') item.promptHashes = [...new Set([...item.promptHashes, row.promptHash])].slice(-50);
      if (item && ['ended', 'resumed'].includes(row.status)) item.status = row.status;
    }
    return owned;
  }
  owns(actorId, host, chat) { return this.ownership().has(key({ actorId, host, chat })); }
  promptHashes(actorId, host, chat) {
    let hashes = [];
    for (const row of this._rows) {
      if (row.actorId !== actorId || row.host !== host || row.chat !== chat) continue;
      if (row.kind === 'owned_snapshot' && !row.accounting) hashes = row.promptHashes || [];
      if (row.kind === 'prompt' && row.status === 'sent' && row.promptHash) hashes = [...new Set([...hashes, row.promptHash])].slice(-50);
    }
    return hashes;
  }
  liveChats() { return [...this.ownership().values()].filter(row => row.status !== 'ended'); }
  accounting() {
    const accounts = new Map(), aliases = new Map(), accountingTimestamps = new Map();
    for (const row of this._rows) {
      if (!['create', 'approval', 'queued'].includes(row.kind) && !row.accounting) continue;
      const ids = [row.reservationId, row.approvalId, row.queueId, row.chat && key(row)].filter(Boolean);
      if (!ids.length) continue;
      const known = ids.map(value => aliases.get(value)).find(Boolean);
      if (!known && row.kind === 'queued' && !row.reservationId) continue;
      const id = known || ids[0];
      for (const value of ids) aliases.set(value, id);
      const prior = accounts.get(id);
      // Before rotation, use the original event timestamp. Once snapshots exist,
      // only accounting rows establish it; retained approval rows have their own age.
      if (row.accounting) accountingTimestamps.set(id, Math.min(accountingTimestamps.get(id) ?? row.ts, row.ts));
      accounts.set(id, { ...prior, ...row, ...(prior?.chat && failed(row.status) ? { status: prior.status } : {}),
        ts: accountingTimestamps.get(id) ?? prior?.ts ?? row.ts });
    }
    return [...accounts.values()];
  }
  todayCreates() {
    const start = new Date(this.now()); start.setHours(0, 0, 0, 0);
    return this.accounting().filter(row => row.ts >= start.getTime() && row.ts <= this.now() && !failed(row.status)).length;
  }
  pendingCreates() { return this.accounting().filter(row => !row.chat && !failed(row.status)).length; }
  append(entry) {
    if (!entry || typeof entry.actorId !== 'string' || !['mini', 'laptop'].includes(entry.host) || !['create', 'approval', 'queued', 'first_prompt', 'prompt', 'owned_snapshot'].includes(entry.kind)) throw new Error('invalid Hermes ledger entry');
    const allowed = ['actorId','host','kind','chat','approvalId','queueId','reservationId','promptHash','promptHashes','status','accounting','reason'];
    const row = { v: 1, ts: this.now() };
    for (const field of allowed) if (entry[field] !== undefined) row[field] = entry[field];
    const line = JSON.stringify(row) + '\n';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    let size = 0;
    try { const stat = fs.lstatSync(this.file); if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error('Hermes ledger must be a regular 0600 file'); size = stat.size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (size && size + Buffer.byteLength(line) > this.maxBytes) this.rotate();
    fs.appendFileSync(this.file, line, { mode: 0o600 }); this._rows.push(row);
    if (row.kind === 'create' && row.status === 'reserved' && typeof row.reservationId === 'string') this._createdReservations.add(row.reservationId);
    return row;
  }
  rotate() {
    const snapshots = this.liveChats().map(row => ({ v: 1, ts: this.now(), ...row, kind: 'owned_snapshot' }));
    const start = new Date(this.now()); start.setHours(0, 0, 0, 0);
    const accounts = this.accounting().filter(row => row.ts >= start.getTime() || (!row.chat && !failed(row.status))).map(row => ({ ...row, accounting: true }));
    // Accounting keeps the reservation's timestamp. Retain the actual pending
    // approval row separately so bounded peer 404 release uses approval age.
    const pendingApprovals = new Map(), pendingPrompts = new Map();
    const pendingIds = new Set(accounts.filter(row => row.approvalId && !row.chat && !failed(row.status))
      .map(row => JSON.stringify([row.actorId, row.host, row.approvalId])));
    for (const row of this._rows) {
      const id = JSON.stringify([row.actorId, row.host, row.approvalId]);
      if (row.host === 'laptop' && row.chat && row.promptHash) {
        const promptId = JSON.stringify([row.actorId, row.chat, row.promptHash]);
        if (row.kind === 'first_prompt' && row.status === 'pending') pendingPrompts.set(promptId, row);
        else if ((row.kind === 'prompt' && row.status === 'sent') ||
            (row.kind === 'first_prompt' && row.status === 'failed')) pendingPrompts.delete(promptId);
      }
      if (pendingIds.has(id) && row.kind === 'approval' && !row.accounting && row.status === 'pending') pendingApprovals.set(id, row);
    }
    for (let n = this.keep; n >= 1; n--) {
      try { fs.renameSync(this.file + (n === 1 ? '' : '.' + (n - 1)), this.file + '.' + n); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    fs.writeFileSync(this.file, snapshots.concat([...pendingApprovals.values()], [...pendingPrompts.values()], accounts).map(row => JSON.stringify(row) + '\n').join(''), { mode: 0o600, flag: 'wx' });
    // Drop expired history exactly when it leaves the retained segments.
    const reread = new HermesLedger({ stateDir: path.dirname(this.file), now: this.now, maxBytes: this.maxBytes, keep: this.keep, deferRecovery: true });
    this._rows = reread._rows;
  }
}
module.exports = { HermesLedger, promptHash };
