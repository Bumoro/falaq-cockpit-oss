// Puts /new together: the store's data into the list, the open chat, New chat and More, on every route.
globalThis.CkApp = (() => {
  'use strict';
  const { esc, enc } = Ck;
  const $ = s => document.querySelector(s);
  const state = { route: CkRouter.parse(''), rows: [], filterMac: '', open: null, mode: 'chat', composer: null, terminal: null, files: null, filesPath: null, acting: false, peerTurns: new Map(), peerAt: new Map(), duplicates: 0, closed: [] };
  let closedLoading = null, openNames = null;
  let scheduled = false, moreTimer = null;

  const data = () => ({ chats: CkStore.get('chats'), sessions: CkStore.get('sessions'), approvals: CkStore.get('approvals'), fleet: CkStore.get('fleet'), closed: state.closed });
  function fetchClosedChats() {
    closedLoading ||= Ck.call('/api/chats?closed=1').then(r => { if (r.ok && Array.isArray(r.body)) { state.closed = r.body.filter(c => c.closed); schedule(); } }).finally(() => { closedLoading = null; });
  }
  const rowFor = key => state.rows.find(r => r.key === key);
  function pendingOf(card) { return card && card._d === 'needs_you' && card.pending ? card.pending : null; }
  function currentPending(name) { return pendingOf(state.rows.find(r => r.local && !r.readOnly && r.card?.chat?.name === name)?.card); }
  CkCards.onChange = () => schedule();

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    (globalThis.requestAnimationFrame || setTimeout)(() => { scheduled = false; renderAll(); });
  }
  function renderAll() {
    renderList();
    if (state.route.view === 'chats') renderChat();
    else if (state.route.view === 'more') paintMore();
    else CkNewChat.update($('#ck-main'), newChatContext());
  }

  function renderList() {
    const list = $('#ck-list'), rowsEl = $('#ck-rows'), top = rowsEl ? rowsEl.scrollTop : 0;
    const extra = state.duplicates ? `<a class="row" href="#/more"><i class="lamp idle"></i><span><span class="rt">Duplicate work found</span><span class="rp">Two chats look like the same task · see More</span></span><span class="rm"></span></a>` : '';
    const keepRequests = CkCards.decidedRequests();
    CkList.render(list, { ...data(), keepRequests, filterMac: state.filterMac, open: state.route.chat, extra });
    state.rows = CkList.rows({ ...data(), keepRequests });
    const total = state.rows.reduce((n, r) => n + r.count, 0);
    $('#ck-rows').scrollTop = top;
    $('#ck-nav-badge').textContent = total || '';
    document.title = (total ? `(${total}) ` : '') + 'Cockpit';
  }

  function chatSkeleton(key) {
    return `<section class="thread" data-key="${esc(key)}" data-mode="chat" aria-label="Conversation">
<header class="th"><a class="back" href="#/chats" aria-label="Back to chats">${Ck.icon('left')}Chats</a><div class="th-t"><h2 data-part="title"></h2><p data-part="sub"></p></div>
<details class="menu" data-part="menu"><summary aria-label="More actions">${Ck.icon('more')}</summary><div data-part="menu-items"></div></details></header>
<div class="modebar" data-part="modebar" hidden><button type="button" class="btn quiet" data-act="chat">${Ck.icon('left')}Back to chat</button><b data-part="modename"></b></div>
<div class="banner" data-part="banner" role="status" hidden></div>
<div class="scroll" data-part="scroll"><div class="col" data-part="col" aria-live="polite"></div></div>
<div class="term" data-part="term"></div><div class="files" data-part="files"></div><div class="page details" data-part="details"></div>
<div class="endbar" data-part="endbar" hidden></div><div class="composer" data-part="composer" hidden></div></section>`;
  }
  const part = name => $(`#ck-main [data-part="${name}"]`);
  function teardown() {
    state.terminal?.destroy();
    state.composer = state.terminal = state.files = state.filesPath = null;
    state.open = null;
  }

  function chatState(row) {
    const card = row.card || {}, chat = card.chat || row.chat || {};
    const ended = row.kind === 'closed' || ckList.ended(card), agent = { claude: 'Claude', codex: 'Codex', ollama: 'Ollama', agy: 'Antigravity', antigravity: 'Antigravity' }[card.provider || chat.provider || 'claude'] || 'Claude';
    const startup = row.startup || '';
    return { key: row.key, name: chat.name || '', card, agent, mac: row.mac, ended, canResume: !!row.canResume, screenOnly: !!row.screenOnly, readOnly: row.readOnly, pageHref: row.pageHref || '', offline: !!row.offline,
      viewOnly: row.section === 'external', working: card._d === 'running' && !startup, startup, since: Number(card.lastPromptAt) || Number(chat.firstPromptSentAt) || 0,
      undelivered: chat.promptUndelivered ? String(chat.pendingPrompt || '') : null,
      // Once a prompt of this launch arrived the input box has moved on; keep only the copyable alert.
      inBox: /prompt (?:may be )?left in input box$/.test(chat.promptUndeliveredReason || '') && !(Number(card.lastPromptAt) > (Number(chat.resumedAt || chat.createdAt) || 0)),
      local: row.local && !!chat.name && row.kind !== 'request' };
  }
  function menuHtml(s) {
    const item = (attr, label, cls = '') => `<button type="button" ${attr}${cls ? ` class="${cls}"` : ''}>${label}</button>`;
    if (!s.local || s.readOnly) return item('data-act="details"', 'Chat details');
    const alive = !s.ended, mediated = !!s.card.chat?.mediated;
    return (alive && !mediated ? item('data-act="terminal"', 'Open the terminal') : '') + item('data-act="files"', 'Files from this chat') + item('data-act="details"', 'Chat details')
      + (alive && (s.card.provider || s.card.chat?.provider || 'claude') === 'claude' ? item('data-act="wrap"', 'Wrap up') + item('data-act="wrap-save"', 'Wrap &amp; save') : '')
      + (s.ended && s.canResume ? item('data-act="resume"', 'Resume chat') : '') + (alive ? item('data-act="end"', 'End this chat', 'danger') : '');
  }
  function stateLine(row, s) {
    const label = CkList.LABEL[row.state] || '', ctx = s.card.context?.pct;
    return `<span class="sl"><span class="state ${row.state}"><i class="lamp ${row.state}"></i>${esc(label)}</span> · ${esc(s.agent)} on ${esc(s.mac)}</span>` + contextHtml(ctx);
  }
  // 100% is Claude Code's auto-compact point; unknown (Codex, Hermes, no data yet) shows nothing.
  function contextHtml(ctx) {
    if (!Number.isFinite(ctx)) return '';
    const pct = Math.max(0, Math.min(100, Math.round(ctx * 100))), level = pct >= 85 ? 'full' : pct >= 70 ? 'warm' : '';
    return `<span class="ctx ${level}" title="Context used before the chat compacts"><i style="--v:${pct}%" aria-hidden="true"></i>Context ${pct}%</span>${level === 'full' ? '<span class="ctx-hint">Start a new chat soon</span>' : ''}`;
  }

  function renderChat() {
    const main = $('#ck-main'), key = state.route.chat;
    if (!key) {
      teardown();
      main.innerHTML = '<p class="empty">Pick a chat on the left, or start a new one.</p>';
      return;
    }
    const row = rowFor(key);
    if (!row) {
      if (state.open !== key) { teardown(); main.innerHTML = `<p class="empty" role="status">${key.startsWith('req-') && CkStore.get('approvals') ? 'This request is no longer waiting.' : 'Loading this chat…'}</p>`; }
      return;
    }
    if (row.kind === 'request') {
      teardown();
      main.innerHTML = `<section class="thread" data-mode="chat"><header class="th"><a class="back" href="#/chats">${Ck.icon('left')}Chats</a><div class="th-t"><h2>${esc(row.title)}</h2><p>Request to start a chat</p></div></header><div class="scroll"><div class="col">${CkCards.html({ entry: row.entry, mac: row.mac })}</div></div></section>`;
      return;
    }
    const s = chatState(row);
    if (state.open !== key) {
      teardown();
      main.innerHTML = chatSkeleton(key);
      state.open = key;
      state.mode = 'chat';
    }
    part('title').textContent = row.title;
    main.querySelector('.th').style.setProperty('--chat', `var(--hue-${CkList.hue(row)})`);
    part('sub').innerHTML = stateLine(row, s);
    if (!part('menu').open) part('menu-items').innerHTML = menuHtml(s);
    const fromStore = s.local && row.kind !== 'closed', turns = fromStore ? CkStore.get('chat:' + s.name) : state.peerTurns.get(key);
    if (!fromStore && !(Date.now() - (state.peerAt.get(key) || 0) < 10000)) loadReadOnly(row);
    const name = s.name, pending = s.local ? currentPending(name) : pendingOf(row.card);
    const filesPath = s.card.transcriptPath || s.card.chat?.transcriptPath || row.chat?.transcriptPath || '';
    if (s.local && name && state.filesPath !== filesPath) {
      state.filesPath = filesPath;
      state.files = CkTerminal.filesView(s.card.chat ? s.card : { chat: { name }, transcriptPath: filesPath });
      Ck.token().then(() => state.files.refresh()).then(schedule, () => { state.filesPath = null; });
    }
    // A live question or approval outranks the note about the first message.
    CkConversation.render(part('scroll').parentElement, turns || [], { ...s, undelivered: pending ? null : s.undelivered, files: state.files, empty: readOnlyUrl(row) || fromStore ? '' : `This session's messages stay on ${s.mac}. Open this chat on ${s.mac} to read it.`, pendingHtml: CkCards.html({ key, name, pending, mac: s.mac, agent: s.agent, readOnly: s.readOnly || !s.local, pageHref: s.pageHref,
      unreadable: !!name && ckList.unreadable(s.card) }) });
    const composer = part('composer'), canType = s.local && !s.readOnly && !s.ended;
    composer.hidden = !canType;
    if (canType && !state.composer) state.composer = CkComposer.mount(composer, { chat: name, mac: location.host, busy: s.working, whole: !!s.card.chat?.mediated, onUploaded: refreshFiles });
    state.composer?.setBusy(s.working);
    setMode(state.route.sub || (state.mode === 'details' ? 'details' : baseMode(s)), s);
  }
  // A typed /compact fires no hook after its summary: re-read sessions once the server's 1 s cache expires.
  let compactSeen = '';
  function compacted(turns) {
    const turn = Array.isArray(turns) && turns.length > 1 ? turns.at(-2) : null, line = turn?.blocks?.[0];
    const key = `${line?.id || ''}:${turn?.ts || ''}`;
    if (turn?.role !== 'you' || !/^\/compact\b/.test(line?.text || '') || turns.at(-1).role !== 'claude' || compactSeen === key) return;
    compactSeen = key;
    setTimeout(() => CkStore.refresh('sessions').catch(() => null), 1100);
  }
  function paint(el, html) { if (el.ckHtml !== html) { el.innerHTML = html; el.ckHtml = html; } }
  const baseMode = s => (s.screenOnly && !s.ended ? 'screen' : 'chat');
  // Uploads and files made since the last transcript change are not in the list until it is fetched again.
  const refreshFiles = () => state.files && Ck.token().then(() => state.files.refresh()).then(schedule, () => {});
  function setMode(mode, s) {
    const thread = $('#ck-main .thread');
    if (!thread) return;
    if (mode === 'terminal' && (!s.local || s.readOnly || s.ended || s.card.chat?.mediated)) mode = 'chat';
    if (mode === 'files' && state.mode !== 'files') refreshFiles();
    // A panel may have been closed or changed in the terminal.
    if (mode === 'chat' && state.mode === 'terminal') state.composer?.checkPanel();
    state.mode = mode;
    thread.dataset.mode = mode;
    part('modebar').hidden = mode === 'chat' || mode === 'screen';
    part('modename').textContent = { terminal: 'Terminal', files: 'Files from this chat', details: 'Chat details' }[mode] || '';
    const term = mode === 'terminal' || mode === 'screen';
    if (state.terminal && (!term || state.terminal.readOnly !== (mode === 'screen'))) { state.terminal.destroy(); state.terminal = null; part('term').innerHTML = ''; }
    if (term && !state.terminal) {
      state.terminal = Object.assign(CkTerminal.mount(part('term'), { chat: s.name, mac: s.mac, readOnly: mode === 'screen' }), { readOnly: mode === 'screen' });
      if (mode === 'terminal') state.terminal.focus();
    }
    if (mode === 'files') paint(part('files'), state.files ? `<div class="files-in">${state.files.listHTML()}</div>` : '<p class="empty">Files are only shown for chats on this Mac.</p>');
    if (mode === 'details') paint(part('details'), CkTerminal.detailsHtml(s.card.chat ? s.card : { chat: rowFor(s.key)?.chat || {} }, s.mac));
  }
  // Another Mac's chat reads through the peer route; a session started outside Cockpit has no chat name,
  // and /messages serves any transcript this Mac tracks, so it reads under a name made from its session id.
  function readOnlyUrl(row) {
    if (row.kind === 'closed') return row.chat.transcriptPath ? `/api/chats/${enc(row.chat.name)}/messages?path=${enc(row.chat.transcriptPath)}` : '';
    const card = row.card || {}, tp = card.transcriptPath, query = tp ? '?path=' + enc(tp) : '';
    if (card.host && card.chat?.name && !row.local) return `/api/peers/${enc(card.host)}/chats/${enc(card.chat.name)}/messages` + query;
    if (row.local && tp && card.sessionId) return `/api/chats/ck-${String(card.sessionId).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 37) || 'session'}/messages` + query;
    return '';
  }
  async function loadReadOnly(row) {
    const url = readOnlyUrl(row);
    state.peerAt.set(row.key, Date.now());
    if (!url) return;
    const r = await Ck.call(url);
    if (r.ok && Array.isArray(r.body)) state.peerTurns.set(row.key, r.body);
    schedule();
  }

  async function chatAction(act) {
    const row = rowFor(state.open || ''), s = row && chatState(row);
    if (!s) return;
    part('menu').open = false;
    if (act === 'terminal' || act === 'files') return CkRouter.go(CkRouter.chatPath(s.key, act));
    if (act === 'chat') { if (state.mode === 'terminal') state.composer?.checkPanel(); state.mode = 'chat'; return state.route.sub ? CkRouter.go(CkRouter.chatPath(s.key)) : setMode(baseMode(s), s); }
    if (act === 'details') { state.mode = 'details'; return state.route.sub ? CkRouter.go(CkRouter.chatPath(s.key)) : setMode('details', s); }
    if (s.readOnly || !s.local || (act === 'resume' && !s.canResume) || state.acting) return;
    state.acting = true;
    let r;
    try { r = await CkTerminal.act(act, s.name); } finally { state.acting = false; }
    if (act === 'end' || act === 'resume') fetchClosedChats();
    if (r?.ok) { await Promise.all(['chats', 'sessions'].map(t => CkStore.refresh(t).catch(() => null))); if (act === 'end' && state.route.sub) CkRouter.go(CkRouter.chatPath(s.key)); }
  }

  const newChatContext = () => ({ fleet: CkStore.get('fleet'), folders: [...new Set((CkStore.get('sessions') || []).map(x => x.cwd).filter(Boolean))].slice(0, 40) });
  function paintMore() {
    if (state.route.view !== 'more') return;
    const html = CkMore.html({ fleet: CkStore.get('fleet'), cards: state.rows.filter(r => r.card).map(r => r.card), resumable: state.rows.filter(r => r.canResume).map(r => r.card.chat.name), total: state.rows.reduce((n, r) => n + r.count, 0) });
    const main = $('#ck-main');
    if (main.ckHtml !== html && !document.activeElement?.matches?.('#ck-main input')) { main.innerHTML = html; main.ckHtml = html; }
  }
  function renderMain() {
    const route = state.route, main = $('#ck-main');
    clearInterval(moreTimer);
    main.ckHtml = null;
    if (route.view === 'chats') return renderChat();
    teardown();
    if (route.view === 'new') {
      CkNewChat.mount(main, newChatContext());
      if (!globalThis.matchMedia?.('(max-width:820px)').matches) main.querySelector('textarea')?.focus();
      return;
    }
    paintMore();
    CkMore.load().then(paintMore);
    moreTimer = setInterval(() => CkMore.load().then(paintMore), 30000);
  }

  function route() {
    state.route = CkRouter.current();
    const key = state.route.chat;
    if (state.route.view === 'chats' && state.open && state.open !== key) teardown();
    renderList();
    renderMain();
  }

  async function checkDuplicates() {
    if (document.hidden) return;
    const r = await Ck.call('/api/duplicates');
    const n = r.ok ? (r.body.pairs || []).length : 0;
    if (n !== state.duplicates) { state.duplicates = n; schedule(); }
  }

  function onClick(event) {
    const t = event.target, el = sel => t.closest(sel);
    let hit;
    if ((hit = el('[data-copy]'))) {
      const text = hit.closest('.code,.md-code-block')?.querySelector('pre')?.textContent || '';
      const shown = label => { hit.textContent = label; setTimeout(() => { hit.textContent = 'Copy'; }, 1500); };
      (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard'))).then(() => shown('Copied'), () => shown('Select to copy'));
    } else if ((hit = el('[data-ck="answer"]'))) CkCards.answer(hit, currentPending);
    else if ((hit = el('[data-ck="pick"],[data-ck="other"]'))) CkCards.pick(hit, currentPending);
    else if ((hit = el('[data-ck="send-answers"]'))) CkCards.sendAnswers(hit, currentPending);
    else if ((hit = el('[data-ck="request"]'))) CkCards.decide(hit).then(() => CkStore.refresh('approvals').catch(() => null));
    else if (el('[data-ck="resume"]')) chatAction('resume');
    else if ((hit = el('[data-act]'))) chatAction(hit.dataset.act);
    else if (el('[data-older]')) { CkConversation.showOlder(state.open); renderChat(); }
    else if ((hit = el('[data-filter]'))) { state.filterMac = hit.dataset.filter; renderList(); }
    else if ((hit = el('[data-more]'))) CkMore.act(hit).then(result => {
      paintMore();
      if (/^dup-/.test(hit.dataset.more)) checkDuplicates();
      if (result !== 'prefs') return;
      if (hit.dataset.more === 'dev' && CkMore.dev()) $('#ck-main [aria-label="Queue"]')?.scrollIntoView({ block: 'nearest' });
      CkMore.load().then(paintMore);
    });
    else if (el('#ck-theme-btn')) { CkMore.toggleTheme(); if (state.route.view === 'more') renderMain(); }
    else if (state.files && el('[data-ckf-path]')) state.files.handleClick(event);
    if (!el('[data-part="menu"]')) { const menu = part('menu'); if (menu) menu.open = false; }
  }

  function start() {
    CkMore.applyPrefs();
    for (const topic of ['chats', 'sessions', 'approvals', 'fleet']) CkStore.on(topic, schedule);
    CkStore.on('chats', chats => { const names = (chats || []).map(c => c.name).join(); if (names !== openNames) { openNames = names; fetchClosedChats(); } });
    Ck.token().catch(() => '');
    let watched = '';
    addEventListener('ck:route', () => {
      if (watched) watched();
      const name = /^ck-[a-z0-9-]{1,40}$/.test(CkRouter.current().chat) ? CkRouter.current().chat : '';
      watched = name ? CkStore.on('chat:' + name, turns => { schedule(); compacted(turns); if (state.files) Ck.token().then(() => state.files.refresh()).then(schedule, () => {}); }) : null;
      route();
    });
    document.addEventListener('click', onClick);
    document.addEventListener('input', event => { if (event.target.matches?.('.ask-text')) CkCards.type(event.target, currentPending); });
    document.addEventListener('toggle', event => { if (event.target.matches?.('details.fold[data-fold]')) CkList.remember(event.target); }, true);
    document.addEventListener('scroll', event => {
      if (event.target.matches?.('[data-part="scroll"]') && CkConversation.nearTop(event.target) && event.target.querySelector('[data-older]')) { CkConversation.showOlder(state.open); renderChat(); }
    }, true);
    // Capture phase, so the terminal's key capture never sees Cmd+Ctrl+N.
    document.addEventListener('keydown', event => {
      if (!event.metaKey || !event.ctrlKey || event.altKey || event.shiftKey || (event.key.toLowerCase() !== 'n' && event.code !== 'KeyN')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      state.files?.close();
      CkRouter.go('#/new');
    }, true);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      const menu = part('menu');
      if (menu?.open) { menu.open = false; menu.querySelector('summary').focus(); }
      else if (state.route.sub || state.mode === 'details') chatAction('chat');
    });
    checkDuplicates();
    setInterval(checkDuplicates, 60000);
  }

  return { start, route, renderAll, state, contextHtml };
})();
