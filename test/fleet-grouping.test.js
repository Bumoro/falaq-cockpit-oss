'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadChatList = require('./_chat-list.js');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
for (const page of ['live', 'mobile']) {
  const html = fs.readFileSync(path.join(root, 'src', page + '.html'), 'utf8');
  function harness(storage = new Map()) {
    const listeners = [], calls = [];
    const context = vm.createContext({
      document: { addEventListener(type, listener) { listeners.push({ type, listener }); } },
      localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
      AbortController, setTimeout, clearTimeout, Date, esc, TOKEN: 'fixture', H: () => ({}),
      stateClass: state => ['running', 'needs_you', 'idle', 'stale', 'ended', 'dead'].includes(state) ? state : 'unknown',
      displayState: card => card.state || 'idle', providerKey: card => card.provider === 'agy' ? 'antigravity' : card.provider || 'claude',
      cardHtml: card => `<article class="card ${esc(card._d)}"><div class="top">${esc(card.chat?.title || card.client || '')}</div></article>`,
      activeOnly: false, alert: message => assert.fail(message),
      // fleetRenderCards writes through the page's setHtml memo (mobile only).
      setHtml: (el, html) => { el.innerHTML = html; }, showHost() {},
      fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ peers: [] }) }; },
    });
    loadChatList(context);
    const requestStart = html.indexOf('async function fleetRequest(');
    vm.runInContext(html.slice(requestStart, html.indexOf('\n}', requestStart) + 2), context);
    for (const name of ['ago', 'codexAttention']) vm.runInContext(html.match(new RegExp('^function ' + name + '\\(.*$', 'm'))[0], context);
    vm.runInContext(html.slice(html.indexOf('let fleetPeers='), html.indexOf('/* ---- end Phase 3b fleet ---- */', html.indexOf('let fleetPeers='))), context);
    // Phone mutations go through tapFetch (10 s abort + tap deadline); here it is the plain fetch stub.
    context.tapFetch = (...args) => context.fetch(...args);
    return { context, listeners, calls, storage, run: source => vm.runInContext(source, context) };
  }
  const hosts = [{ alias: 'peer-z', local: false, status: 'online' }, { alias: 'local', local: true, status: 'online' }, { alias: 'peer-a', local: false, status: 'offline' }, { alias: 'empty', local: false, status: 'online' }];
  const card = (id, provider, state, extra = {}) => ({ host: 'local', provider, _d: state, controlled: true, chat: { name: id, title: id, alive: state !== 'dead' }, ...extra });
  const cards = [card('claude-running', 'claude', 'running'), card('codex-hermes', 'codex', 'idle', { chat: { name: 'hermes', title: 'Hermes fixture', createdBy: { scope: 'hermes' } } }), card('ended-controlled', 'claude', 'dead'), card('ended-monitor', 'codex', 'ended', { controlled: false, chat: undefined }), card('monitor-running', 'codex', 'running', { controlled: false, chat: undefined, client: 'Running monitor' }), card('monitor-idle', 'codex', 'idle', { controlled: false, chat: undefined }), card('antigravity', 'agy', 'running'), card('ollama', 'ollama', 'idle'), card('peer-running', 'claude', 'running', { host: 'peer-z' }), card('offline-idle', 'codex', 'idle', { host: 'peer-a' })];
  test(`${page}: peer identity shows each agent display name once, including attention cards`, () => {
    const h = harness();
    h.run("fleetHosts=[{alias:'peer',status:'online'}]");
    for (const [provider, label] of [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity']]) {
      h.context.fixture = card('Peer session', provider, 'needs_you', { host: 'peer' });
      for (const needs of [false, true]) {
        const markup = h.run(`fleetCardHtml(fixture,${needs})`);
        assert.equal((markup.match(new RegExp('>' + label + '<', 'g')) || []).length, 1);
        assert.doesNotMatch(markup, new RegExp('· ' + label + '<'));
      }
    }
    h.context.fixture = card('Local session', 'codex', 'idle', { host: undefined, createdBy: { scope: 'hermes' } });
    if (page === 'mobile') {
      const markup = h.run('fleetCardHtml(fixture)');
      assert.doesNotMatch(markup, /undefined/);
      assert.match(markup, /via Hermes/);
    }
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: ended indicators consistently exclude attention and use the Ended bucket`, () => {
    const h = harness();
    const ended = [
      card('not-alive', 'claude', 'needs_you', { chat: { name: 'not-alive', alive: false } }),
      card('state-ended', 'claude', 'needs_you', { state: 'ended' }),
      card('display-ended', 'claude', 'ended'),
    ];
    Object.assign(h.context, { cards: ended, hosts });
    const groups = JSON.parse(h.run('JSON.stringify(fleetGroup(cards,hosts,{providerKey,stateClass}))'));
    assert.equal(groups[0].needs, 0);
    assert.equal(groups[0].agents[0].needs, 0);
    assert.equal(groups[0].agents[0].ended.length, ended.length);
    assert.equal(groups[0].agents[0].active.length, 0);
    const markup = h.run('fleetGroupsHtml(cards,hosts,{providerKey,stateClass,cardHtml})');
    assert.doesNotMatch(markup, /needs you|data-rendered-open/);
    if (page === 'mobile') {
      const elements = new Map();
      h.context.document.getElementById = id => {
        if (!elements.has(id)) elements.set(id, { classList: { toggle() {} } });
        return elements.get(id);
      };
      h.run('fleetCards=cards;fleetHosts=hosts;fleetRenderCards()');
      assert.equal(elements.get('needsGrid').innerHTML, '');
      assert.equal(elements.get('needsHead').hidden, true);
      assert.equal(elements.get('needsCount').textContent, '0 sessions');
    }
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: fixture groups use host order and split state-ended from running monitors`, () => {
    const h = harness(); Object.assign(h.context, { cards, hosts });
    const groups = JSON.parse(h.run('JSON.stringify(fleetGroup(cards,hosts,{providerKey,stateClass}))'));
    assert.deepEqual(groups.map(g => g.host.alias), ['local', 'peer-z', 'peer-a']);
    const [claude, codex, other] = groups[0].agents;
    assert.deepEqual([claude.label, codex.label, other.label], ['Claude', 'Codex', 'Other agents']);
    assert.deepEqual(claude.active.map(c => c.chat.name), ['claude-running']);
    assert.deepEqual(claude.ended.map(c => c.chat.name), ['ended-controlled']);
    assert.equal(codex.ended.length, 1);
    assert.equal(codex.monitored.length, 2);
    assert.equal(codex.running, 1);
    assert.equal(codex.active[0].chat.createdBy.scope, 'hermes');
    assert.deepEqual(other.cards.map(c => c.provider), ['agy', 'ollama']);
    const rendered = h.run('fleetHosts=hosts;fleetGroupsHtml(cards,hosts,{providerKey,stateClass,cardHtml:fleetCardHtml})');
    assert.match(rendered, /via Hermes/);
    assert.match(rendered, /Not started from Cockpit \(view only\)/);
    assert.match(rendered, /1 running/);
    assert.match(rendered, /class="card running"[^>]*>[\s\S]*Running monitor/);
    for (const match of rendered.matchAll(/<(?:details|summary|div)\b[^>]*>/g)) assert.doesNotMatch(match[0], /data-(?:host|name|fleet-action)=/);
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: active-only matches running CSS, drops empty groups and keeps monitored running`, () => {
    const h = harness(); Object.assign(h.context, { cards, hosts });
    const groups = JSON.parse(h.run('JSON.stringify(fleetGroup(cards,hosts,{providerKey,stateClass,activeOnly:true,emptyOnline:true}))'));
    assert.deepEqual(groups.map(g => [g.host.alias, g.count]), [['local', 3], ['peer-z', 1]]);
    assert.deepEqual(groups[0].agents.map(a => [a.label, a.count]), [['Claude', 1], ['Codex', 1], ['Other agents', 1]]);
    assert.equal(groups[0].agents[1].monitored[0]._d, 'running');
    assert.equal(groups[0].agents[1].ended.length, 0);
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: collapse preferences survive two renders and reload, attention opens without saving`, () => {
    const h = harness(), key = 'host:local/agent:claude';
    Object.assign(h.context, { cards, hosts });
    const details = { dataset: { groupKey: key }, open: true };
    const summary = { parentElement: details };
    const event = { target: { closest: selector => selector === 'summary' ? summary : null } };
    h.listeners.filter(l => l.type === 'click').forEach(l => l.listener(event));
    assert.equal(h.run(`fleetGroupState.get('${key}')`), false);
    const saved = JSON.stringify([...h.storage]);
    const tag = markup => markup.match(/<details[^>]*data-group-key="host:local\/agent:claude"[^>]*>/)[0];
    for (let i = 0; i < 2; i++) {
      assert.doesNotMatch(tag(h.run('fleetGroupsHtml(cards,hosts,{cardHtml,providerKey,stateClass})')), /\sopen(?:\s|>)/);
      const attentionMarkup = h.run("fleetGroupsHtml(cards,hosts,{cardHtml,providerKey,stateClass,attentionCards:[{host:'local',provider:'claude',_d:'needs_you'}]})");
      assert.match(tag(attentionMarkup), /\sopen>/);
      assert.match(attentionMarkup, /1 needs you/);
      assert.equal(JSON.stringify([...h.storage]), saved, 'render and attention must never persist open state');
    }
    const reloaded = harness(h.storage); Object.assign(reloaded.context, { cards, hosts });
    assert.doesNotMatch(tag(reloaded.run('fleetGroupsHtml(cards,hosts,{cardHtml,providerKey,stateClass})')), /\sopen(?:\s|>)/);
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: grouped peer approval preserves prompt binding and refuses stale or offline hosts`, async () => {
    const h = harness();
    h.run(`fleetHosts=[{alias:'local',local:true,status:'online'},{alias:'peer',status:'online'}];fleetPeers=[];
      fleetCards=[{host:'peer',provider:'codex',controlled:true,_d:'needs_you',chat:{name:'same',title:'Peer chat'},pending:{promptId:'bound-episode',options:[{key:'2',label:'No, not now'}]}}];fleetTick=async()=>{};`);
    const rendered = h.run('fleetGroupsHtml(fleetCards,fleetHosts,{cardHtml:fleetCardHtml,providerKey,stateClass})');
    assert.match(rendered, /<article[^>]*data-host="peer"[^>]*data-name="same"/);
    assert.match(rendered, /data-fleet-action="approve" data-choice="2" data-prompt-id="bound-episode"/);
    assert.match(rendered, /Codex/);
    const row = { dataset: { host: 'peer', name: 'same' } };
    h.context.button = { dataset: { fleetAction: 'approve', choice: '2', promptId: 'bound-episode' }, closest: selector => selector === '[data-host]' ? row : null };
    await h.run('fleetHandleAction(button)');
    assert.equal(h.calls[0].url, '/api/peers/peer/chats/same/approve');
    assert.deepEqual(JSON.parse(h.calls[0].options.body), { choice: '2', promptId: 'bound-episode' });
    for (const change of ["fleetHosts[1].stale=true", "fleetHosts[1].stale=false;fleetHosts[1].status='offline'"]) {
      h.run(change);
      assert.match(h.run('fleetGroupsHtml(fleetCards,fleetHosts,{cardHtml:fleetCardHtml,providerKey,stateClass})'), /data-prompt-id="bound-episode"[^>]* disabled/);
      await h.run('fleetHandleAction(button)');
      assert.equal(h.calls.length, 1, 'freshness refusal sends no request');
    }
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: grouped menu buttons keep article identity and refuse card/host stale or offline dispatch`, async () => {
    const h = harness();
    h.run(`fleetHosts=[{alias:'peer',status:'online'}];fleetPeers=[];
      fleetCards=[{host:'peer',provider:'claude',controlled:true,_d:'needs_you',chat:{name:'menu'},pending:{kind:'choice',body:'Which audience?',promptId:null,menuHash:'0123456789abcdef',options:[{key:'1',label:'Customers'}]}}];fleetTick=async()=>{};`);
    const render = () => h.run('fleetGroupsHtml(fleetCards,fleetHosts,{cardHtml:fleetCardHtml,providerKey,stateClass})');
    assert.match(render(), /<article[^>]*data-host="peer"[^>]*data-name="menu"[^>]*>(?:(?!<\/article>)[\s\S])*data-fleet-action="menu-key"/);
    const row = { dataset: { host: 'peer', name: 'menu' } };
    h.context.button = { dataset: { fleetAction: 'menu-key', choice: '1', menuHash: '0123456789abcdef' }, closest: selector => selector === '[data-host]' ? row : null };
    await h.run('fleetHandleAction(button)');
    assert.equal(h.calls[0].url, '/api/peers/peer/chats/menu/menu-key');
    assert.deepEqual(JSON.parse(h.calls[0].options.body), { key: '1', menuHash: '0123456789abcdef' });
    for (const change of ["fleetCards[0].stale=true", "fleetCards[0].stale=false;fleetHosts[0].stale=true", "fleetHosts[0].stale=false;fleetHosts[0].status='offline'"]) {
      h.run(change);
      assert.match(render(), /data-fleet-action="menu-key"[^>]* disabled/);
      await h.run('fleetHandleAction(button)');
      assert.equal(h.calls.length, 1, 'stale/offline menu tap sends no request');
    }
  });
  test(`${page}: first tick waits for token and discovery before rendering fleet`, async () => {
    const h = harness(), paints = [], requests = [];
    let releaseToken, releaseDiscovery;
    const tokenReady = new Promise(resolve => { releaseToken = resolve; });
    Object.assign(h.context, {
      fleetEnsureToken: () => tokenReady, initialTokenReady: tokenReady, tickN: 0, setClock() {},
      fetch: async url => {
        requests.push(url);
        if (url === '/api/peers') return new Promise(resolve => { releaseDiscovery = () => resolve({ ok: true, json: async () => ({ peers: [{ alias: 'peer' }] }) }); });
        assert.fail('local request before fleet discovery: ' + url);
      },
      paintFleet: () => paints.push('fleet'), renderPoll: () => paints.push('local'),
      loadPeerApprovals: () => assert.fail('non-fleet path was entered'),
    });
    h.context.document.getElementById = () => ({});
    h.run('fleetTick=async()=>paintFleet()');
    const start = html.indexOf('async function tick(');
    const end = html.indexOf(page === 'live' ? '// One rendering path' : '// The answered-set', start);
    h.run(html.slice(start, end));
    const tick = h.run('tick()');
    await Promise.resolve();
    assert.deepEqual(requests, [], 'token bootstrap must finish first');
    assert.deepEqual(paints, []);
    releaseToken();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/api/peers']);
    assert.deepEqual(paints, [], 'discovery must resolve before first paint');
    releaseDiscovery();
    await tick;
    assert.deepEqual(paints, ['fleet']);
  });
  // /m lists chats instead of grouping cards (mobile-chat-list.test.js).
  if (page === 'live') test(`${page}: group aliases and keys are escaped, offline hosts default closed`, () => {
    const h = harness();
    const markup = h.run(`fleetGroupsHtml([{host:'<peer"',provider:'claude',_d:'idle'}],[{alias:'<peer"',status:'offline'}],{cardHtml:()=>'',providerKey,stateClass})`);
    assert.match(markup, /data-group-key="host:&lt;peer&quot;"/);
    assert.match(markup, /&lt;peer&quot;/);
    assert.doesNotMatch(markup.match(/<details[^>]*data-group-key="host:[^>]*>/)[0], /\sopen(?:\s|>)/);
    assert.match(markup, /offline · last seen never/);
  });
}
