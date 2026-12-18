'use strict';

// Transport and scheduling only. HermesEvents atomically persists the merge and
// its source cursor, so failed requests/restarts cannot advance past unseen work.
class PeerEvents {
  constructor({ peers, events, now = Date.now, ownsChat = () => false, log = () => {} }) {
    this.peers = peers;
    this.events = events;
    this.now = now;
    this.ownsChat = ownsChat;
    this.log = log;
    this.schedule = new Map();
    this.inFlight = new Set();
  }

  async tick() {
    this.peers.touch();
    const work = [];
    for (const peer of this.peers.list()) {
      const previous = this.schedule.get(peer.alias);
      if (['auth_error', 'version_mismatch', 'disabled'].includes(peer.status)) {
        this.schedule.set(peer.alias, { status: peer.status, next: 0 });
        continue;
      }
      if (this.inFlight.has(peer.alias)) continue;
      if (previous?.status === peer.status && this.now() < previous.next) continue;
      this.schedule.set(peer.alias, { status: peer.status, next: this.now() + (peer.status === 'online' ? 15000 : 60000) });
      this.inFlight.add(peer.alias);
      work.push(this._pull(peer.alias).catch(() => { this.log('EVENTS_PEER_PULL_FAILED'); }).finally(() => this.inFlight.delete(peer.alias)));
    }
    await Promise.all(work);
  }

  async _pull(alias) {
    const cursor = this.events.state.peerCursors?.[alias];
    const query = { since: cursor?.seq || 0, limit: 50, ...(cursor?.epoch ? { epoch: cursor.epoch } : {}) };
    const response = await this.peers.request(alias, { route: '/api/events-hermes', query, timeoutMs: 5000 });
    if (response.status === 409 && response.body?.error === 'cursor ahead') {
      this.events.mergePeer(alias, { epoch: response.body.epoch, cursor: response.body.latestSeq, events: [], gap: { reason: 'cursor_ahead' } });
    } else if (response.status === 200) {
      const body = response.body;
      if (!body || !Array.isArray(body.events) || body.events.length > 50) throw new TypeError('invalid peer response');
      let remaining;
      const normalize = (entry, depth = 0) => {
        if (--remaining < 0) throw new RangeError('peer expansion limit exceeded');
        if (depth > 8) throw new RangeError('peer expansion limit exceeded');
        if (!entry || typeof entry !== 'object') return entry;
        if (entry.type === 'digest') return { ...entry, data: { ...entry.data,
          events: (Array.isArray(entry.data?.events) ? entry.data.events : []).map(event => normalize(event, depth + 1)),
          overflowEvents: (Array.isArray(entry.data?.overflowEvents) ? entry.data.overflowEvents : []).map(event => normalize(event, depth + 1)),
        } };
        if (entry.type?.startsWith('chat.')) return { ...entry, owner: this.ownsChat(alias, entry.chat) ? 'hermes' : 'other' };
        return entry;
      };
      this.events.mergePeer(alias, { ...body, events: body.events.map(event => { remaining = 500; return normalize(event); }) });
    } else throw new Error('peer request failed');
  }
}

module.exports = { PeerEvents };
