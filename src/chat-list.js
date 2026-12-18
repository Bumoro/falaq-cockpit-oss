// The one chat list behind /m, /chat and /live: which cards exist, what they are called and which
// section they sit in. Each page keeps its own layout.
globalThis.ckList = (() => {
  'use strict';
  const STALE_MS = 10 * 60 * 1000;
  const AGENTS = { claude: 'Claude', codex: 'Codex', ollama: 'Ollama', agy: 'Antigravity', antigravity: 'Antigravity' };
  const SECTIONS = { needs: 'Needs you', active: 'Active', external: 'Not started from Cockpit (view only)', ended: 'Ended' };
  const VIEW_ONLY = 'View only: this session was not started from Cockpit. Open it at the Mac to type.';

  // Only fresh, file-derived liveAgents keep a quiet session "running": the hook's agents[] can get
  // stuck when a SubagentStop is missed.
  function displayState(session) {
    if (!session.state) return 'idle';
    if (session.state === 'running' && Date.now() - session.lastActivityAt > STALE_MS && !(session.liveAgents && session.liveAgents.length)) return 'stale';
    return session.state;
  }
  const STARTUP_QUESTION = 'Waiting at a question in the terminal';
  const promptedThisLaunch = card => Number(card.lastPromptAt) > (Number(card.chat?.resumedAt || card.chat?.createdAt) || 0);
  // Startup dialogs come before this launch's session starts, so a live chat's question wins over no
  // session, Codex's placeholder, or a session last active before this launch (a resumed chat's last run).
  function atStartupQuestion(card) {
    const chat = card.chat;
    if (!chat?.startupQuestion || chat.alive === false || chat.mediated || chat.closed) return false;
    const launch = Number(chat.resumedAt || chat.createdAt) || 0;
    const current = !!card.sessionId && !/^codex-pending-/.test(card.sessionId) && (Number(card.lastActivityAt) || 0) > launch;
    return !current && !promptedThisLaunch(card);
  }
  // The main turn is over but its background agents still run; the chat can be typed into.
  function agentsWorking(card) { return card._d === 'idle' && !!card.liveAgents?.length; }
  // After an approval the state stays needs_you until the tool finishes; an answered chat is not asking.
  function unreadable(card) {
    const askedAt = Number(card.needsYou?.at) || 0, answeredAt = Math.max(Number(card.answered?.at) || 0, Number(card.chat?.answeredAt) || 0);
    return card._d === 'needs_you' && !card.pending && !ended(card) && !atStartupQuestion(card) && !(askedAt > 0 && answeredAt >= askedAt);
  }
  function pageHref(host, path) { return host && !host.local && host.pageUrl ? host.pageUrl + path : ''; }
  function offlineNote(alias) { return alias + ' is offline. It may be asleep.'; }
  // sendInput in chats.js cuts a message here, counted after its line breaks collapse. A mediated (Ollama) chat
  // on this Mac does not go through it and has no limit.
  const MAX_MESSAGE = 4000;
  function tooLong(text) {
    const count = String(text).replace(/[\r\n]+/g, ' ').length;
    return count > MAX_MESSAGE ? `Too long: ${count.toLocaleString('en-US')} of ${MAX_MESSAGE.toLocaleString('en-US')} characters. Shorten it or send it in parts.` : '';
  }
  // One key per filled-in New chat form: sending the same form again after a lost answer reuses the key, and
  // the server answers with the chat it already started. createKey(null) after a success ends that.
  let lastCreate = null;
  function createKey(body) {
    const text = body && JSON.stringify(body);
    if (!text || lastCreate?.text !== text) lastCreate = text ? { text, key: globalThis.crypto?.randomUUID?.() } : null;
    return lastCreate?.key;
  }
  function ended(card) {
    return !atStartupQuestion(card) &&
      (card.chat?.alive === false || ['dead', 'ended'].includes(card._d) || ['dead', 'ended'].includes(card.state));
  }
  function section(card) {
    return ended(card) ? 'ended' : card._d === 'needs_you' || atStartupQuestion(card) ? 'needs' : card.controlled === false ? 'external' : 'active';
  }
  function title(card) {
    if (card.displayTitle) return card.displayTitle;
    const known = card.purposeTitle || card.chat?.title;
    if (known) return known;
    const cwd = String(card.cwd || card.chat?.cwd || '').replace(/\/+$/, '');
    // A session started in the home folder is named after its Mac, not after the user.
    const folder = /^\/(?:Users|home)\/[^/]+$/.test(cwd) ? '' : cwd.split('/').pop();
    const provider = card.provider || 'claude';
    return `${AGENTS[provider] || provider} session · ${folder || card.host || 'this Mac'}`;
  }
  // Exact identity (CK_CHAT marker -> chatName) wins; a live or newer session beats a lingering ended
  // one. The other rules cover chats and providers without the marker.
  function sessionFor(chat, chats, free) {
    const named = free.filter(s => s.chatName && s.chatName === chat.name)
      .sort((a, b) => ((a.state === 'ended') - (b.state === 'ended')) || ((b.lastActivityAt || 0) - (a.lastActivityAt || 0)));
    if (named[0]) return named[0];
    if (chat.provider === 'codex') return free.find(s => !s.chatName && s.provider === 'codex' && s.cwd === chat.cwd);
    if (chat.provider === 'ollama') return chat.alive ? free.find(s => s.provider === 'ollama' && s.context && s.context.model === chat.model) : undefined;
    if (chat.provider === 'agy') {
      const agy = free.filter(s => s.provider === 'antigravity');
      return agy.find(s => s.cwd && (s.cwd === chat.cwd || s.cwd === (chat.requestedCwd || chat.cwd))) ||
        (chat.alive && agy.length === 1 && !chats.some(other => other !== chat && other.provider === 'agy' && other.alive) ? agy[0] : undefined);
    }
    if (chat.provider && chat.provider !== 'claude') return undefined;
    return free.find(s => !s.chatName && (s.provider || 'claude') === 'claude' && s.cwd === chat.cwd && Math.abs((s.startedAt || 0) - chat.createdAt) < 180000);
  }
  // Without peers the rows carry no host, which matches the default host entry.
  function build({ hosts = [{}], sessions = [], chats = [] }) {
    const cards = [];
    const add = card => {
      card._d = displayState(card);
      card.displayTitle = title(card);
      cards.push(card);
    };
    for (const { alias } of hosts) {
      const hostSessions = sessions.filter(s => s.host === alias), hostChats = chats.filter(c => c.host === alias && !c.closed), claimed = new Set();
      for (const chat of hostChats) {
        const session = sessionFor(chat, hostChats, hostSessions.filter(s => !claimed.has(s.sessionId))) || {};
        if (session.sessionId) claimed.add(session.sessionId);
        add({ ...session, host: alias, chat, controlled: true,
          provider: session.provider || chat.provider || 'claude', model: session.model || chat.model,
          cwd: chat.requestedCwd || session.cwd || chat.cwd, state: chat.alive ? (session.state || 'running') : 'dead',
          lastActivityAt: session.lastActivityAt || chat.lastActivityAt || chat.createdAt,
          transcriptPath: session.transcriptPath || chat.transcriptPath, stale: chat.stale === true || session.stale === true });
      }
      for (const session of hostSessions) {
        if (claimed.has(session.sessionId) || (session.chatName && hostChats.some(c => c.name === session.chatName))) continue;
        // A Cockpit chat that is gone from the list and has no pane was closed: its leftover session is not a chat.
        if (/^ck-/.test(session.chatName || '') && session.chatAlive === false) continue;
        add({ ...session, controlled: false });
      }
    }
    return cards.sort(newestFirst);
  }
  function newestFirst(a, b) { return (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0); }
  function waitedSince(card) { return Number(card.needsYou && card.needsYou.at) || Number(card.lastActivityAt) || 0; }
  function topic(card) { return String(card.client || '').trim() || 'Other'; }
  function group(cards) {
    const out = { needs: [], active: [], external: [], ended: [] }, topics = new Map();
    for (const card of [...cards].sort(newestFirst)) out[section(card)].push(card);
    out.needs.sort((a, b) => waitedSince(a) - waitedSince(b));
    for (const card of out.active) topics.set(topic(card), [...(topics.get(topic(card)) || []), card]);
    return { ...out, topics: [...topics].map(([name, list]) => ({ name, cards: list })) };
  }
  function viewOnly(card) { return card.controlled === false || !/^ck-/.test(card.chat?.name || ''); }
  // Another Mac's approvals arrive as 'permission', or as 'choice' when the first option isn't a yes. Only a
  // recognised question dialog carries its text (body); anything else can only be refused from here.
  function peerQuestion(pending) { return pending.kind === 'choice' && !!pending.menuHash && !!String(pending.body || '').trim(); }
  function canResume(card) {
    const c = card && card.chat;
    return !!(card && card.controlled && card.state === 'dead' && c && !c.mediated && (c.provider || 'claude') === 'claude' &&
      (c.profile || 'dev') === 'dev' && (c.transcriptPath || c.pendingPrompt));
  }
  // Claude's own notice (a one-line reply, or a line of the newest screen rows, where the footer is
  // right-aligned), not a conversation that quotes it.
  const SIGNED_OUT = /(?:^|\s{2,})(?:[⎿⏺●]\s*)?(?:Not logged in|Login (?:reached its time limit|expired))\b.{0,40}\/login\b/i;
  function signedOutNote(text, host) {
    return String(text || '').trim().split('\n').slice(-12).some(line => SIGNED_OUT.test(line)) ? `Claude is signed out on ${host || 'this Mac'}. Run /login there.` : '';
  }
  return { SECTIONS, VIEW_ONLY, STARTUP_QUESTION, promptedThisLaunch, atStartupQuestion, agentsWorking, unreadable, pageHref, offlineNote, tooLong, createKey, build, group, section, ended, title, topic, waitedSince, viewOnly, peerQuestion, canResume, signedOutNote };
})();
