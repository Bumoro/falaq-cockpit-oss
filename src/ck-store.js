// The page's one source of data: cached JSON per topic, refreshed when /api/stream names a change,
// or every few seconds while the stream is down.
globalThis.CkStore = (() => {
  'use strict';
  const URLS = { chats: '/api/chats', sessions: '/api/sessions', approvals: '/api/approvals', fleet: '/api/fleet' };
  const POLL_MS = 5000, POLL_AFTER_MS = 5000, RETRY_MS = [1000, 2000, 5000, 10000], SESSIONS_MS = 30000, RETRY_READ_MS = 3000;
  const values = new Map(), listeners = new Map(), loads = new Map(), chatPaths = new Map();
  let token = '', tokenPending = null, watched = '', stream = null, state = 'connecting', started = false, noPeers = false, paused = false, syncing = 0, mac = '';
  let retries = 0, retryTimer = null, failed = new Map(), fallbackTimer = null, pollTimer = null, sessionsTimer = null;

  function emit(topic, value) {
    for (const fn of [...(listeners.get(topic) || [])]) {
      try { fn(value); } catch (error) { console.error('CkStore listener for ' + topic, error); }
    }
  }
  function setStatus(next) { if (state !== next) { state = next; emit('status', next); } }
  function topics() { return [...Object.keys(URLS), ...(watched ? ['chat:' + watched] : [])]; }

  function freshToken() {
    if (!tokenPending) tokenPending = fetch('/api/token', { cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
      .then(value => { token = value; return value; })
      .finally(() => { tokenPending = null; });
    return tokenPending;
  }
  async function getJson(url) {
    if (!token) await freshToken();
    let response = await fetch(url, { headers: { 'x-cockpit-token': token }, cache: 'no-store' });
    if (response.status === 403) response = await fetch(url, { headers: { 'x-cockpit-token': await freshToken() }, cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }

  function transcriptPath(name) {
    const chat = (values.get('chats') || []).find(c => c.name === name);
    if (chat?.transcriptPath) return chat.transcriptPath;
    const sessions = (values.get('sessions') || []).filter(s => s.chatName === name && s.transcriptPath);
    sessions.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    return sessions[0]?.transcriptPath || '';
  }
  function topicUrl(topic) {
    if (URLS[topic]) return URLS[topic];
    const name = topic.slice('chat:'.length), file = transcriptPath(name);
    chatPaths.set(name, file);
    return `/api/chats/${encodeURIComponent(name)}/messages` + (file ? '?path=' + encodeURIComponent(file) : '');
  }
  // A turn is known by its first block id; the server's window of recent turns slides forward.
  const turnKey = turn => turn?.blocks?.find(block => block.id)?.id || JSON.stringify([turn?.role, turn?.ts, turn?.blocks?.[0]]);
  function mergeTurns(old, fresh) {
    const unique = [...new Map(fresh.map(turn => [turnKey(turn), turn])).values()];
    if (!Array.isArray(old) || !unique.length) return unique;
    const at = old.findIndex(turn => turnKey(turn) === turnKey(unique[0]));
    const keys = new Set(unique.map(turnKey));
    return [...(at > 0 ? old.slice(0, at) : []).filter(turn => !keys.has(turnKey(turn))), ...unique];
  }
  async function load(topic) {
    if (topic.startsWith('chat:')) {
      await Promise.all(['chats', 'sessions'].filter(known => !values.has(known)).map(known => (loads.get(known)?.running || refresh(known)).catch(() => {})));
    }
    let data;
    try { data = await getJson(topicUrl(topic)); }
    catch (error) { if (topic === 'fleet') noPeers = error.message === '404'; throw error; }
    if (topic === 'fleet') noPeers = false;
    const value = topic.startsWith('chat:') && Array.isArray(data) ? mergeTurns(values.get(topic), data) : data;
    values.set(topic, value);
    emit(topic, value);
    if (!paused && (topic === 'chats' || topic === 'sessions')) { refreshFleetWithLocal(); refreshWatchedChatIfMoved(); }
    return value;
  }
  function refreshFleetWithLocal() {
    if (!noPeers && !pollTimer && !syncing && !loads.get('fleet')?.running) refresh('fleet').catch(() => null);
  }
  function refreshWatchedChatIfMoved() {
    if (watched && chatPaths.has(watched) && chatPaths.get(watched) !== transcriptPath(watched)) refresh('chat:' + watched).catch(() => null);
  }
  function retryFailedReadWithBackoff(topic, failedNow) {
    const entry = failed.get(topic);
    if (!failedNow) { if (entry) { clearTimeout(entry.timer); failed.delete(topic); } return; }
    if (entry?.timer || paused) return;
    const delay = Math.min(entry ? entry.delay * 2 : RETRY_READ_MS, 30000);
    failed.set(topic, { delay, timer: setTimeout(() => {
      if (!topics().includes(topic)) return failed.delete(topic);
      failed.get(topic).timer = null;
      refresh(topic).catch(() => null);
    }, delay) });
  }
  // At most one fetch in flight per topic and one queued behind it; more requests join the queued one.
  function refresh(topic) {
    const slot = loads.get(topic) || {};
    loads.set(topic, slot);
    if (!slot.running) {
      slot.running = load(topic).then(value => { retryFailedReadWithBackoff(topic, false); return value; },
        error => { retryFailedReadWithBackoff(topic, !(topic === 'fleet' && noPeers)); throw error; }).finally(() => {
        slot.running = null;
        const next = slot.queued;
        slot.queued = null;
        if (next && paused) next.resolve(values.get(topic) ?? null);
        else if (next) refresh(topic).then(next.resolve, next.reject);
      });
      return slot.running;
    }
    if (!slot.queued) {
      slot.queued = {};
      slot.queued.promise = new Promise((resolve, reject) => Object.assign(slot.queued, { resolve, reject }));
    }
    return slot.queued.promise;
  }
  function refreshAll() {
    syncing++;
    return Promise.all(topics().map(topic => refresh(topic).catch(() => null))).finally(() => { syncing--; });
  }

  function stopPolling() {
    clearTimeout(fallbackTimer); clearInterval(pollTimer);
    fallbackTimer = pollTimer = null;
  }
  function startPolling() {
    fallbackTimer = null;
    setStatus('polling');
    refreshAll();
    pollTimer = setInterval(refreshAll, POLL_MS);
  }
  function open() {
    clearTimeout(retryTimer);
    retryTimer = null;
    if (stream) stream.close();
    const source = new EventSource('/api/stream' + (watched ? '?chat=' + encodeURIComponent(watched) : ''));
    stream = source;
    if (!pollTimer && !fallbackTimer) fallbackTimer = setTimeout(startPolling, POLL_AFTER_MS);
    source.addEventListener('hello', event => {
      if (stream !== source) return;
      try { mac = String(JSON.parse(event.data).mac || ''); } catch (_) {}
      retries = 0;
      stopPolling();
      setStatus('live');
      clearInterval(sessionsTimer);
      // Codex writes its own rollout outside the session directory monitored by the stream.
      let elapsed = 0;
      sessionsTimer = setInterval(() => {
        elapsed += POLL_MS;
        const openCodex = watched && values.get('chats')?.some(c => c.name === watched && c.provider === 'codex' && c.alive);
        if (!openCodex && elapsed < SESSIONS_MS) return;
        elapsed = 0;
        refresh('sessions').catch(() => null);
      }, POLL_MS);
      refreshAll();
    });
    source.addEventListener('change', event => {
      if (stream !== source) return;
      let topic;
      try { topic = JSON.parse(event.data).topic; } catch (_) { return; }
      if (topics().includes(topic)) refresh(topic).catch(() => null);
    });
    source.onerror = () => {
      if (stream !== source) return;
      source.close();
      stream = null;
      clearInterval(sessionsTimer);
      if (state !== 'polling') setStatus('reconnecting');
      retryTimer = setTimeout(open, RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
    };
  }
  // Plain-HTTP localhost allows 6 connections per host; a hidden tab gives its stream back.
  function pause() {
    paused = true;
    if (stream) stream.close();
    stream = null;
    clearTimeout(retryTimer); clearInterval(sessionsTimer);
    retryTimer = sessionsTimer = null;
    for (const entry of failed.values()) clearTimeout(entry.timer);
    failed.clear();
    stopPolling();
  }
  function resume() {
    paused = false;
    setStatus('connecting');
    open();
  }
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (!started) return;
    if (document.hidden) pause(); else if (!stream) resume();
  });
  function start({ chat = '' } = {}) {
    if (started && chat === watched) return;
    const first = !started;
    started = true;
    watched = chat;
    if (globalThis.document?.hidden) { paused = true; return; }
    if (first) return resume();
    open();
    if (chat && state !== 'live') refresh('chat:' + chat).catch(() => null);
  }
  function on(topic, fn) {
    if (!listeners.has(topic)) listeners.set(topic, new Set());
    listeners.get(topic).add(fn);
    return () => listeners.get(topic).delete(fn);
  }
  return { start, get: topic => values.get(topic) ?? null, on, refresh, status: () => state,
    token: () => token ? Promise.resolve(token) : freshToken(), mac: () => mac };
})();
