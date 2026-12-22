'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadChatList = require('./_chat-list.js');
const root = process.env.CK_REPO_ROOT || path.join(__dirname, '..');
for (const page of ['live', 'mobile']) {
  const html = fs.readFileSync(path.join(root, 'src', page + '.html'), 'utf8');
  const block = html.slice(html.indexOf('let fleetPeers='), html.indexOf('/* ---- end Phase 3b fleet ---- */', html.indexOf('let fleetPeers=')));
  function harness() {
    const calls = [];
    const ctx = vm.createContext({ document: { addEventListener() {} }, AbortController, setTimeout, clearTimeout, tickInFlight:false,failCount:0,activeOnly:false,fleetTokenReady:Promise.resolve(),providerKey:c=>c.provider==='agy'?'antigravity':c.provider||'claude',loadDispatch(){},renderPoll(){}, TOKEN: 'test', H: () => ({}), fetch: async (url, opts) => { calls.push({ url, opts }); return { ok: true, json: async () => ({ peers: [] }) }; }, esc: s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;'), stateClass: s => s, cardHtml: () => '<div class="top">local</div>', cardColor: () => ({ hex: '#168C89' }), setHtml: (el, html) => { el.innerHTML = html; }, Date, encodeURIComponent });
    loadChatList(ctx);
    if (page === 'live') Object.assign(ctx, { openChat: null, panelDrafts: new Map(), panelViewport() {}, growComposer() {}, focusComposer() {}, setComposerState() {}, applyPre: (el, text) => { el.textContent = text; }, paintCards: (id, markup) => { ctx.document.getElementById(id).innerHTML = markup; } });
    else ctx.hostLabel = () => 'this Mac';
    vm.runInContext(html.match(/^function ago\(ts\).*$/m)[0], ctx);
    vm.runInContext(html.match(/^function codexAttention\(x\).*$/m)[0], ctx);
    vm.runInContext(html.match(/function errorText\([\s\S]*?\n}/)[0], ctx);
    vm.runInContext(html.slice(html.indexOf('async function fleetRequest('), html.indexOf(page === 'live' ? 'const fleetTokenReady=' : 'const initialTokenReady=')), ctx);
    vm.runInContext(block, ctx);
    ctx.tapFetch = (...args) => ctx.fetch(...args);
    return { ctx, calls, run: source => vm.runInContext(source, ctx) };
  }
  function panelHarness() {
    const h = harness(), elements = new Map(), pending = [], alerts = [];
    const element = id => {
      if (!elements.has(id)) elements.set(id, { dataset: {}, textContent: '', value: '', style: {}, children: [], appendChild(child) { this.children.push(child); }, setAttribute() {}, querySelector: () => ({ focus() {} }), remove() { elements.clear(); } });
      return elements.get(id);
    };
    Object.assign(h.ctx, {
      document: { querySelector: () => null, querySelectorAll: selector => selector.includes('role="tab"') ? [] : [element('sendButton'), ...element('fleetNotice').children.filter(child=>child.dataset)], getElementById: element, createElement: () => ({dataset:{},closest:()=>null}), createTextNode: text => ({textContent:text}), body: { classList: { add() {}, remove() {}, contains: () => false } } }, window: {}, alert: message => alerts.push(message),
      fetch: (url, opts) => new Promise((resolve, reject) => pending.push({ url, opts, resolve, reject })),
    });
    h.ctx.panelElement = element;
    h.run("fleetArea=()=>panelElement('fleetPanel');fleetTick=async()=>{};const a={host:'peer',chat:{name:'A'}},b={host:'peer',chat:{name:'B'}};fleetCards=[a,b]");
    const action = name => {
      h.ctx.button = name === 'send' ? Object.assign(element('sendButton'), {dataset:{fleetAction:name},closest:()=>null}) : { dataset: { fleetAction: name }, closest: () => null };
      return h.run('fleetHandleAction(button)');
    };
    return { ...h, element, pending, alerts, action };
  }
  for (const body of [{error:'busy',state:'running'}, {error:'busy',detail:'left in input box'}, {error:'busy',detail:null}, {error:'draft present'}, {error:'approval pending'}, {busy:true}]) {
    test(`${page}: explicit queue consent for ${JSON.stringify(body)}`, async () => {
      const {run,ctx,element,pending,action}=panelHarness();
      const read=run('fleetRead(a)');pending[0].resolve({ok:true,text:async()=> 'screen'});await read;
      element('fleetInput').value='Original message';
      const sending=action('send');pending[1].resolve({ok:false,status:409,json:async()=>body});await sending;
      assert.equal(element('fleetInput').value,'Original message');
      const buttons=element('fleetNotice').children.filter(child=>child.dataset);
      const queueable=body.error==='busy'&&!Object.hasOwn(body,'detail');
      assert.equal(buttons.length,queueable?1:0);
      assert.equal(pending.length,2,'no automatic retry');
      if(queueable){
        assert.equal(element('fleetNotice').textContent,'The peer chat is still working.');
        assert.equal(buttons[0].textContent,'Queue it');
        element('fleetInput').value='Newer draft';ctx.queueButton=buttons[0];
        const queued=run('fleetHandleAction(queueButton)');
        assert.deepEqual(JSON.parse(pending[2].opts.body),{text:'Original message',queueOnBusy:true});
        pending[2].resolve({ok:true,status:202,json:async()=>({queued:true})});await queued;
        assert.equal(element('fleetNotice').textContent,'Queued for delivery to peer');
        assert.equal(element('fleetInput').value,'Newer draft');
      }
    });
  }
  test(`${page}: Send and Queue it share a guard until queue delivery completes`, async () => {
    const {run,ctx,element,pending,action}=panelHarness();
    const read=run('fleetRead(a)');pending[0].resolve({ok:true,text:async()=> 'screen'});await read;
    element('fleetInput').value='Original message';
    const sending=action('send');
    assert.equal(element('sendButton').disabled,true);
    await action('send');assert.equal(pending.length,2);
    pending[1].resolve({ok:false,status:409,json:async()=>({error:'busy'})});await sending;
    ctx.queueButton=element('fleetNotice').children.find(child=>child.dataset);
    const queued=run('fleetHandleAction(queueButton)');
    assert.equal(ctx.queueButton.disabled,true);
    assert.equal(element('sendButton').disabled,true);
    await action('send');
    await run('fleetHandleAction(queueButton)');
    assert.equal(pending.length,3,'neither action can issue a second pending request');
    assert.equal(element('sendButton').disabled,true);
    pending[2].resolve({ok:true,status:202,json:async()=>({queued:true})});await queued;
    assert.equal(element('fleetInput').value,'');
    assert.equal(element('sendButton').disabled,false);
    assert.equal(ctx.queueButton.disabled,false);
  });
  for (const stage of ['fetch', 'body']) {
    test(`${page}: stale ${stage} read cannot replace B or change Send's target`, async () => {
      const { run, element, pending, action, alerts } = panelHarness();
      const readA = run('fleetRead(a)');
      let resolveBody;
      if (stage === 'body') {
        const bodyStarted = new Promise(started => {
          pending[0].resolve({ ok: true, text: () => new Promise(resolve => { resolveBody = resolve; started(); }) });
        });
        await bodyStarted;
      }
      const readB = run('fleetRead(b)');
      pending[1].resolve({ ok: true, text: async () => 'B screen' });
      await readB;
      if (stage === 'body') resolveBody('A screen');
      else pending[0].resolve({ ok: true, text: async () => 'A screen' });
      await readA;
      assert.equal(element('fleetScreen').textContent, 'B screen');
      element('fleetInput').value = 'hello B';
      const send = action('send');
      assert.equal(pending[2].url, '/api/peers/peer/chats/B/input');
      assert.deepEqual(JSON.parse(pending[2].opts.body), { text: 'hello B' });
      pending[2].resolve({ ok: true, json: async () => ({}) });
      await send;
      assert.equal(element('fleetNotice').textContent, 'Sent');
      assert.deepEqual(alerts, []);
    });
    for (const next of ['refresh', 'messages', 'reopen']) {
      test(`${page}: ${next} supersedes a same-card read awaiting ${stage}`, async () => {
        const { run, element, pending, action } = panelHarness();
        const oldRead = run('fleetRead(a)');
        let resolveBody;
        if (stage === 'body') {
          const bodyStarted = new Promise(started => {
            pending[0].resolve({ ok: true, text: () => new Promise(resolve => { resolveBody = resolve; started(); }) });
          });
          await bodyStarted;
        }
        if (next === 'reopen') await action('close');
        const newRead = next === 'reopen' ? run('fleetRead(a)') : action(next);
        assert.ok(pending[1].url.endsWith(next === 'messages' ? '/messages' : '/screen'));
        // Messages render as chat bubbles (mobile) or text (live); either way only the newer read lands.
        const bubbles = page === 'mobile' && next === 'messages';
        pending[1].resolve({ ok: true, text: async () => bubbles ? JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'new content' }] }]) : 'new content' });
        await newRead;
        if (stage === 'body') resolveBody(bubbles ? JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'old content' }] }]) : 'old content');
        else pending[0].resolve({ ok: true, text() { assert.fail('stale fetch body must not be read'); } });
        await oldRead;
        if (bubbles) assert.match(element('threadMessages').innerHTML, /new content/);
        else assert.equal(element('fleetScreen').textContent, 'new content');
      });
    }
  }
  for (const next of ['refresh', 'messages']) {
    for (const outcome of ['success', 'queued', 'failure']) {
      test(`${page}: ${next} during Send preserves its ${outcome} result`, async () => {
        const { run, element, pending, action, alerts } = panelHarness();
        const read = run('fleetRead(a)');
        pending[0].resolve({ ok: true, text: async () => 'A' });await read;
        element('fleetInput').value = 'to A';
        const send = action('send');
        const refresh = action(next);
        const bubbles = page === 'mobile' && next === 'messages';
        pending[2].resolve({ ok: true, text: async () => bubbles ? JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'updated A' }] }]) : 'updated A' });await refresh;
        pending[1].resolve({ ok: outcome !== 'failure', status: 409, json: async () => ({ queued: outcome === 'queued', error: 'A failed' }) });
        await send;
        if (bubbles) assert.match(element('threadMessages').innerHTML, /updated A/);
        else assert.equal(element('fleetScreen').textContent, 'updated A');
        assert.equal(element('fleetInput').value, outcome === 'failure' ? 'to A' : '');
        assert.equal(element('fleetNotice').textContent, outcome === 'failure' ? 'A failed' : outcome === 'queued' ? 'Queued for delivery to peer' : 'Sent');
        assert.deepEqual(alerts, []);
      });
    }
  }
  test(`${page}: reopening a chat while its send is in flight cannot send again`, async () => {
    const { run, ctx, element, pending, action } = panelHarness();
    const read = run('fleetRead(a)'); pending[0].resolve({ ok: true, text: async () => 'A' }); await read;
    element('fleetInput').value = 'to A'; if (page === 'live') ctx.panelDrafts.set('peer/A', 'to A');
    const send = action('send'); await action('close');
    const again = run('fleetRead(a)'); pending[2].resolve({ ok: true, text: async () => 'A' }); await again;
    element('fleetInput').value = 'to A'; await action('send');
    assert.equal(pending.filter(call => /\/input$/.test(call.url)).length, 1);
    assert.match(element('fleetNotice').textContent, /Still sending/);
    pending[1].resolve({ ok: true, json: async () => ({}) }); await send;
    if (page === 'live') { assert.equal(ctx.panelDrafts.size, 0); assert.equal(element('fleetInput').value, '', 'the restored draft was already sent'); }
  });
  test(`${page}: the open card follows its prompt, transcript and freshness; a changed promptId re-reads`, () => {
    const { run, pending } = panelHarness();
    run("fleetPeers=[{alias:'peer',status:'online'}];fleetRead(a)");
    const sync = extra => run(`fleetCards=[{host:'peer',chat:{name:'A'},...${JSON.stringify(extra)}}];${page === 'live' ? 'fleetSyncPanel' : 'fleetRenderPanelPending'}()`);
    sync({ pending: { promptId: 'p1', options: [] }, transcriptPath: '/t', stale: true });
    assert.deepEqual(JSON.parse(run('JSON.stringify([fleetPanelCard.pending.promptId,fleetPanelCard.transcriptPath,fleetPanelCard.stale])')), ['p1', '/t', true]);
    const reads = pending.length; sync({ pending: { promptId: 'p2', options: [] } }); assert.equal(pending.length, reads + 1);
    sync({}); assert.equal(run('fleetPanelCard.pending'), undefined);
    const settled = pending.length; sync({}); sync({ stale: true }); assert.equal(pending.length, settled, 'no activity, no read');
    assert.equal(run('fleetPanelCard.stale'), true);
  });
  for (const next of ['switch', 'close', 'reopen']) {
    for (const outcome of ['success', 'failure']) {
      test(`${page}: ${next} during Send: the ${outcome} result reaches only its own chat`, async () => {
        const { run, element, pending, action, alerts } = panelHarness();
        const toasts = []; run('globalThis').approvalToast = text => toasts.push(text);
        const readA = run('fleetRead(a)');
        pending[0].resolve({ ok: true, text: async () => 'A' });await readA;
        element('fleetInput').value = 'to A';
        const send = action('send');
        assert.equal(pending[1].url, '/api/peers/peer/chats/A/input');
        if (next !== 'switch') await action('close');
        if (next !== 'close') {
          const readB = run(next === 'reopen' ? 'fleetRead(a)' : 'fleetRead(b)');
          pending[2].resolve({ ok: true, text: async () => 'B' });await readB;
        }
        element('fleetInput').value = 'B draft';element('fleetNotice').textContent = 'B notice';
        pending[1].resolve({ ok: outcome === 'success', status: 409, json: async () => ({ error: 'A failed' }) });
        await send;
        assert.equal(element('fleetInput').value, 'B draft');
        assert.equal(element('fleetNotice').textContent, next !== 'reopen' ? 'B notice' : outcome === 'success' ? 'Sent' : 'A failed');
        assert.deepEqual(toasts, next !== 'reopen' && outcome === 'failure' ? ['Claude session · peer: A failed'] : []);
        assert.equal(run('sendNotes.size'), outcome === 'failure' ? 1 : 0);
        assert.deepEqual(alerts, []);
      });
    }
  }
  if (page === 'mobile') {
    test('mobile: cookie-only discovery does not depend on the UI token', async () => {
      const { run, calls } = harness();
      await run("TOKEN='';fleetDiscover()");
      assert.deepEqual(calls.map(call => call.url), ['/api/peers']);
    });
    for (const scope of ['ui', 'hermes']) {
      test(`mobile: ${scope}-owned laptop chats have Open without destructive actions, even before discovery`, () => {
        const { run } = harness();
        run(`fleetHosts=[{alias:'mini',local:true},{alias:'laptop'}];
          const card={host:'laptop',state:'dead',_d:'dead',chat:{name:'ck-laptop',title:'Laptop chat',createdBy:{scope:'${scope}'}}};`);
        for (const peers of [[], [{ alias: 'laptop', status: 'online', selfId: 'peer:mini' }]]) {
          run('fleetPeers=' + JSON.stringify(peers));
          const rendered = run('fleetCardHtml(card)');
          assert.match(rendered, /data-fleet-action="read"[^>]*>Open<\/button>/);
          assert.doesNotMatch(rendered, /data-fleet-action="(?:wrap|kill|resume)"|\/chat\?/);
        }
        assert.match(run("fleetCardHtml({host:'mini',chat:{name:'ck-mini'}})"), /local/);
      });
    }
    test('mobile: successful send preserves a newer draft and queue display is scoped to the open chat', async () => {
      const { run, element, pending, action } = panelHarness();
      const read = run('fleetRead(a)');
      pending[0].resolve({ ok: true, text: async () => 'A screen' }); await read;
      element('fleetInput').value = 'Original message';
      const send = action('send');
      element('fleetInput').value = 'Next draft';
      pending[1].resolve({ ok: true, json: async () => ({ queued: 'q1' }) }); await send;
      assert.equal(element('fleetInput').value, 'Next draft');
      run(`fleetQueueItems=[{id:'q1',alias:'peer',chat:'A',status:'pending',preview:'This chat'},
        {id:'q2',alias:'other',chat:'A',status:'pending',preview:'Other host'},
        {id:'q3',alias:'peer',chat:'B',status:'pending',preview:'Other chat'}];fleetRenderPanelQueue()`);
      assert.match(element('fleetPanelQueue').innerHTML, /This chat/);
      assert.doesNotMatch(element('fleetPanelQueue').innerHTML, /Other host|Other chat/);
    });
    test('mobile: real fleetRead mounts before the chat list, reads and sends multiline text through peer route', async () => {
      const { run, ctx } = harness(), nodes = new Map(), requests = [], insertions = [];
      const makeNode = id => {
        const node = { id, textContent: '', value: '', attrs: {}, style: {},
          setAttribute(key, value) { this.attrs[key] = value; },
          querySelector() { return { focus() {} }; },
          insertAdjacentElement(position, child) { insertions.push({ anchor: this.id, position, id: child.id }); nodes.set(child.id, child); },
          remove() { nodes.delete(this.id); },
        };
        Object.defineProperty(node, 'innerHTML', { set(value) { this.markup = value; for (const match of value.matchAll(/id="([^"]+)"/g)) nodes.set(match[1], makeNode(match[1])); }, get() { return this.markup; } });
        return node;
      };
      nodes.set('chatList', makeNode('chatList'));
      Object.assign(ctx, { window: {}, document: { querySelector: () => null, querySelectorAll: () => [ctx.button].filter(Boolean), getElementById: id => nodes.get(id) || null, createElement: () => makeNode(''), body: { classList: { add() {}, remove() {}, contains: () => false } } },
        alert: message => assert.fail(message), fetch: async (url, opts) => {
          requests.push({ url, opts });
          return { ok: true, text: async () => JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: 'Laptop reply' }] }]), json: async () => ({ queued: 'queue-id' }) };
        } });
      run('fleetTick=async()=>{}');
      await run("fleetRead({host:'laptop',chat:{name:'ck-work',title:'Laptop work'}})");
      assert.deepEqual(insertions, [{ anchor: 'chatList', position: 'beforebegin', id: 'fleetPanel' }]);
      assert.equal(nodes.get('fleetPanel').attrs['aria-modal'], 'true');
      assert.equal(requests[0].url, '/api/peers/laptop/chats/ck-work/messages');
      assert.match(nodes.get('threadMessages').markup, /Laptop reply/);
      assert.match(nodes.get('fleetPanel').innerHTML, /<textarea[^>]+id="fleetInput"[^>]+rows="1"/);
      nodes.get('fleetInput').value = 'First line\nSecond line';
      ctx.button = { dataset: { fleetAction: 'send' }, closest: () => null };
      await run('fleetHandleAction(button)');
      assert.equal(requests[1].url, '/api/peers/laptop/chats/ck-work/input');
      assert.equal(requests[1].opts.method, 'POST');
      assert.deepEqual(JSON.parse(requests[1].opts.body), { text: 'First line\nSecond line' });
      assert.equal(nodes.get('fleetNotice').textContent, 'Queued for delivery to laptop');
      assert.equal(nodes.get('fleetInput').value, '');
      await run("fleetHandleAction({dataset:{fleetAction:'close'},closest:()=>null})");
      assert.equal(nodes.has('fleetPanel'), false);
    });
  }
  test(`${page}: empty discovery adds only peers and retains original session tick`, async () => {
    const { run, calls } = harness();
    await run('fleetDiscover()'); await run('fleetDiscover()');
    assert.deepEqual(calls.map(c => c.url), ['/api/peers']);
    assert.equal(run('fleetPeers.length'), 0);
    assert.match(html, /await fleetDiscover\(\);(?:if\(fleetDiscoveryBusy\)return;)?if\(fleetPeers.length\)\{(?:await )?fleetTick\(\);(?:showHost\(\);)?return;\}/);
    assert.match(html, page === 'live' ? /fetch\('\/api\/sessions',\{signal\}\)/ : /json\('\/api\/sessions'/);
  });
  test(`${page}: hung discovery aborts and releases the discovery guard`, async () => {
    const {run,ctx}=harness();let attempts=0;
    Object.assign(ctx,{setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout(){},fetch:async(url,{signal})=>{
      attempts++;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
    }});
    await run('fleetDiscover()');assert.equal(run('fleetDiscoveryBusy'),false);
    run('fleetDiscoveryAt=0');await run('fleetDiscover()');assert.equal(attempts,2);
  });
  if(page==='live')test('live: fleet polling keeps desktop alerts and every local status panel with one session poll', async()=>{
    const {run,ctx}=harness(),elements=new Map(),updates=[],requests=[];
    const element=id=>{if(!elements.has(id))elements.set(id,{dataset:{},classList:{toggle(){}}});return elements.get(id);};
    Object.assign(ctx,{document:{getElementById:element},openChat:null,prevNeeds:new Set(),beep(){updates.push('beep');},
      syncPanelComposer(){},activeOnly:false,setOffline(){},loadPeerApprovals(){},loadDispatch(){updates.push('dispatch');},
      fetch:async url=>{requests.push(url);return {ok:true,json:async()=>url==='/api/fleet'?{
        hosts:[{alias:'local',local:true},{alias:'peer'}],chats:[{host:'local',name:'chat',alive:true,model:'haiku',cwd:'/chat'}],
        sessions:[{host:'local',chatName:'chat',sessionId:'s1',state:'needs_you'}],
      }:url==='/api/peers/queue'?{items:[]}:url==='/api/events'?{tasks:[],stats:{}}:{}};},
    });
    for(const name of ['renderTasks','renderDuplicates','renderNeedsStrip','renderFooter','renderStrip','renderNotifyStatus','renderWatchers','renderWorkers'])ctx[name]=()=>updates.push(name);
    vm.runInContext(html.slice(html.indexOf('function renderPoll('),html.indexOf('function renderStrip(')),ctx);
    run("fleetPeers=[{alias:'peer',status:'online'}]");await run('fleetTick()');
    assert.equal(ctx.document.title,'(1) Falaq Mission Control');assert.equal(updates.filter(x=>x==='beep').length,1);
    for(const name of ['renderTasks','renderDuplicates','renderNeedsStrip','renderFooter','renderStrip','renderNotifyStatus','renderWatchers','renderWorkers','dispatch'])assert.ok(updates.includes(name),name);
    assert.match(element('cwdList').innerHTML,/^$/);assert.equal(run('lastCards[0].model'),'haiku');assert.equal(run('lastCards[0].cwd'),'/chat');
    assert.equal(requests.filter(x=>x==='/api/fleet').length,1);assert.ok(!requests.includes('/api/sessions'));assert.ok(!requests.includes('/api/chats'));
    for(const url of ['/api/usage','/api/watchers','/api/workers','/api/events','/api/duplicates','/api/notify'])assert.equal(requests.filter(x=>x===url).length,1,url);
    await run('fleetTick()');assert.equal(updates.filter(x=>x==='beep').length,1);assert.equal(updates.filter(x=>x==='renderWorkers').length,2);
    run("renderPoll([{chatName:'chat',sessionId:'s1',state:'needs_you'}],[{name:'chat',alive:true}],{},[],{},{},{},{})");
    assert.equal(updates.filter(x=>x==='beep').length,1,'switching to local keeps the same alert identity');
    await run('fleetTick()');
    assert.equal(updates.filter(x=>x==='beep').length,1,'switching back to fleet keeps the same alert identity');
    run("fleetCards.push({...fleetCards[0],host:'peer'});renderPoll([],[],{},[],{},{},{},{},true)");
    assert.equal(updates.filter(x=>x==='beep').length,2,'a peer chat with the same name is a distinct alert');

  });
  test(`${page}: offline badges parse ISO last-seen timestamps and reject invalid dates`, async () => {
    const { run, ctx } = harness();
    const elements = new Map();
    const element = id => {
      if (!elements.has(id)) elements.set(id, {classList:{toggle(){}}});
      return elements.get(id);
    };
    Object.assign(ctx, {
      document: { getElementById: element }, AbortController, setTimeout, clearTimeout,
      loadPeerApprovals() {}, setOffline(value) { assert.equal(value, false); },
      fetch: async () => ({ ok: true, json: async () => ({ hosts: [], sessions: [], chats: [], items: [] }) }),
    });
    for (const lastSeenAt of [new Date(Date.now() - 120000).toISOString(), 'invalid-date', null, undefined]) {
      ctx.lastSeenAt = lastSeenAt;
      run("fleetPeers=[{alias:'laptop',status:'offline',lastSeenAt}];fleetFeedsAt=Date.now()");
      await run('fleetTick()');
      const rendered = element('fleetStatus').innerHTML;
      assert.doesNotMatch(rendered, /NaN/);
      assert.match(rendered, lastSeenAt && lastSeenAt !== 'invalid-date'
        ? /laptop · offline · last seen 2m ago/
        : /laptop · offline · last seen never/);
    }
  });
  test(`${page}: freshness and ownership are scoped to peer identity`, () => {
    const { run } = harness();
    run("fleetPeers=[{alias:'laptop',status:'online',selfId:'p1'}]");
    assert.equal(run("fleetApproveDisabled({host:'mini',state:'stale',stale:true})"), false);
    assert.equal(run("fleetApproveDisabled({host:'laptop',state:'stale'})"), false);
    assert.equal(run("fleetApproveDisabled({host:'laptop',stale:true})"), true);
    assert.equal(run("fleetOwned({host:'laptop',chat:{createdBy:{scope:'peer',id:'p1'}}})"), true);
    assert.equal(run("fleetOwned({host:'laptop',chat:{createdBy:{scope:'ui',id:'p1'}}})"), false);
    run("fleetPeers[0].selfId='peer:mini'");
    assert.equal(run("fleetOwned({host:'laptop',chat:{createdBy:{scope:'peer',id:'old-token',principal:'peer:mini'}}})"), true);
    assert.equal(run("fleetOwned({host:'laptop',chat:{createdBy:{scope:'peer',id:'old-token',principal:'peer:other'}}})"), false);
    run('fleetPeers[0].selfId=undefined');
    assert.equal(run("fleetOwned({host:'laptop',chat:{createdBy:{scope:'peer',id:'p1'}}})"), false);
  });
  test(`${page}: host collisions stay separate; pending is passed through`, () => {
    const { run } = harness();
    run("const pending={promptId:'episode',options:[]}; const cards=ckList.build({hosts:[{alias:'mini'},{alias:'laptop'}],chats:[{host:'mini',name:'same',alive:true},{host:'laptop',name:'same',alive:true}],sessions:[{host:'laptop',sessionId:'same',chatName:'same',pending,state:'needs_you'}]})");
    assert.equal(run('cards.length'), 2);
    assert.equal(run("cards.find(c=>c.host==='mini').pending"), undefined);
    assert.equal(run("cards.find(c=>c.host==='laptop').pending===pending"), true);
  });
  test(`${page}: Codex sessions without chatName retain controlled approval cards per host`, () => {
    const { run } = harness();
    run(`fleetPeers=[{alias:'laptop',status:'online'}];
      const pending={promptId:'codex-approval',options:[{key:'1',label:'No'}]};
      const cards=ckList.build({hosts:[{alias:'mini'},{alias:'laptop'}],
        chats:[{host:'mini',name:'same',provider:'codex',cwd:'/work',alive:true},
          {host:'laptop',name:'same',provider:'codex',cwd:'/work',alive:true}],
        sessions:[{host:'laptop',sessionId:'shared-id',provider:'codex',cwd:'/work',pending,state:'needs_you'},
          {host:'mini',sessionId:'shared-id',provider:'codex',cwd:'/work',state:'idle'}]});`);
    assert.equal(run('cards.length'), 2);
    assert.equal(run('cards.every(c=>c.controlled)'), true);
    assert.equal(run("cards.find(c=>c.host==='mini').pending"), undefined);
    assert.equal(run("cards.find(c=>c.host==='laptop').pending===pending"), true);
    assert.equal(run("cards.find(c=>c.host==='laptop')._d"), 'needs_you');
    assert.match(run("fleetCardHtml(cards.find(c=>c.host==='laptop'))"), /data-fleet-action="approve" data-choice="1" data-prompt-id="codex-approval"/);
  });
  test(`${page}: fleet preserves provider fallbacks and claims each session once`, () => {
    const { run, ctx } = harness();
    const fixtures = [
      { chat: { provider: 'codex', cwd: '/code' }, session: { provider: 'codex', cwd: '/code' } },
      { chat: { provider: 'ollama', model: 'local-model' }, session: { provider: 'ollama', context: { model: 'local-model' } } },
      { chat: { provider: 'agy', cwd: '/actual', requestedCwd: '/requested' }, session: { provider: 'antigravity', cwd: '/requested' } },
      { chat: { provider: 'agy', cwd: '/actual' }, session: { provider: 'antigravity', cwd: '/different' } },
      { chat: { provider: 'claude', cwd: '/legacy', createdAt: 1000 }, session: { cwd: '/legacy', startedAt: 2000 } },
    ];
    for (const fixture of fixtures) {
      ctx.fixture = fixture;
      assert.equal(run(`ckList.build({hosts:[{alias:'mini'}],
        chats:[{host:'mini',name:'one',alive:true,...fixture.chat}],
        sessions:[{host:'mini',sessionId:'s1',...fixture.session}]}).length`), 1);
    }
    run(`const cards=ckList.build({hosts:[{alias:'mini'}],
      chats:[{host:'mini',name:'one',alive:true,provider:'codex',cwd:'/code'},
        {host:'mini',name:'two',alive:true,provider:'codex',cwd:'/code'}],
      sessions:[{host:'mini',sessionId:'s1',provider:'codex',cwd:'/code'}]});`);
    assert.equal(run("cards.filter(c=>c.sessionId==='s1').length"), 1);
  });
  test(`${page}: newest live named session wins and older represented sessions are suppressed only on that host`, () => {
    const { run } = harness();
    run(`const cards=ckList.build({hosts:[{alias:'mini'},{alias:'laptop'}],
      chats:[{host:'mini',name:'same',alive:true}],
      sessions:[{host:'mini',sessionId:'ended',chatName:'same',state:'ended',lastActivityAt:30},
        {host:'mini',sessionId:'old',chatName:'same',state:'idle',lastActivityAt:10},
        {host:'mini',sessionId:'new',chatName:'same',state:'needs_you',lastActivityAt:20},
        {host:'laptop',sessionId:'other-host',chatName:'same',state:'idle'}]});`);
    assert.equal(run('cards.length'), 2);
    assert.equal(run('cards[0].sessionId'), 'new');
    assert.equal(run('cards[0].controlled'), true);
    assert.equal(run('cards[1].sessionId'), 'other-host');
    assert.equal(run('cards[1].controlled'), false);
  });
  test(`${page}: peer cards escape content, use bound prompts, suppress unsafe controls`, () => {
    const { run } = harness();
    run("fleetPeers=[{alias:'laptop',status:'online',selfId:'p1'}]; const card={host:'laptop',stale:true,_d:'needs_you',chat:{name:'same',title:'<img onerror>',createdBy:{scope:'ui',id:'owner'}},pending:{promptId:'p<1',options:[{key:'1',label:'No <b>'}]}}");
    const rendered = run('fleetCardHtml(card)');
    assert.match(rendered, page === 'live' ? /class="card needs controlled"/ : /class="card needs"/);
    assert.match(rendered, /&lt;img onerror&gt;/);assert.match(rendered, /data-prompt-id="p&lt;1"[^>]* disabled/);
    assert.doesNotMatch(rendered, /data-fleet-action="(?:kill|wrap|resume)"|\/chat\?|upload|forceAppend/);
    if(page === 'mobile')assert.doesNotMatch(rendered, /Read \/ send/);
    run("card.chat.createdBy={scope:'peer',id:'p1'}");assert.match(run('fleetCardHtml(card)'), /data-fleet-action="kill"/);
  });
  test(`${page}: unbindable peer prompts show the open-chat hint without approval controls`, () => {
    const { run } = harness();
    run("fleetPeers=[{alias:'laptop',status:'online'}]; const card={host:'laptop',_d:'needs_you',chat:{name:'ck-test'},pending:{promptId:null,options:[{key:'1',label:'No'},{key:'2',label:'Yes'}]}}");
    const rendered = run('fleetCardHtml(card)');
    assert.match(rendered, /This one needs the screen/);
    assert.doesNotMatch(rendered, /data-fleet-action="approve"/);
    assert.equal(run('fleetApproveDisabled(card)'), true);
    run("card.pending.promptId='current-bound-prompt'");
    assert.doesNotMatch(run('fleetCardHtml(card)'), /Open the chat to answer this one/);
    assert.match(run('fleetCardHtml(card)'), /data-fleet-action="approve" data-choice="1" data-prompt-id="current-bound-prompt"/);
    assert.doesNotMatch(run('fleetCardHtml(card)'), /data-choice="2"/, 'no Yes for another Mac, even without a kind');
    assert.equal(run('fleetApproveDisabled(card)'), false);
  });
  test(`${page}: mutations forward exact prompt and surface refusal and unknown outcome`, async () => {
    const { run, calls, ctx } = harness();
    await run("fleetMutation('laptop','same','approve',{choice:'1',promptId:'p1'})");
    assert.equal(calls[0].url, '/api/peers/laptop/chats/same/approve');
    assert.deepEqual(JSON.parse(calls[0].opts.body), {choice:'1',promptId:'p1'});
    ctx.fetch=async()=>({ok:false,status:409,json:async()=>({error:'draft present'})});
    await assert.rejects(run("fleetMutation('laptop','same','input',{text:'hello'})"), /unsent text/);
    ctx.fetch=async()=>({ok:false,status:504,json:async()=>({})});
    await assert.rejects(run("fleetMutation('laptop','same','wrap',{})"), /Not sure it was delivered/);
    assert.doesNotMatch(block, /forceAppend|\/keys|\/upload/);
    // The operator, 2026-12-04: the phone keypad sends /term, to this device's own chats only.
    assert.deepEqual([...block.matchAll(/\/term/g)].length, page === 'mobile' ? 1 : 0);
    if (page === 'mobile') { assert.match(block, /'\/api\/chats\/'\+encodeURIComponent\(item\.name\)\+'\/term'/); assert.match(block, /\$\{card\.host\|\|row\.viewOnly\?'':fleetKeypadHtml\(\)\}/); }
    // Only the local reader may ask its own server to queue; peers get queueOnBusy.
    assert.deepEqual([...block.matchAll(/queue\s*:\s*true/g)].length, page === 'mobile' ? 1 : 0);
    if (page === 'mobile') assert.match(block, /panelCard\.host\?\{queueOnBusy:true\}:\{queue:true\}/);
  });
  test(`${page}: hung fleet response aborts and permits the next refresh`, async () => {
    const { run, ctx } = harness(); let offline=false, attempts=0;
    const stamp={};ctx.document.getElementById=()=>stamp;
    Object.assign(ctx,{AbortController,setTimeout:fn=>{queueMicrotask(fn);return 1;},clearTimeout:()=>{},loadPeerApprovals:()=>{},setOffline:value=>{offline=value;},fetch:async(url,{signal})=>{attempts++;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));}});
    await run('fleetTick()');assert.equal(run('fleetBusy'),false);assert.equal(offline,true);
    if(page==='mobile')assert.equal(stamp.textContent,'Reconnecting…');
    await run('fleetTick()');assert.equal(attempts,2);
    await run('fleetTick()');assert.equal(attempts,3);assert.equal(offline,true);
    if(page==='mobile'){offline=false;ctx.tick=()=>{};run('hiddenAt=Date.now()+1000');await run('fleetTick()');assert.equal(offline,false,'a poll cut off by the background is not an outage');}
  });
  test(`${page}: peer messages carry encoded transcript membership path`, () => {
    const { run } = harness();
    assert.equal(run("fleetReadRoute({host:'laptop',chat:{name:'ck-test'},transcriptPath:'/tmp/project & one.jsonl'},'messages')"),'/api/peers/laptop/chats/ck-test/messages?path=%2Ftmp%2Fproject%20%26%20one.jsonl');
    assert.equal(run("fleetReadRoute({host:'laptop',chat:{name:'ck-test'},transcriptPath:'/tmp/a'},'screen')"),'/api/peers/laptop/chats/ck-test/screen');
  });
  test(`${page}: queue cards offer cancellation and explicit held release`, () => {
    const { run } = harness();
    const rendered=run("fleetQueueHtml([{id:'one',alias:'laptop',kind:'input',preview:'<img>',status:'held',lastError:'<error>'}])");
    assert.match(rendered,/held: earlier input failed/);assert.match(rendered,/Send anyway/);assert.match(rendered,/data-fleet-action="cancel"/);assert.match(rendered,/&lt;img&gt;/);
    for (const reason of ['outcome unknown', 'replay window expired', 'request outcome unknown']) {
      const unknown=run("fleetQueueHtml([{id:'two',alias:'laptop',kind:'input',status:'failed',lastError:"+JSON.stringify(reason)+"}])");
      assert.match(unknown,/Inspect the chat before sending again/);
      assert.match(unknown,/Sending again creates a NEW idempotency key and may repeat the action/);
      assert.doesNotMatch(unknown,/data-fleet-action=/);
    }

  });

  if (page === 'mobile') {
    test('mobile: stripAnsi removes terminal controls and preserves readable Unicode and whitespace', () => {
      const { ctx, run } = harness();
      ctx.input = '\x1b[38;5;231m⏺\x1b[39m hello 😀\x1b[2K\n' +
        '\x1b]0;window title\x07\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\\n' +
        '\x1b[48;5;237m❯\x1b[0m\t┌─┐\x00\x01\x08\x0b\x0c\x0d\x1f\x1b';
      assert.equal(run('stripAnsi(input)'), '⏺ hello 😀\nlink\n❯\t┌─┐');
      ctx.input = 'one\n\n\n\n\ntwo';
      assert.equal(run('stripAnsi(input)'), 'one\n\ntwo', 'excess blank lines collapse to two newlines');
      ctx.input = 'before\x1bcafter';
      assert.equal(run('stripAnsi(input)'), 'beforeafter', 'ESC c terminal reset is removed');
    });

    for (const view of ['screen', 'messages']) {
      test(`mobile: ${view} reader cleans peer text and shows chat identity and activity`, async () => {
        const { run, element, pending, action } = panelHarness();
        run("a.chat.title='What Alex typed <today>';a.lastActivityAt=Date.now()-180000");
        const read = run('fleetRead(a)');
        pending[0].resolve({ ok: true, text: async () => '\x1b[32m⏺ ready\x1b[0m' });
        await read;
        assert.match(element('fleetPanel').innerHTML, /What Alex typed &lt;today&gt;/);
        assert.match(element('fleetPanel').innerHTML, /active 3m ago/);
        if (view === 'messages') {
          const messages = action('messages');
          pending[1].resolve({ ok: true, text: async () => JSON.stringify([{ role: 'claude', blocks: [{ type: 'text', text: '\x1b]0;title\x07⏺ ready\x1b[0m' }] }]) });
          await messages;
          assert.equal(element('threadMessages').innerHTML, '<div class="bubble them" dir="auto">⏺ ready</div>');
        } else assert.equal(element('fleetScreen').textContent, '⏺ ready');
      });
    }

    test('mobile: peer card uses the shared title, a distinct typed title as subtitle, and activity', () => {
      const { run } = harness();
      run("fleetPeers=[{alias:'laptop',status:'online'}];const card={host:'laptop',_d:'running',chat:{name:'ck-one',title:'Build <landing page>'},purposeTitle:'AI <label>',lastActivityAt:Date.now()-180000}");
      let rendered = run('fleetCardHtml(card)');
      assert.match(rendered, /class="client">AI &lt;label&gt;<\/span>/);
      assert.match(rendered, /class="purpose-subtitle">Build &lt;landing page&gt;<\/div>/);
      assert.match(rendered, /active 3m ago/);
      run('card.purposeTitle=card.chat.title');
      assert.doesNotMatch(run('fleetCardHtml(card)'), /purpose-subtitle/);
      run('delete card.purposeTitle');
      assert.doesNotMatch(run('fleetCardHtml(card)'), /purpose-subtitle/);
    });

    test('mobile: fleet chat list pins needs first, orders by activity, and collapses ended', async () => {
      const { ctx, run } = harness();
      const nodes = new Map();
      const element = id => { if (!nodes.has(id)) nodes.set(id, {classList:{toggle(){}}}); return nodes.get(id); };
      ctx.element = element;
      ctx.document.getElementById = element;
      ctx.loadPeerApprovals = () => {};
      const offline = [];
      ctx.setOffline = value => offline.push(value);
      ctx.data = {
        hosts: [{ alias: 'laptop' }],
        chats: [
          { host: 'laptop', name: 'dead', title: 'Ended title', alive: false, createdAt: 900 },
          { host: 'laptop', name: 'older', title: 'Older title', alive: true, createdAt: 100 },
          { host: 'laptop', name: 'recent', title: 'Recent title', alive: true, createdAt: 200 },
          { host: 'laptop', name: 'needs', title: 'Needs title', alive: true, createdAt: 50 },
        ],
        sessions: [
          { host: 'laptop', sessionId: 'older', chatName: 'older', state: 'running', lastActivityAt: 300 },
          { host: 'laptop', sessionId: 'recent', chatName: 'recent', state: 'running', lastActivityAt: 400 },
          { host: 'laptop', sessionId: 'needs', chatName: 'needs', state: 'needs_you', lastActivityAt: 50 },
        ],
      };
      ctx.fetch = async url => ({ ok: true, json: async () => url === '/api/fleet' ? ctx.data : { items: [] } });
      run("fleetPeers=[{alias:'laptop',status:'online'}];fleetArea=id=>element(id);fleetFeedsAt=Date.now()");
      await run('fleetTick()');
      assert.deepEqual(offline, [false], 'tick completed successfully');
      assert.equal(run("fleetCards.map(c=>c.chat.name).join(',')"), 'dead,recent,older,needs');
      const content = element('chatList').innerHTML;
      assert.ok(content.indexOf('Needs title') < content.indexOf('Recent title'), 'needs you is pinned on top');
      assert.ok(content.indexOf('Recent title') < content.indexOf('Older title'));
      const ended = content.match(/<details class="chat-fold" id="section-ended"([^>]*)>([\s\S]*?)<\/details>/);
      assert.ok(ended);
      assert.doesNotMatch(ended[1], /\sopen/, 'Ended starts collapsed');
      assert.match(ended[2], /<summary>Ended \(1\)<\/summary>/);
      assert.match(ended[2], /Ended title/);
      assert.doesNotMatch(content.slice(0, ended.index), /Ended title/);
    });
  }
}
