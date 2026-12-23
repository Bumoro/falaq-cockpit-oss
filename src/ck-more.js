// More of /new: Macs and usage · Tasks · Chats · Appearance · Phones and browsers · Alerts · This Cockpit;
// Developer view adds Queue, Duplicates and Automation. Each section reads the route /m or /live reads.
globalThis.CkMore = (() => {
  'use strict';
  const { esc, enc } = Ck;
  const SECTIONS = ['Macs and usage', 'Tasks', 'Chats', 'Appearance', 'Phones and browsers', 'Alerts', 'This Cockpit'];
  const DEV_SECTIONS = ['Queue', 'Duplicates', 'Automation'];
  const READS = { usage: '/api/usage', events: '/api/events', autowrap: '/api/autowrap', devices: '/api/pair/devices', notify: '/api/notify', update: '/api/update', duplicates: '/api/duplicates' };
  const DEV_READS = { queue: '/api/peers/queue', hermes: '/api/hermes/activity', dispatch: '/api/dispatch', watchers: '/api/watchers', workers: '/api/workers' };
  const data = {};
  let pairing = '', busy = false;

  const pref = (name, value) => { try { if (value === undefined) return localStorage.getItem(name) || ''; if (value) localStorage.setItem(name, value); else localStorage.removeItem(name); } catch (_) {} return value || ''; };
  const dev = () => pref('ck-dev') === '1';
  function toggleTheme() {
    const root = document.documentElement, now = root.dataset.theme || (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light');
    pref('ck-theme', now === 'dark' ? 'light' : 'dark');
    applyPrefs();
  }
  function applyPrefs() {
    const theme = pref('ck-theme'), root = globalThis.document?.documentElement;
    if (!root) return;
    if (theme) root.dataset.theme = theme; else delete root.dataset.theme;
    document.body.toggleAttribute('data-dev', dev());
  }

  async function load() {
    const reads = { ...READS, ...(dev() ? DEV_READS : {}) };
    await Promise.all(Object.entries(reads).map(async ([key, url]) => { const r = await Ck.call(url); data[key] = r.ok ? r.body : { failed: r.status }; }));
    return data;
  }

  const section = (title, inner, cls = '') => `<section class="more-sec${cls}" aria-label="${esc(title)}"><h2>${esc(title)}</h2>${inner}</section>`;
  const rows = list => `<div class="list-rows">${list.join('') || '<div class="lr"><div>Nothing here yet</div></div>'}</div>`;
  const lr = (text, small, control = '') => `<div class="lr"><div>${text}${small ? `<small>${small}</small>` : ''}</div>${control}</div>`;
  const toggle = (id, on, label) => `<button type="button" class="switch tap" role="switch" data-more="${id}" aria-checked="${!!on}" aria-label="${esc(label)}"></button>`;
  const button = (attrs, label, cls = '') => `<button type="button" class="btn${cls}" ${attrs}>${esc(label)}</button>`;

  const since = ts => (Ck.ago(ts) === 'now' ? 'just now' : Ck.ago(ts) + ' ago');
  function usageHtml(usage) {
    const b = usage?.block;
    const start = Date.parse(b?.startTime), end = Date.parse(b?.endTime);
    if (!(end > start)) return '<p>Usage shows once this Mac has a recent 5-hour block.</p>';
    const pct = Math.round(Math.max(0, Math.min(1, (Date.now() - start) / (end - start))) * 100);
    const left = Math.max(0, Math.round((end - Date.now()) / 60000));
    return `<div class="meter${pct > 80 ? ' hot' : ''}" role="meter" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="5-hour block"><span>5-hour block · resets in ${Math.floor(left / 60)}h ${left % 60}m</span><b>${pct}%</b><i style="--v:${pct}%"></i></div>`;
  }
  function macsHtml({ fleet, cards }) {
    const hosts = fleet?.hosts?.length ? fleet.hosts : [{ alias: CkList.localMac(fleet), local: true }];
    return `<div class="macgrid">${hosts.map(h => {
      const mine = cards.filter(c => (h.local ? !c.host || c.host === h.alias : c.host === h.alias));
      const online = h.local || h.status === 'online';
      const note = h.local ? 'This Mac' : online ? 'Online' : 'Offline' + (h.lastSeenAt ? ' · last seen ' + since(h.lastSeenAt) : '');
      return `<div class="macbox"><h3><i class="dot${online ? '' : ' off'}"></i>${esc(h.alias)}<small>${esc(note)}</small></h3><p>${mine.filter(c => c._d === 'running').length} working · ${mine.filter(c => ckList.section(c) === 'needs').length} need you</p>${h.local ? usageHtml(data.usage) : ''}</div>`;
    }).join('')}</div>`;
  }
  function tasksHtml() {
    const tasks = (data.events?.tasks || []).filter(t => ['live', 'stale'].includes(t.displayState));
    return rows(tasks.map(t => lr(esc(t.task || 'Untitled task'), esc([t.agent || 'session task', t.relativeTime, t.displayState === 'stale' ? 'stale' : ''].filter(Boolean).join(' · ')),
      button(`data-more="task" data-key="${esc(t.key)}" data-status="completed"`, 'Mark done') + button(`data-more="task" data-key="${esc(t.key)}" data-status="abandoned"`, 'Abandon', ' quiet'))));
  }
  function chatsHtml({ resumable = [] }) {
    const a = data.autowrap || {};
    return rows([lr('Wrap up long chats by themselves', `Saves a summary when a chat's context is ${Math.round((a.thresholdPct || 0) * 100)}% full`, toggle('autowrap', a.enabled, 'Wrap up long chats')),
      lr('Then start a fresh chat', 'Continues from the saved summary', toggle('autorestart', a.autoRestart, 'Restart after wrap up')),
      lr('Resume stopped chats', resumable.length ? `${resumable.length} can continue where they left off` : 'No stopped chats to resume', resumable.length ? button(`data-more="resume-all" data-chats="${esc(resumable.join(','))}"`, 'Resume all') : '')]);
  }
  function appearanceHtml() {
    const theme = pref('ck-theme');
    return rows([lr('Theme', 'System follows this device', `<div class="seg" role="group" aria-label="Theme">${[['', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<button type="button" data-more="theme" data-theme-set="${v}" aria-pressed="${theme === v}">${l}</button>`).join('')}</div>`),
      lr('Developer view', 'Adds the message queue, duplicates and automation', toggle('dev', dev(), 'Developer view'))]);
  }
  function devicesHtml() {
    const list = data.devices;
    if (!Array.isArray(list)) return rows([lr('Open Cockpit on this Mac to add a device', 'Pairing works only on the Mac itself')]);
    return rows([...list.filter(d => d.revokedAt === null).map(d => lr(esc(d.label || 'Device'), 'Paired ' + esc(new Date(d.createdAt).toLocaleDateString()), button(`data-more="revoke" data-id="${esc(d.id)}"`, 'Remove'))),
      lr('Pair another device', pairing || 'Makes a one-time link', `<input class="pair-label" data-pair-label aria-label="Device name" placeholder="Device name" maxlength="40">${button('data-more="pair"', 'Make link')}`),
      lr('Page token', 'Signs every request from this page; rotate it if it leaked', button('data-more="rotate"', 'Rotate'))]);
  }
  function alertsHtml() {
    const n = data.notify || {};
    const why = { disabled: 'Off in the Cockpit settings', 'missing-channel': 'No Slack channel set', 'missing-token': 'No Slack token set' }[n.idleReason] || '';
    return rows([lr('Slack alerts when a chat needs you', n.enabled ? (why || (n.lastSentAt ? 'Last sent ' + since(n.lastSentAt) : 'On')) + (n.lastError ? ' · last error: ' + esc(n.lastError) : '') : 'Off', `<span class="state">${n.enabled && !why ? 'On' : 'Off'}</span>`),
      lr('Alerts on this device', 'Phone and browser alerts arrive in a later step')]);
  }
  function cockpitHtml() {
    const u = data.update || {}, behind = typeof u.behind === 'number' ? u.behind : u.behind ? 1 : 0;
    const disabled = u.checkEnabled === false;
    const blocked = { 'dirty-tree': 'Local changes are blocking updates', diverged: 'Local commits need to be reconciled', 'no-repo': 'No update checkout is configured' };
    let status = u.checkedAt ? 'Up to date' : 'Not checked yet';
    let action = button('data-more="update-check"', 'Check now');
    if (disabled) { status = 'Update checks are turned off'; action = ''; }
    else if (u.status === 'started') { status = 'Updating…'; action = ''; }
    else if (u.status === 'no-repo') status = blocked['no-repo'];
    else if (u.dirty) status = blocked['dirty-tree'];
    else if (u.blocked || u.error && u.status !== 'failed') status = blocked[u.blocked] || 'Update check blocked';
    else if (behind && !u.dirty && !u.aheadOrDiverged) {
      status = 'A new version is available';
      action = button('data-more="update-apply"', 'Update now', ' primary');
    } else if (u.status === 'failed' || u.lastUpdate?.status === 'failed') {
      status = 'Installation failed';
      if (!u.aheadOrDiverged && !u.error) action = button('data-more="update-apply"', 'Retry', ' primary');
    }
    return rows([lr('Version', esc(status) + (u.checkedAt ? ' · checked ' + since(u.checkedAt) : ''), action),
      lr('Update by itself', disabled ? 'Unavailable while update checks are off' : 'Installs new versions when they are ready', disabled ? '' : toggle('update-auto', u.autoEnabled, 'Update by itself')),
      lr('Older pages', 'Phone view, friendly chat and Mission control', '<a class="btn" href="/home">Open</a>'),
      lr('Help', 'How chats, approvals and pairing work', '<a class="btn" href="/help">Open</a>')]);
  }
  function queueHtml() {
    return rows((data.queue?.items || []).map(item => lr(esc(item.chat || item.name || 'Queued message'), esc([item.host, item.state || item.status].filter(Boolean).join(' · ')),
      button(`data-more="queue-release" data-id="${esc(item.id)}"`, 'Send now') + button(`data-more="queue-cancel" data-id="${esc(item.id)}"`, 'Cancel', ' quiet'))));
  }
  function duplicatesHtml() {
    return rows((data.duplicates?.pairs || []).map(pair => lr(`${esc(pair.a?.title || pair.a?.sessionId)} and ${esc(pair.b?.title || pair.b?.sessionId)}`, 'These two chats look like the same task',
      button(`data-more="dup-dismiss" data-key="${esc(pair.pairKey)}"`, 'Not a duplicate') + [pair.a, pair.b].filter(Boolean).map(side => button(`data-more="dup-kill" data-session="${esc(side.sessionId)}"`, 'Save & end ' + (side.title || 'this one'), ' quiet')).join(''))));
  }
  function automationHtml() {
    const h = data.hermes || {}, runs = Object.values(data.dispatch?.state?.runs || {}), watchers = Array.isArray(data.watchers) ? data.watchers : Object.values(data.watchers || {});
    const feed = (data.events?.events || data.events?.feed || []).slice(0, 5);
    return rows([lr('Hermes', h.configured ? `${(h.liveChats || []).length} live chats · approvals ${esc(h.policy?.autonomous || 'readonly')}` : 'Not set up'),
      lr('Dispatch', `${runs.filter(r => ['spawning', 'running'].includes(r?.phase)).length} running · ${runs.length} runs`),
      lr('Watchers', `${watchers.length} watchers`), lr('Workers', `${(data.workers?.codex || []).length} Codex tasks`),
      ...feed.map(e => lr(esc(e.title || e.type || 'Event'), esc(e.relativeTime || e.label || '')))]);
  }

  function html(ctx) {
    const needs = ctx.total ? `<div class="callout"><span class="badge">${ctx.total}</span><p><strong>${ctx.total} waiting for you</strong></p><a class="btn signal" href="#/chats">Answer now</a></div>` : '';
    return `<div class="page"><div class="page-in narrow"><h1>More</h1>${needs}`
      + section(SECTIONS[0], macsHtml(ctx)) + section(SECTIONS[1], tasksHtml()) + section(SECTIONS[2], chatsHtml(ctx)) + section(SECTIONS[3], appearanceHtml())
      + section(SECTIONS[4], devicesHtml()) + section(SECTIONS[5], alertsHtml()) + section(SECTIONS[6], cockpitHtml())
      + (dev() ? section(DEV_SECTIONS[0], queueHtml()) : '') + (dev() || data.duplicates?.pairs?.length ? section(DEV_SECTIONS[1], duplicatesHtml()) : '')
      + (dev() ? section(DEV_SECTIONS[2], automationHtml()) : '')
      + '</div></div>';
  }

  async function act(el) {
    if (busy) return false;
    busy = true;
    try { return await run(el); } finally { busy = false; }
  }
  async function run(el) {
    const what = el.dataset.more, post = (url, body, extra) => Ck.call(url, { method: 'POST', body: body ?? {}, ...extra });
    let r = null;
    // A display choice repaints at once; waiting for every More read (usage runs ccusage) made the switch look dead.
    if (what === 'theme' || what === 'dev') {
      if (what === 'theme') pref('ck-theme', el.dataset.themeSet); else pref('ck-dev', dev() ? '' : '1');
      applyPrefs();
      return 'prefs';
    }
    if (what === 'autowrap' || what === 'autorestart') r = await post('/api/autowrap', { [what === 'autowrap' ? 'enabled' : 'autoRestart']: el.getAttribute('aria-checked') !== 'true' });
    else if (what === 'task') {
      if (!Ck.ask(el.dataset.status === 'completed' ? 'Mark this task done?' : 'Abandon this task?')) return;
      r = await post('/api/tasks/actions', { taskKeys: [el.dataset.key], status: el.dataset.status }, { deadline: true });
    } else if (what === 'resume-all') { await CkTerminal.resumeAll(el.dataset.chats.split(',').filter(Boolean)); await Promise.all(['chats', 'sessions'].map(t => CkStore.refresh(t).catch(() => null))); }
    else if (what === 'pair') {
      document.activeElement?.blur?.();
      r = await post('/api/pair/start', { label: el.closest('.lr')?.querySelector('[data-pair-label]')?.value || '' });
      pairing = r.ok ? (r.body.url ? 'Link (works once, for 10 minutes): ' + esc(r.body.url) : 'Set allowedHosts to your tailnet name, then make a new link') : 'Could not make a pairing link';
    } else if (what === 'revoke') { if (!Ck.ask('Remove this device? It will need a new link to connect again.')) return; r = await post('/api/pair/revoke', { id: el.dataset.id }); }
    else if (what === 'rotate') { if (!Ck.ask('Rotate the page token? Open Cockpit pages pick up the new one by themselves.')) return; r = await post('/api/token/rotate'); await Ck.renewToken().catch(() => ''); }
    else if (what === 'update-check') r = await post('/api/update/check');
    else if (what === 'update-apply') { if (!Ck.ask('Update Cockpit now? It restarts by itself.')) return; r = await post('/api/update/apply'); }
    else if (what === 'update-auto') r = await post('/api/update/config', { auto: el.getAttribute('aria-checked') !== 'true' });
    else if (what === 'queue-release') r = await post(`/api/peers/queue/${enc(el.dataset.id)}/release`, {}, { deadline: true });
    else if (what === 'queue-cancel') r = await Ck.call(`/api/peers/queue/${enc(el.dataset.id)}`, { method: 'DELETE', deadline: true });
    else if (what === 'dup-dismiss') { if (!Ck.ask('Dismiss this duplicate warning?')) return; r = await post('/api/duplicates/dismiss', { pairKey: el.dataset.key }, { deadline: true }); }
    else if (what === 'dup-kill') { if (!Ck.ask("Save this session's log, then end only that session?")) return; r = await post('/api/sessions/save-kill', { sessionId: el.dataset.session }); }
    if (r && !r.ok) Ck.toast(Ck.failure(r));
    applyPrefs();
    await load();
  }

  return { SECTIONS, DEV_SECTIONS, load, html, act, applyPrefs, toggleTheme, dev, data };
})();
