// The chat list of /new on top of the shared chat-list.js: Needs you first with a count, then Active by
// topic, then folded View only, Ended and Closed. Other Macs' rows carry their name and open read-only.
globalThis.CkList = (() => {
  'use strict';
  const { esc } = Ck;
  const LABEL = { needs: 'Needs you', working: 'Working', idle: 'Waiting for you', ended: 'Ended', viewonly: 'View only', offline: 'Offline', closed: 'Closed',
    starting: 'Starting' };
  const QUESTION = ckList.STARTUP_QUESTION, { promptedThisLaunch } = ckList;

  const hostsOf = fleet => (fleet && Array.isArray(fleet.hosts) ? fleet.hosts : []);
  function localMac(fleet) { return hostsOf(fleet).find(h => h.local)?.alias || globalThis.CkStore?.mac() || 'This Mac'; }
  function macs(fleet) { return hostsOf(fleet).map(h => ({ alias: h.alias, local: !!h.local, online: h.local || h.status === 'online' })); }

  function permissionLine(p) {
    const target = String(p.displayCommand || '').trim();
    return !target ? 'Wants your OK to continue' : /^[~/]\S*\.[\w-]+$/.test(target) ? 'Wants to edit ' + target.split('/').pop() : 'Asks to run a command';
  }
  // Before its first prompt a chat is starting, at a question, or waiting, never working. Only Claude
  // hooks and Codex rollouts count hand-typed prompts, so only they can be judged by that count.
  function startup(card) {
    const chat = card?.chat;
    if (!chat || chat.mediated || chat.closed) return '';
    if (ckList.atStartupQuestion(card)) return 'question';
    // 'stale' is a running session that went quiet.
    if (!['running', 'stale'].includes(card._d)) return '';
    // Once a prompt of this launch arrived (typed in the terminal, say), the session's own state rules.
    if (promptedThisLaunch(card)) return '';
    if (chat.promptUndelivered) return 'idle';
    if (chat.pendingPrompt) return 'starting';
    const counted = ['claude', 'codex'].includes(card.provider || chat.provider || 'claude');
    // A resumed chat keeps its last run's prompt fields; with no prompt this launch it is waiting, not working.
    if (chat.resumedAt) return counted ? 'idle' : '';
    return counted && !chat.firstPromptSentAt && !card.promptCount && !card.lastPromptAt && !card.lastPrompt ? 'idle' : '';
  }
  function preview(card, start = startup(card)) {
    if (start === 'question') return QUESTION;
    const p = card._d === 'needs_you' && card.pending;
    if (p) {
      if (p.questions?.length) return p.questions.length === 1 ? p.questions[0].text : `${p.questions.length} questions for you`;
      if (p.kind === 'permission') return permissionLine(p);
      const q = String(p.questionBody || p.title || '').trim();
      if (q && q !== 'Choose an option') return q;
    }
    if (card.chat?.promptUndelivered && !promptedThisLaunch(card)) return 'First message not sent';
    // A notification is only news while the chat still needs you; after an answer it is stale.
    const note = card._d === 'needs_you' ? card.lastNotification || card.needsYou : null;
    return note?.message || (card.lastPrompt ? 'You: ' + card.lastPrompt : '');
  }
  function count(card, start) {
    if (start === 'question') return 1;
    if (ckList.section(card) !== 'needs') return 0;
    return Math.max(1, card.pending?.questions?.length || Number(card.questionCount) || 0);
  }
  function lamp(row) {
    if (row.kind === 'closed') return 'ended';
    if (row.offline) return 'offline';
    if (row.section === 'needs') return 'needs';
    if (row.section === 'ended') return 'ended';
    if (row.section === 'external') return 'viewonly';
    return row.startup || (row.card?._d === 'running' || (row.card && ckList.agentsWorking(row.card)) ? 'working' : 'idle');
  }
  function keyOf(card, local) {
    if (card.controlled === false || !card.chat?.name) return 's-' + String(card.sessionId || '').replace(/[^A-Za-z0-9._-]/g, '');
    return local ? card.chat.name : card.chat.name + '@' + card.host;
  }

  function cardsOf({ chats, sessions, fleet }) {
    return hostsOf(fleet).length ? ckList.build(fleet) : ckList.build({ sessions: sessions || [], chats: chats || [] });
  }
  function rows({ chats, sessions, approvals, fleet, closed = [], keepRequests = new Set() }) {
    const here = localMac(fleet), hosts = hostsOf(fleet), out = [];
    for (const card of cardsOf({ chats, sessions, fleet })) {
      const local = !card.host || hosts.some(h => h.alias === card.host && h.local);
      const host = hosts.find(h => h.alias === card.host);
      const start = startup(card);
      const row = { kind: 'chat', card, key: keyOf(card, local), title: ckList.title(card), mac: local ? here : card.host, local, startup: start,
        readOnly: !local || ckList.viewOnly(card), offline: !local && !!host && host.status !== 'online',
        section: ckList.section(card), pageHref: local || !card.chat?.name ? '' : ckList.pageHref(host, '/new' + CkRouter.chatPath(card.chat.name)), topic: ckList.topic(card), count: count(card, start), preview: preview(card, start), at: Number(card.lastActivityAt) || 0 };
      row.state = lamp(row);
      row.canResume = local && !row.readOnly && ckList.canResume(card);
      // As on /m: Codex and Antigravity have no transcript this page can read, so their chat is the screen.
      row.screenOnly = local && !row.readOnly && (card.provider || card.chat?.provider || 'claude') !== 'claude' && !card.chat?.mediated;
      out.push(row);
    }
    for (const entry of approvals?.approvals || []) {
      const waiting = ['pending', 'approving'].includes(entry.status), failed = entry.status === 'failed' && keepRequests.has(entry.id);
      if (!waiting && !failed) continue;
      out.push({ kind: 'request', entry, key: 'req-' + entry.id, title: entry.body?.title || 'Start a new chat', mac: here, local: true, readOnly: false,
        section: 'needs', state: waiting ? 'needs' : 'idle', count: waiting ? 1 : 0, preview: waiting ? 'Asks to start a chat' : "Couldn't start: " + (entry.error || 'the chat did not start'),
        at: Number(entry.createdAt) || Date.parse(entry.createdAt) || 0, topic: 'Other' });
    }
    for (const chat of closed.filter(c => c.closed)) {
      out.push({ kind: 'closed', chat, key: chat.name, title: chat.title || chat.name, mac: here, local: true, readOnly: true,
        section: 'closed', state: 'ended', count: 0, canResume: false, preview: 'Closed', at: Number(chat.lastActivityAt || chat.createdAt) || 0, topic: 'Other' });
    }
    return out;
  }

  // A chat's colour comes from its folder path, or its name when the folder is HOME or missing: the same on every device, no storage.
  const HOME_DIR = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root)?\/?$/;
  function hue(row) {
    const cwd = (row.card?.cwd || row.card?.chat?.cwd || row.chat?.cwd || '').replace(/\/+$/, '');
    const key = (!HOME_DIR.test(cwd) && cwd) || row.card?.chat?.name || row.chat?.name || row.key || '';
    let h = 0;
    for (const c of key) h = (h * 31 + c.codePointAt(0)) >>> 0;
    return h % 12;
  }
  function rowHtml(row, open) {
    const dim = row.offline || ['ended', 'closed'].includes(row.section);
    const who = [row.mac, row.readOnly && !row.local ? 'read only' : '', row.preview].filter(Boolean).join(' · ');
    return `<a class="row${row.count ? ' needs' : ''}${dim ? ' dim' : ''}" href="${CkRouter.chatPath(row.key)}" data-key="${esc(row.key)}"${row.readOnly ? ' data-readonly' : ''}${open === row.key ? ' aria-current="true"' : ''} style="--chat:var(--hue-${hue(row)})">`
      + `<i class="lamp ${row.state}"></i><span><span class="sr">${LABEL[row.state]}: </span><span class="rt" dir="auto">${esc(row.title)}</span>`
      + `<span class="rp" dir="auto">${esc(who)}</span></span><span class="rm"><time>${esc(Ck.ago(row.at))}</time>`
      + (row.count ? `<span class="badge" aria-label="${row.count} waiting for you">${row.count}</span>` : '') + '</span></a>';
  }
  const folded = new Set();
  function fold(id, label, list, open) {
    if (!list.length) return '';
    return `<details class="fold" data-fold="${id}"${folded.has(id) ? ' open' : ''}><summary class="sec">${label}<span class="count">${list.length}</span></summary>${list.map(r => rowHtml(r, open)).join('')}</details>`;
  }
  function group(all) {
    const by = section => all.filter(r => r.section === section).sort((a, b) => b.at - a.at);
    const needs = all.filter(r => r.section === 'needs').sort((a, b) => (a.card ? ckList.waitedSince(a.card) : a.at) - (b.card ? ckList.waitedSince(b.card) : b.at));
    const active = by('active'), topics = new Map();
    for (const row of active) topics.set(row.topic, [...(topics.get(row.topic) || []), row]);
    return { needs, topics: [...topics], external: by('external'), ended: by('ended'), closed: by('closed') };
  }
  function chipsHtml(fleet, filterMac) {
    const list = macs(fleet);
    if (list.length < 2) return '';
    return `<div class="chips" role="group" aria-label="Show chats from"><button type="button" class="chip" data-filter="" aria-pressed="${!filterMac}">All</button>`
      + list.map(m => `<button type="button" class="chip" data-filter="${esc(m.alias)}" aria-pressed="${filterMac === m.alias}"><i class="dot${m.online ? '' : ' off'}"></i>${esc(m.alias)}${m.online ? '' : '<span class="sr"> (offline)</span>'}</button>`).join('') + '</div>';
  }
  function render(container, { chats, sessions, approvals, fleet, closed, keepRequests, filterMac = '', open = '', extra = '' } = {}) {
    const all = rows({ chats, sessions, approvals, fleet, closed, keepRequests }).filter(r => !filterMac || r.mac === filterMac);
    const g = group(all), total = g.needs.reduce((n, r) => n + r.count, 0);
    const body = (g.needs.length ? `<div class="sec need">Needs you <span class="badge">${total}</span></div>${g.needs.map(r => rowHtml(r, open)).join('')}` : '')
      + extra
      + (g.topics.length ? '<div class="sec">Active</div>' + g.topics.map(([name, list]) => `<div class="topic" dir="auto">${esc(name)}</div>${list.map(r => rowHtml(r, open)).join('')}`).join('') : '')
      + fold('external', 'View only · started outside Cockpit', g.external, open) + fold('ended', 'Ended', g.ended, open) + fold('closed', 'Closed', g.closed, open);
    const html = '<div class="list-head"><h1>Chats</h1></div>' + chipsHtml(fleet, filterMac)
      + `<div class="rows" id="ck-rows">${body || '<p class="lede">No chats on this Mac yet. Start one with <b>New chat</b>.</p>'}</div>`;
    if (container.ckHtml !== html) { container.innerHTML = html; container.ckHtml = html; }
    return { total, rows: all };
  }
  function remember(details) { if (details.open) folded.add(details.dataset.fold); else folded.delete(details.dataset.fold); }

  return { LABEL, QUESTION, rows, render, remember, localMac, macs, preview, permissionLine, hue };
})();
